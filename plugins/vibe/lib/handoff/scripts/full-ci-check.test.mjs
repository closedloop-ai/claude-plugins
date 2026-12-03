import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { repositoryLaneReportProblems } from "../../../skills/handoff/scripts/ci-job-shape.mjs";
import { CI_LANES_OVERRIDE, fullCiProblem, unrunCiLanes } from "./full-ci-check.mjs";
import { ciRepository } from "./full-ci-fixture.mjs";

test("class B: a head whose only recorded run is its focused test files has every CI job unrun, the version bump check included", (t) => {
  const r = ciRepository(t);
  r.record(["node --test plugins/vibe/lib/vibe/scripts/cloud-worker.test.mjs"]);
  assert.deepEqual(unrunCiLanes(r.worktree, r.head).map(({ name }) => name), ["plugin-version-bump", "node-tests"]);
  assert.match(fullCiProblem(r.worktree, r.head) ?? "", /2 have no witnessed passing run of [0-9a-f]{12}: plugin-version-bump, node-tests; full-ci-check\.mjs report --worktree \S+ names each job's run/);
});

test("class B: each job needs a passing run of the head's exact tree with a witness that still holds", (t) => {
  const r = ciRepository(t);
  const [bump, node] = r.lanes.map(({ command }) => command);
  r.record([bump]);
  assert.deepEqual(unrunCiLanes(r.worktree, r.head).map(({ name }) => name), ["node-tests"]);
  r.record([bump, node], "0".repeat(64));
  assert.equal(unrunCiLanes(r.worktree, r.head).length, 2, "a run of another tree is not a run of this head");
  r.record([bump, node], undefined, { recordedBy: "record" });
  assert.equal(unrunCiLanes(r.worktree, r.head).length, 2, "a typed pass with no run witness does not count");
  r.record([bump, node], undefined, { result: "fail" });
  assert.equal(unrunCiLanes(r.worktree, r.head).length, 2);
  r.record([bump, node]);
  assert.deepEqual(unrunCiLanes(r.worktree, r.head), []);
  assert.equal(fullCiProblem(r.worktree, r.head), null);
});

test("class B: only a ticketed override for ci lanes that quotes its ruling covers the skip; an undeclared repository is not asked", (t) => {
  const r = ciRepository(t);
  assert.equal(fullCiProblem(r.worktree, r.head, { bodyText: `Vibe gate override: #12: ${CI_LANES_OVERRIDE}: "skip the Node suite for this docs-only change" (operator, 2026-12-02)\n` }), null);
  assert.ok(fullCiProblem(r.worktree, r.head, { bodyText: `Vibe gate override: #12: ${CI_LANES_OVERRIDE}: ran the focused files\n` }), "an unquoted reason covers nothing");
  assert.ok(fullCiProblem(r.worktree, r.head, { bodyText: `Vibe gate override: #12: visual QA: "a ruling"\n` }), "an override for another check covers nothing");
  const undeclared = ciRepository(t, { declared: false });
  assert.deepEqual(unrunCiLanes(undeclared.worktree, undeclared.head), []);
});

test("class B: the report command writes the lane report pre-pr-lanes.mjs verifies and names each job still to run", (t) => {
  const r = ciRepository(t);
  r.record([r.lanes[0].command]);
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./full-ci-check.mjs", import.meta.url)), "report", "--worktree", r.worktree], { encoding: "utf8" });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout, /^UNRUN node-tests$/m);
  assert.doesNotMatch(run.stdout, /UNRUN plugin-version-bump/);
  const report = JSON.parse(readFileSync(/^REPORT (.+)$/m.exec(run.stdout)[1], "utf8"));
  assert.deepEqual(repositoryLaneReportProblems(report, r.worktree, r.head), []);
});
