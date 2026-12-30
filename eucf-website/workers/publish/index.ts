import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import {
  BuildsApiError,
  canTrack,
  getBuild,
  getLogLines,
  isBuildUuid,
  readBuildUuid,
  type BuildsEnv,
} from "./builds";
import { deriveProgress, renderProgress } from "./progress";

export type Env = BuildsEnv & {
  DEPLOY_HOOK_URL: string;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
};

const CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

const SECURITY_HEADERS = {
  "Content-Security-Policy": CSP,
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
};

const text = (body: string, status: number, headers: Record<string, string> = {}) =>
  new Response(body, {
    status,
    headers: { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8", ...headers },
  });

const html = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(body, {
    status,
    headers: { ...SECURITY_HEADERS, "Content-Type": "text/html; charset=utf-8", ...headers },
  });

const redirect = (location: string) =>
  new Response(null, { status: 303, headers: { ...SECURITY_HEADERS, Location: location } });

function banner(params: URLSearchParams): string {
  const status = params.get("status");
  if (status === "started") {
    return `<p class="ok">Build started. The site updates in a few minutes.</p>`;
  }
  if (status === "failed") {
    const code = Number(params.get("code"));
    const detail = Number.isInteger(code) && code >= 100 && code <= 599 ? ` (status ${code})` : "";
    return `<p class="err">Publish failed${detail}. Ask a developer to check the deploy hook.</p>`;
  }
  return "";
}

const layout = (body: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Publish esportsatucf.com</title>
<style>
body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5}
.btn{display:inline-block;box-sizing:border-box;font:inherit;font-weight:600;text-align:center;text-decoration:none;padding:.7rem 1.5rem;border:2px solid #000;border-radius:.5rem;background:#000;color:#fff;cursor:pointer;transition:background-color .3s,border-color .3s,color .3s}
.btn.alt{background:none;color:#1c1c1c}
.btn:hover{background:#8a7343;border-color:#8a7343;color:#fff}
.btn:focus-visible{outline:2px solid #8a7343;outline-offset:2px}
.actions{display:flex;flex-wrap:wrap;gap:.75rem;margin:1.5rem 0 .75rem}
@media (max-width:30rem){.actions .btn{width:100%}}
.ok{color:#15603a}
.err{color:#a3261a}
.warn{color:#7a4b00}
#summary{font-size:1.15rem;font-weight:600}
[data-state]{overflow-wrap:anywhere}
progress{width:100%;height:1rem;accent-color:#15603a}
[data-state=failed] progress{accent-color:#a3261a}
.steps{list-style:none;padding:0}
.steps li{display:flex;gap:.6rem;padding:.3rem 0}
.steps .icon{flex:0 0 1.2rem;text-align:center}
.steps .note{margin-left:auto;white-space:nowrap}
.note{color:#595959;font-size:.9rem}
.done .icon{color:#15603a}
.current{font-weight:600}
.failed{color:#a3261a;font-weight:600}
.failed .note{color:inherit}
dt{font-weight:600}
dd{margin:0 0 .5rem}
</style>
</head>
<body>
<h1>Publish esportsatucf.com</h1>
${body}
</body>
</html>`;

const page = (notice: string, started: boolean) =>
  layout(`${notice}
${
  started
    ? `<p>Check the site in a few minutes.</p>
<div class="actions"><a class="btn alt" href="/">Publish again</a></div>`
    : `<p>Publishing rebuilds the site from whatever is in Airtable right now.</p>
<form method="post" class="actions"><button class="btn" type="submit">Publish now</button></form>`
}`);

const POLL_SCRIPT = `
const box = document.getElementById("progress");
const summary = document.getElementById("summary");
const url = "/progress" + location.search;
let failures = 0;
let settled = false;
const sync = () => {
  const view = box.querySelector("[data-summary]");
  if (!view) return false;
  if (summary.textContent !== view.dataset.summary) summary.textContent = view.dataset.summary;
  return view.dataset.done === "true";
};
const poll = async () => {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(res.status);
    box.innerHTML = await res.text();
    failures = 0;
  } catch {
    failures += 1;
  }
  if (failures >= 3) {
    summary.textContent = "Lost connection. Refresh this page.";
    return;
  }
  schedule();
};
const schedule = () => {
  const done = sync();
  if (done && settled) return;
  settled = done;
  setTimeout(poll, 5000);
};
schedule();
`;

function progressPage(fragment: string): Response {
  const nonce = crypto.randomUUID();
  const summary = /data-summary="([^"]*)"/.exec(fragment)?.[1] ?? "Checking on the build.";
  return html(
    layout(`<p id="summary" role="status">${summary}</p>
<div id="progress">${fragment}</div>
<noscript><p>Refresh this page to see the latest progress.</p></noscript>
<script nonce="${nonce}">${POLL_SCRIPT}</script>`),
    200,
    { "Content-Security-Policy": `${CSP}; script-src 'nonce-${nonce}'; connect-src 'self'` }
  );
}

async function progressFragment(env: Env, uuid: string): Promise<string> {
  const [build, lines] = await Promise.all([getBuild(env, uuid), getLogLines(env, uuid)]);
  return renderProgress(deriveProgress(build, lines), build, uuid);
}

async function showProgress(env: Env, uuid: string | null, fragmentOnly: boolean): Promise<Response> {
  if (!isBuildUuid(uuid)) return text("Unknown build", 400);
  const untracked = () =>
    fragmentOnly
      ? text("Progress unavailable", 503)
      : html(page(banner(new URLSearchParams("status=started")), true));
  if (!canTrack(env)) return untracked();

  try {
    const fragment = await progressFragment(env, uuid);
    return fragmentOnly ? html(fragment) : progressPage(fragment);
  } catch (e) {
    console.error("build status unavailable:", e instanceof Error ? e.message : e);
    if (fragmentOnly || (e instanceof BuildsApiError && e.tokenRejected)) return untracked();
    return progressPage("");
  }
}

export function createWorker(getKeys: (env: Env) => JWTVerifyGetKey) {
  async function isAuthorized(request: Request, env: Env): Promise<boolean> {
    const token = request.headers.get("Cf-Access-Jwt-Assertion");
    if (!token) return false;
    try {
      await jwtVerify(token, getKeys(env), {
        issuer: env.ACCESS_TEAM_DOMAIN.replace(/\/+$/, ""),
        audience: env.ACCESS_AUD,
        algorithms: ["RS256"],
      });
      return true;
    } catch (e) {
      console.error("access token rejected:", e instanceof Error ? e.message : e);
      return false;
    }
  }

  async function triggerBuild(env: Env): Promise<string> {
    try {
      const res = await fetch(env.DEPLOY_HOOK_URL, { method: "POST" });
      if (res.ok) {
        const uuid = canTrack(env) ? await readBuildUuid(res) : null;
        return uuid ? `/?build=${uuid}` : "/?status=started";
      }
      console.error(`deploy hook returned ${res.status}`);
      return `/?status=failed&code=${res.status}`;
    } catch (e) {
      console.error("deploy hook unreachable:", e);
      return "/?status=failed";
    }
  }

  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      if (!env.DEPLOY_HOOK_URL || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
        return text("Publish page is not configured.", 500);
      }

      const url = new URL(request.url);
      const isFragment = url.pathname === "/progress";
      if (url.pathname !== "/" && !isFragment) return text("Not found", 404);
      if (!(await isAuthorized(request, env))) return text("Forbidden", 403);

      if (request.method === "GET") {
        const params = url.searchParams;
        if (isFragment || params.has("build")) {
          return showProgress(env, params.get("build"), isFragment);
        }
        return html(page(banner(params), params.get("status") === "started"));
      }
      if (request.method !== "POST" || isFragment) {
        return text("Method not allowed", 405, { Allow: isFragment ? "GET" : "GET, POST" });
      }
      if (request.headers.get("Origin") !== url.origin) return text("Forbidden", 403);

      return redirect(await triggerBuild(env));
    },
  };
}

let remoteKeys: JWTVerifyGetKey | undefined;

export default createWorker(
  (env) =>
    (remoteKeys ??= createRemoteJWKSet(new URL("/cdn-cgi/access/certs", env.ACCESS_TEAM_DOMAIN)))
);
