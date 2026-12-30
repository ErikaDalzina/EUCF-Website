import { describe, expect, it } from "vitest";
import type { Build } from "../../workers/publish/builds";
import { deriveProgress, renderProgress, STEPS } from "../../workers/publish/progress";

const UUID = "11111111-2222-3333-4444-555555555555";
const NOW = Date.parse("2026-12-29T18:05:00Z");
const READING = "[sync-airtable] reading content from Airtable…";
const WROTE = "[sync-airtable] wrote generated JSON — 10 titles";
const BUILT = "[publish] pages built";

const build = (over: Partial<Build> = {}): Build => ({
  status: "running",
  outcome: null,
  createdOn: "2026-12-29T18:03:40Z",
  stoppedOn: null,
  ...over,
});
const stopped = (outcome: string) =>
  build({ status: "stopped", outcome, stoppedOn: "2026-12-29T18:04:45Z" });
const render = (b: Build, lines: string[]) =>
  renderProgress(deriveProgress(b, lines, NOW), b, UUID, NOW);

describe("checkpoints", () => {
  it.each([
    ["queued", build({ status: "queued" }), [], 0],
    ["initializing", build({ status: "initializing" }), [], 1],
    ["running with no log yet", build(), [], 1],
    ["reading Airtable", build(), [READING], 2],
    ["content written", build(), [READING, WROTE], 3],
    ["pages built", build(), [READING, WROTE, BUILT], 4],
    ["a later marker without the earlier ones", build(), [BUILT], 4],
  ])("%s", (_name, b, lines, completed) => {
    const p = deriveProgress(b, lines, NOW);
    expect(p.state).toBe("active");
    expect(p.completed).toBe(completed);
  });

  it("does not claim success until Cloudflare reports an outcome", () => {
    const p = deriveProgress(build({ status: "stopped" }), [READING, WROTE, BUILT], NOW);
    expect(p.state).toBe("active");
  });

  it("gives up on a build that never ends", () => {
    const p = deriveProgress(build({ createdOn: "2026-12-29T17:44:00Z" }), [READING], NOW);
    expect(p.state).toBe("stalled");
    expect(p.nextStep).toContain("contact a developer");
  });

  it("reads markers through terminal colour codes", () => {
    const p = deriveProgress(build(), ["[sync-airtable] \u001b[32mwrote generated JSON\u001b[0m"], NOW);
    expect(p.completed).toBe(3);
  });
});

describe("a real Cloudflare build log", () => {
  const installing = [
    "Initializing build environment...",
    "Success: Finished initializing build environment",
    "Installing project dependencies: npm clean-install --progress=false",
  ];
  const finished = [
    ...installing,
    "Executing user build command: npm run build",
    "> node --env-file-if-exists=.env.local --import tsx scripts/sync-airtable.ts",
    READING,
    "[sync-images] no new attachments — nothing to do.",
    "[sync-airtable] 3 player(s) on more than one team.",
    "[sync-airtable] wrote generated JSON — 10 titles, 149 players across 10 games, 6 officers, 1 sponsors, 4 stories, 6 about sections.",
    "✓ Generating static pages using 1 worker (21/21) in 534ms",
    "> echo [publish] pages built",
    BUILT,
    "Success: Build command completed",
    "Success: Deploy command completed",
    "✨ Success! Build completed.",
  ];

  it("stays on Getting ready, with a time hint, while packages install", () => {
    const p = deriveProgress(build(), installing, NOW);
    expect(p.summary).toBe("Step 2 of 5: Getting ready.");
    expect(p.nextStep).toContain("longest step");
  });

  it("moves to the last step while deploying, then finishes with no warnings", () => {
    expect(deriveProgress(build(), finished, NOW).summary).toBe("Step 5 of 5: Going live.");
    expect(deriveProgress(stopped("success"), finished, NOW)).toMatchObject({
      state: "success",
      warnings: [],
    });
  });
});

describe("success", () => {
  it("completes every step, with no warnings on a clean build", () => {
    const p = deriveProgress(
      stopped("success"),
      ["[sync-images] 2 attachment(s): 2 uploaded, 0 reused (dedup), 2 record(s) updated, 0 failed."],
      NOW
    );
    expect(p).toMatchObject({ state: "success", completed: STEPS.length, warnings: [] });
  });

  it.each([
    "[sync-images] failed for players/a.png — will retry next build: Error",
    '[sync-images] write-back to "players" failed (images are on R2; next build retries): Error',
    "[sync-images] image pipeline failed — continuing with existing URLs: Error",
    "[sync-images] R2_BUCKET not set — skipping image sync; attachments stay in Airtable",
    "[sync-images] sharp/@aws-sdk/client-s3 unavailable — skipping image sync (run `npm install`)",
  ])("warns about photos: %s", (line) => {
    expect(deriveProgress(stopped("success"), [line], NOW).warnings).toHaveLength(1);
  });

  it("does not warn when an original photo was uploaded unoptimized", () => {
    const line = '[sync-images] optimize failed for "a.png" — uploading original: Error';
    expect(deriveProgress(stopped("success"), [line], NOW).warnings).toEqual([]);
  });

  it("warns when the build ran without Airtable", () => {
    const line =
      "[sync-airtable] AIRTABLE_TOKEN/AIRTABLE_BASE_ID not set — skipping sync, using committed generated JSON.";
    expect(deriveProgress(stopped("success"), [line], NOW).warnings[0]).toContain("without Airtable");
  });
});

describe("failure", () => {
  it("lists each Airtable problem once", () => {
    const a = '[sync-airtable] content validation failed: officers[0]: empty name.';
    const b = '[sync-airtable] content validation failed: titles[1]: empty slug.';
    const p = deriveProgress(stopped("fail"), [READING, a, b, a], NOW);
    expect(p.problems).toEqual(["officers[0]: empty name.", "titles[1]: empty slug."]);
    expect(p.failedStep).toBe(2);
    expect(p.nextStep).toContain("Fix this in Airtable");
    expect(p.siteStatus).toBe("The live site has not changed.");
  });

  it("explains an unreachable Airtable", () => {
    const p = deriveProgress(stopped("fail"), [READING, "[sync-airtable] sync failed: Error: 401"], NOW);
    expect(p.reason).toContain("couldn't read Airtable");
    expect(p.nextStep).toContain("publish again");
  });

  it("names the step for any other crash", () => {
    const p = deriveProgress(stopped("fail"), [READING, WROTE, "Error: secret detail"], NOW);
    expect(p.failedStep).toBe(3);
    expect(p.reason).toBe('The build crashed during "Building the pages".');
    expect(render(stopped("fail"), [READING, WROTE, "Error: secret detail"])).not.toContain(
      "secret detail"
    );
  });

  it.each([
    ["cancelled", "The build was cancelled"],
    ["terminated", "Cloudflare stopped the build"],
    ["skipped", "Cloudflare skipped the build"],
  ])("explains a %s build", (outcome, reason) => {
    expect(deriveProgress(stopped(outcome), [READING], NOW).reason).toContain(reason);
  });

  it("does not guess the step when the log can't be read", () => {
    const p = deriveProgress(stopped("fail"), [], NOW);
    expect(p.failedStep).toBeNull();
    expect(p.reason).toBe("The build crashed.");
  });

  it("does not promise the site is unchanged when the last step failed", () => {
    const p = deriveProgress(stopped("fail"), [READING, WROTE, BUILT], NOW);
    expect(p.siteStatus).toContain("check the live site");
  });
});

describe("rendering", () => {
  it("escapes Airtable text from the log", () => {
    const out = render(stopped("fail"), [
      '[sync-airtable] content validation failed: officers[0] ("<img src=x onerror=alert(1)>"): bad',
    ]);
    expect(out).not.toContain("<img");
    expect(out).toContain("&lt;img src=x");
  });

  it("offers another publish only once the build has ended", () => {
    expect(render(build(), [READING])).not.toContain("Publish again");
    expect(render(build(), [READING])).toContain('data-done="false"');
    expect(render(stopped("success"), [])).toContain("Publish again");
    expect(render(stopped("fail"), [])).toContain("Publish again");
  });

  it("shows elapsed time, build ID and local start time", () => {
    expect(render(build(), [])).toContain("Running for 1 min 20 s");
    const failed = render(stopped("fail"), []);
    expect(failed).toContain("Took 1 min 5 s");
    expect(failed).toContain(UUID);
    expect(failed).toContain("EST");
  });

  it("survives missing timestamps", () => {
    const out = render(build({ status: "stopped", outcome: "fail", createdOn: null }), []);
    expect(out).toContain("unknown");
    expect(out).not.toContain("NaN");
  });
});
