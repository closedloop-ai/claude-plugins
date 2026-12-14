import assert from "node:assert/strict";
import test, { after } from "node:test";
import { idlePrepDispatches } from "./parallel-prep.mjs";
import { bindProviderInProcess } from "../../vibe/scripts/test-fixtures.mjs";

// Tracker checks run only with a tracker bound, so these run bound to the provider this repository ships (spawned scripts inherit it).
bindProviderInProcess(after);

test("a running persistent writer dispatches every independent pre-PR prep lane", () => {
  const dispatches = idlePrepDispatches({ writerState: "running", pullRequestRequested: true });
  assert.deepEqual(dispatches.map((entry) => entry.id), [
    "draft-targeted-inventory",
    "prepare-e2e-runner",
    "run-stable-test-lanes",
    "prepare-local-qa",
    "draft-pr-evidence",
  ]);
  assert.ok(dispatches.every((entry) => entry.productSourceWrites === false));
  assert.ok(dispatches.every((entry) => entry.agent !== "vibe-change-worker"));
  assert.equal(dispatches.find((entry) => entry.id === "run-stable-test-lanes").agent, "vibe-setup-worker",
    "AC-4: a verifier may not run lanes, so an operational worker runs the stable ones");
  assert.deepEqual(idlePrepDispatches({ writerState: "idle", pullRequestRequested: true }), []);
  assert.deepEqual(idlePrepDispatches({ writerState: "running", pullRequestRequested: false }), []);
});

test("human QA comes up with pnpm vibe up and is ready only past the org picker (ISS-13043)", () => {
  const qa = idlePrepDispatches({ writerState: "running", pullRequestRequested: true }).find((entry) => entry.id === "prepare-local-qa");
  assert.equal(qa.command, "pnpm vibe up");
  assert.match(qa.readyCheck, /past the org picker/);
});
