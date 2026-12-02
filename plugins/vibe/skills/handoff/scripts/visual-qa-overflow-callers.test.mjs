import assert from "node:assert/strict";
import test, { after } from "node:test";
import { visualQaGate } from "./handoff-gate.mjs";
import { readyVisualQa } from "../../fleet-orchestrator/scripts/board-release.mjs";
import { bindProviderInProcess } from "../../vibe/scripts/test-fixtures.mjs";
import { overflowSession, recordBaseline } from "./visual-qa-overflow-test-fixture.mjs";

// The bound provider declares the repository's UI paths (recipes.areas.ui) each caller reads through the session.
bindProviderInProcess(after);

test("ISS-14883 AC-7 the handoff gate, the PR-create guard and the board verify a pre-existing overflow against their own base", async (t) => {
  const { worktree, base, head, findings, create, accept } = overflowSession(t);
  recordBaseline(worktree, base);
  const onBase = findings(base);
  const onHead = findings(head);
  const notOnBase = /whose head is not on the base commit/;
  const undispositioned = findings(base, null);
  accept(undispositioned);
  assert.match(visualQaGate(worktree, base, head, undispositioned).problems.join("\n"), /unintended overflow at \/board 390x550: #board/,
    "the handoff gate refuses the undispositioned entry");
  accept(onBase);
  assert.deepEqual(visualQaGate(worktree, base, head, onBase).problems, [], "the handoff gate verifies a round captured on its base");
  accept(onHead);
  assert.match(visualQaGate(worktree, base, head, onHead).problems.join("\n"), notOnBase, "the handoff gate refuses a round on the session head");
  assert.equal(await create(onBase), null, "the PR-create guard verifies a round on the PR base");
  assert.match((await create(onHead))?.reason ?? "", notOnBase, "the PR-create guard refuses a round on the session head");
  accept(onBase);
  assert.equal(readyVisualQa({ worktree }, head, onBase).required, true, "the board accepts a round on the trusted base");
  accept(onHead);
  assert.throws(() => readyVisualQa({ worktree }, head, onHead), notOnBase, "the board refuses a round on the session head");
});
