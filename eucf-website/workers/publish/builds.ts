export type BuildsEnv = {
  CF_ACCOUNT_ID?: string;
  BUILDS_API_TOKEN?: string;
};

export type Build = {
  status: string;
  outcome: string | null;
  createdOn: string | null;
  stoppedOn: string | null;
};

export class BuildsApiError extends Error {
  constructor(readonly status: number) {
    super(`builds API returned ${status}`);
  }

  get tokenRejected(): boolean {
    return [400, 401, 403].includes(this.status);
  }
}

const API = "https://api.cloudflare.com/client/v4";
const TIMEOUT_MS = 10_000;
const MAX_LOG_PAGES = 10;
const BUILD_UUID = /^[0-9a-f-]{32,36}$/i;

export const isBuildUuid = (v: unknown): v is string => typeof v === "string" && BUILD_UUID.test(v);

export const canTrack = (env: BuildsEnv): boolean =>
  Boolean(env.CF_ACCOUNT_ID && env.BUILDS_API_TOKEN);

const optionalString = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

export async function readBuildUuid(res: Response): Promise<string | null> {
  try {
    const body = (await res.json()) as { result?: { build_uuid?: unknown } } | null;
    const uuid = body?.result?.build_uuid;
    return isBuildUuid(uuid) ? uuid : null;
  } catch {
    return null;
  }
}

async function getResult(env: BuildsEnv, path: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${API}/accounts/${env.CF_ACCOUNT_ID}/builds/builds/${path}`, {
    headers: { Authorization: `Bearer ${env.BUILDS_API_TOKEN}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new BuildsApiError(res.status);
  const body = (await res.json()) as { result?: Record<string, unknown> | null };
  if (!body.result) throw new Error("builds API returned no result");
  return body.result;
}

export async function getBuild(env: BuildsEnv, uuid: string): Promise<Build> {
  const result = await getResult(env, uuid);
  return {
    status: String(result.status ?? ""),
    outcome: optionalString(result.build_outcome),
    createdOn: optionalString(result.created_on),
    stoppedOn: optionalString(result.stopped_on),
  };
}

export async function getLogLines(env: BuildsEnv, uuid: string): Promise<string[]> {
  const lines: string[] = [];
  let cursor: string | null = null;
  try {
    for (let i = 0; i < MAX_LOG_PAGES; i++) {
      const query: string = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
      const result = await getResult(env, `${uuid}/logs${query}`);
      const entries = Array.isArray(result.lines) ? result.lines : [];
      for (const entry of entries) {
        const message = Array.isArray(entry) ? entry[1] : entry;
        if (typeof message === "string") lines.push(...message.split(/\r?\n/));
      }
      const next = optionalString(result.cursor);
      if (result.truncated === false || !entries.length || !next || next === cursor) break;
      cursor = next;
    }
  } catch (e) {
    console.error("build log unavailable:", e instanceof Error ? e.message : e);
  }
  return lines;
}
