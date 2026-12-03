// PR create refuses any head in scope, vibe or not, until every declared CI workflow job ran on it in full (full-ci-check.mjs).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { prCreateGuard } from "./pr-create-guard.mjs";
import { recordHookSkill } from "./hook-session-scope.mjs";
import { ciRepository } from "../lib/handoff/scripts/full-ci-fixture.mjs";

test("class B: a plain worker's PR from a fleet conversation is refused until every CI job ran in full on its head", (t) => {
  const home = mkdtempSync(path.join(tmpdir(), "pr-full-ci-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  recordHookSkill("fleet-ci", "vibe:fleet-orchestrator", home);
  const r = ciRepository(t);
  const body = path.join(home, "body.md");
  writeFileSync(body, "Ran the focused test files.\n");
  const create = (command) => prCreateGuard({ cwd: r.worktree, session_id: "fleet-ci", transcript_path: null, tool_input: { command } }, home);
  r.record(["node --test plugins/vibe/lib/vibe/scripts/cloud-worker.test.mjs"]);
  const refused = create(`gh pr create --base main --body-file ${body}`);
  assert.equal(refused?.decision, "deny");
  assert.match(refused.reason, /gh pr create refused: every CI workflow job runs in full on the exact head before a pull request, and 2 have no witnessed passing run of [0-9a-f]{12}: plugin-version-bump, node-tests/);
  assert.match(create(`gh pr create --base main --head feat/cloud-scale --body-file ${body}`)?.reason ?? "", /plugin-version-bump, node-tests/, "a named head reads the same records");
  assert.equal(prCreateGuard({ cwd: r.worktree, session_id: "unscoped", transcript_path: null, tool_input: { command: "gh pr create --fill" } }, home), null,
    "a conversation with no vibe skill is not in the guard's scope");
  r.record(r.lanes.map(({ command }) => command));
  assert.equal(create(`gh pr create --base main --body-file ${body}`), null, "every job ran on the head's tree");
});
