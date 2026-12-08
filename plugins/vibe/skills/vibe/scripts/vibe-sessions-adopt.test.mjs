import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { git } from "./test-fixtures.mjs";
import { OPERATOR_ARGS, rememberRepo, runNode, SCRIPT, setup } from "./vibe-sessions-test-fixture.mjs";

// ISS-14666: take over a vibe handoff branch that has no pull request.
/** Push `branch` from origin's main with one commit whose message is `message`, leaving no local copy. */
function handoffBranch(checkout, home, branch, message) {
  git(checkout, ["checkout", "-q", "-b", branch, "origin/main"], home);
  writeFileSync(path.join(checkout, `${branch.replace("/", "-")}.txt`), "handed off\n");
  git(checkout, ["add", "-A"], home);
  git(checkout, ["commit", "-q", "-m", message], home);
  git(checkout, ["push", "-q", "origin", branch], home);
  git(checkout, ["checkout", "-q", "main"], home);
  git(checkout, ["branch", "-q", "-D", branch], home);
}

const adopt = (home, branch, ticket) => runNode(SCRIPT, ["new", "--adopt-branch", branch, ...(ticket ? ["--ticket", ticket] : []),
  "--summary", "Taken over", "--mode", "blank", ...OPERATOR_ARGS], home);

test("ISS-14666 adopting the ticket's handoff branch creates its session at the branch's merge base with main", (t) => {
  const { home, checkout } = setup(t);
  rememberRepo(home, checkout);
  handoffBranch(checkout, home, "vibe/board-chips", "ISS-14666: board chips handoff");
  const adopted = adopt(home, "vibe/board-chips", "ISS-14666");
  assert.equal(adopted.status, 0, JSON.stringify(adopted.json));
  const session = adopted.json.session;
  assert.equal(session.branch, "vibe/board-chips");
  assert.equal(session.slug, "board-chips");
  assert.equal(session.status, "active");
  assert.equal(session.worktree, path.join(checkout, ".claude", "worktrees", "vibe-board-chips"));
  assert.equal(git(session.worktree, ["branch", "--show-current"], home), "vibe/board-chips");
  assert.match(git(session.worktree, ["log", "-1", "--format=%s"], home), /board chips handoff/, "the handed-off work is checked out");
  assert.equal(session.baseCommit, git(checkout, ["merge-base", "origin/main", "origin/vibe/board-chips"], home));

  handoffBranch(checkout, home, "vibe/iss-14666-names", "names only the branch");
  assert.equal(adopt(home, "vibe/iss-14666-names", "ISS-14666").status, 0, "a branch named for the ticket is ticket-linked");
});

test("ISS-14666 adopting an unrelated branch is refused before any worktree is made", (t) => {
  const { home, checkout } = setup(t);
  rememberRepo(home, checkout);
  handoffBranch(checkout, home, "vibe/other-work", "ISS-1: unrelated change");
  const refused = adopt(home, "vibe/other-work", "ISS-14666");
  assert.equal(refused.status, 1);
  assert.match(refused.json.error, /vibe\/other-work does not belong to ISS-14666/);
  assert.equal(existsSync(path.join(checkout, ".claude", "worktrees", "vibe-other-work")), false);
  assert.match(adopt(home, "vibe/other-work").json.error, /--adopt-branch needs --ticket/);
  assert.match(adopt(home, "feature/other-work", "ISS-14666").json.error, /--adopt-branch takes a vibe handoff branch/);
  assert.match(adopt(home, "vibe/missing", "ISS-14666").json.error, /neither local nor on origin/);
  const fresh = runNode(SCRIPT, ["new", "--slug", "other-work", "--summary", "x", "--mode", "blank", ...OPERATOR_ARGS], home);
  assert.match(fresh.json.error, /already exists.*--adopt-branch vibe\/other-work/, "a taken slug points at adopting it");
});
