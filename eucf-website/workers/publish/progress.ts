import type { Build } from "./builds";

export const STEPS = [
  "Request received",
  "Getting ready",
  "Reading Airtable and photos",
  "Building the pages",
  "Going live",
] as const;

export type Progress = {
  state: "active" | "stalled" | "success" | "failed";
  completed: number;
  failedStep: number | null;
  summary: string;
  reason: string;
  problems: string[];
  nextStep: string;
  siteStatus: string;
  warnings: string[];
};

const CONTACT = "contact a developer or whoever manages the club's Cloudflare account";
const STALLED_AFTER_MS = 20 * 60_000;
const ANSI = /\u001b\[[0-9;]*m/g;
const PHOTO_PROBLEM =
  /\[sync-images\] (failed for |write-back to |image pipeline failed|.*skipping image sync)/;
const VALIDATION = /\[sync-airtable\] content validation failed: (.+)/;

const MARKERS: [completed: number, marker: string][] = [
  [4, "[publish] pages built"],
  [3, "[sync-airtable] wrote generated JSON"],
  [3, "skipping sync, using committed generated JSON"],
  [2, "[sync-airtable] reading content from Airtable"],
];

export function deriveProgress(build: Build, rawLines: string[], now = Date.now()): Progress {
  const lines = rawLines.map((l) => l.replace(ANSI, ""));
  const has = (text: string) => lines.some((l) => l.includes(text));

  const result: Progress = {
    state: "active",
    completed: 0,
    failedStep: null,
    summary: "",
    reason: "",
    problems: [],
    nextStep: "",
    siteStatus: "",
    warnings: [],
  };

  if (build.outcome === "success") {
    if (has("skipping sync, using committed generated JSON")) {
      result.warnings.push(
        `This build ran without Airtable, so rosters and recent edits may be missing from the site. Please ${CONTACT}.`
      );
    }
    if (lines.some((l) => PHOTO_PROBLEM.test(l))) {
      result.warnings.push(
        `Some photos may not have uploaded. They stay in Airtable and the next publish tries them again. If they are still missing after that, ${CONTACT}.`
      );
    }
    return {
      ...result,
      state: "success",
      completed: STEPS.length,
      summary: "Your changes are live.",
    };
  }

  const reached = MARKERS.find(([, marker]) => has(marker))?.[0] ?? 1;
  result.completed = build.status === "queued" ? 0 : reached;
  const step = STEPS[result.completed];

  if (!build.outcome) {
    const age = build.createdOn ? now - Date.parse(build.createdOn) : 0;
    if (age > STALLED_AFTER_MS) {
      return {
        ...result,
        state: "stalled",
        summary: "This build is taking much longer than it should.",
        nextStep: `Please ${CONTACT}.`,
      };
    }
    return {
      ...result,
      summary:
        build.status === "queued"
          ? "Waiting for Cloudflare to start the build."
          : `Step ${result.completed + 1} of ${STEPS.length}: ${step}.`,
      nextStep: result.completed === 1 ? "This is the longest step, usually a minute or two." : "",
    };
  }

  result.state = "failed";
  result.summary = "Publish failed.";
  result.siteStatus = "The live site has not changed.";

  result.problems = [
    ...new Set(lines.flatMap((l) => VALIDATION.exec(l)?.[1].trim() ?? [])),
  ];
  if (result.problems.length) {
    result.failedStep = result.completed;
    result.reason = "Something in Airtable needs fixing first:";
    result.nextStep = `Fix this in Airtable, then publish again. If you get stuck, ${CONTACT}.`;
    return result;
  }

  if (has("[sync-airtable] sync failed:")) {
    result.failedStep = result.completed;
    result.reason = "The build couldn't read Airtable.";
    result.nextStep = `Wait a few minutes and publish again. If it fails the same way, ${CONTACT}.`;
    return result;
  }

  const where = lines.length ? ` during "${step}"` : "";
  if (lines.length) {
    result.failedStep = result.completed;
  } else {
    result.siteStatus = "A failed build normally leaves the live site as it was.";
  }
  if (result.completed === STEPS.length - 1) {
    result.siteStatus = "It stopped at the last step, so check the live site before publishing again.";
  }

  const verb: Record<string, string> = {
    cancelled: "The build was cancelled",
    skipped: "Cloudflare skipped the build",
    terminated: "Cloudflare stopped the build before it finished",
  };
  result.reason = `${verb[build.outcome] ?? "The build crashed"}${where}.`;
  result.nextStep = `Please ${CONTACT} and send them the details below.`;
  return result;
}

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export const escapeHtml = (v: string): string => v.replace(/[&<>"']/g, (c) => ESCAPES[c]);

function duration(from: string | null, to: number): string {
  const seconds = from ? Math.floor((to - Date.parse(from)) / 1000) : NaN;
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  const minutes = Math.floor(seconds / 60);
  return minutes ? `${minutes} min ${seconds % 60} s` : `${seconds} s`;
}

function startedAt(iso: string | null): string {
  const date = new Date(iso ?? NaN);
  if (Number.isNaN(date.getTime())) return "unknown";
  return date.toLocaleString("en-US", {
    timeZone: "America/New_York",
    dateStyle: "medium",
    timeStyle: "long",
  });
}

function renderStep(label: string, index: number, p: Progress): string {
  const [css, icon, note] =
    index < p.completed
      ? ["done", "✓", "Done"]
      : index === p.failedStep
        ? ["failed", "✕", "Stopped here"]
        : index === p.completed && p.state === "active"
          ? ["current", "●", "In progress"]
          : ["waiting", "○", p.state === "active" ? "Waiting" : "Not reached"];
  return `<li class="${css}"><span class="icon" aria-hidden="true">${icon}</span>${label}<span class="note">${note}</span></li>`;
}

export function renderProgress(p: Progress, build: Build, uuid: string, now = Date.now()): string {
  const paragraph = (text: string) => (text ? `<p>${escapeHtml(text)}</p>` : "");
  const finished = p.state !== "active";
  const ended = p.state === "success" || p.state === "failed";
  const endedAt = build.stoppedOn ? Date.parse(build.stoppedOn) : NaN;
  const elapsed = duration(build.createdOn, ended ? endedAt : now);

  const problems = p.problems.length
    ? `<ul>${p.problems.map((e) => `<li>${escapeHtml(e)}</li>`).join("")}</ul>`
    : "";
  const details =
    p.state === "failed" || p.state === "stalled"
      ? `<dl>
<dt>Build ID</dt><dd><code>${escapeHtml(uuid)}</code></dd>
<dt>Started</dt><dd>${escapeHtml(startedAt(build.createdOn))}</dd>
</dl>`
      : "";
  const live = p.state === "success";
  const actions = finished
    ? `<div class="actions">
${live ? `<a class="btn" href="https://esportsatucf.com">View the live site</a>` : ""}
<a class="btn alt" href="/">Publish again</a>
</div>`
    : "";

  return `<div data-done="${finished}" data-state="${p.state}" data-summary="${escapeHtml(p.summary)}">
<progress max="${STEPS.length}" value="${p.completed}" aria-label="Build progress"></progress>
<ol class="steps">
${STEPS.map((label, i) => renderStep(label, i, p)).join("\n")}
</ol>
${elapsed ? `<p class="note">${ended ? "Took" : "Running for"} ${elapsed}</p>` : ""}
${paragraph(p.reason)}${problems}${paragraph(p.siteStatus)}${paragraph(p.nextStep)}
${p.warnings.map((w) => `<p class="warn">${escapeHtml(w)}</p>`).join("\n")}
${details}${actions}
${live ? `<p class="note">Still seeing the old version? Refresh the site.</p>` : ""}
</div>`;
}
