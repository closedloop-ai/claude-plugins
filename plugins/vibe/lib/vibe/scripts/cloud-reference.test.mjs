import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { HOST_BATCH_MS } from "./cloud-host-lifecycle.mjs";
import { FILES_PER_SHARD, SHARDS_AT_ONCE } from "./cloud-pre-pr-batch.mjs";
import { ROUTINE_RUNS_PER_HOUR } from "./cloud-routines.mjs";
import { PROOF_MAX_MS } from "./cloud-validation-environment.mjs";
import { HOST_TIMEOUT } from "./cloud-validation-host.mjs";
import { MAX_WALL_MS } from "./cloud-worker.mjs";
import { CLOUD_LANE_MAX_MINUTES, CLOUD_SLOWDOWN } from "./cloud-workflow-runner.mjs";

const PAGE = new URL("../../../skills/vibe/references/cloud.md", import.meta.url);
const minutes = (ms) => `${ms / 60_000} minutes`;
/** What the page says just before each constant's name. */
const STATED = {
  ROUTINE_RUNS_PER_HOUR: `${ROUTINE_RUNS_PER_HOUR} an hour per routine`,
  MAX_WALL_MS: minutes(MAX_WALL_MS),
  CLOUD_SLOWDOWN: `${{ 2: "twice", 3: "three times" }[CLOUD_SLOWDOWN]} its CI job's time`,
  CLOUD_LANE_MAX_MINUTES: `at most ${CLOUD_LANE_MAX_MINUTES} minutes`,
  HOST_TIMEOUT: minutes(HOST_TIMEOUT),
  HOST_BATCH_MS: minutes(HOST_BATCH_MS),
  FILES_PER_SHARD: `${FILES_PER_SHARD} test files a run`,
  SHARDS_AT_ONCE: `${SHARDS_AT_ONCE} runs at a time`,
  PROOF_MAX_MS: `under ${PROOF_MAX_MS / 3_600_000} hours old`,
};

test("ISS-16226 AC-68: every number on the cloud page that is a constant matches the code", () => {
  const page = readFileSync(PAGE, "utf8");
  for (const [name, stated] of Object.entries(STATED)) {
    assert.ok(page.includes(` ${stated} (\`${name}\`)`), `cloud.md should say "${stated} (\`${name}\`)"`);
  }
  // A constant the page names without a row above would be free to go stale.
  const named = [...page.matchAll(/\(`([A-Z][A-Z_]+)`\)/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(named)].sort(), Object.keys(STATED).sort());
});

test("ISS-16226 AC-68: orchestrators and workers reach the cloud page from where they read about cloud work", () => {
  for (const file of ["skills/fleet-orchestrator/SKILL.md", "skills/fleet-orchestrator/references/setup.md",
    "skills/fleet-orchestrator/references/templates.md", "skills/vibe/SKILL.md", "agents/vibe-change-worker.md"]) {
    const source = new URL(`../../../${file}`, import.meta.url);
    const link = readFileSync(source, "utf8").match(/[\w./-]*references\/cloud\.md/)?.[0];
    assert.ok(link && existsSync(new URL(link, source)), `${file} links to the cloud page`);
  }
});
