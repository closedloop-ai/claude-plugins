import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { git } from "./test-fixtures.mjs";
import { ghPrinting, newSession, recordFile, runNode, SCRIPT } from "./vibe-sessions-test-fixture.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";

const { assertVibeCreatedWorktree } = await vibeCore("lib/vibe/scripts/session-record.mjs");

// ISS-14052: a session that continues after its pull request merged moves to a follow-up branch.
const REPO = "acme/app";

/** A session whose pushed branch was handed off as pull request 42, and the PR's JSON as GitHub would return it. */
function handedOff(t, slug) {
  const fixture = newSession(t, slug);
  const { home, worktree } = fixture;
  writeFileSync(path.join(worktree, "work.txt"), "first change\n");
  git(worktree, ["add", "-A"], home);
  git(worktree, ["commit", "-q", "-m", "first change"], home);
  git(worktree, ["push", "-q", "-u", "origin", "HEAD"], home);
  const head = git(worktree, ["rev-parse", "HEAD"], home);
  const pr = (extra = {}) => ({ number: 42, state: "open", merged_at: null, head: { sha: head, ref: `vibe/${slug}` },
    base: { repo: { full_name: REPO } }, ...extra });
  const touched = runNode(SCRIPT, ["touch", "--worktree", worktree, "--status", "handed-off", "--pr-repo", REPO, "--pr-number", "42",
    "--pr-head", head], home, ghPrinting(fixture.root, pr()));
  assert.equal(touched.status, 0, JSON.stringify(touched.json));
  return { ...fixture, head, pr };
}

/** Check out `branch` in the worktree from fresh origin main. */
function followUp(worktree, home, branch) {
  git(worktree, ["fetch", "-q", "origin", "main"], home);
  git(worktree, ["checkout", "-q", "-b", branch, "origin/main"], home);
}

test("ISS-14052 a session continuing after a merged pull request moves to its follow-up branch and stays owned there", (t) => {
  const { home, worktree, root, pr } = handedOff(t, "chips");
  followUp(worktree, home, "vibe/chips-follow-up");
  const merged = ghPrinting(root, pr({ state: "closed", merged_at: "2026-12-07T10:00:00Z" }));
  const moved = runNode(SCRIPT, ["move-branch", "--worktree", worktree, "--branch", "vibe/chips-follow-up"], home, merged);
  assert.equal(moved.status, 0, JSON.stringify(moved.json));
  const record = JSON.parse(readFileSync(recordFile(worktree, home), "utf8"));
  assert.equal(record.branch, "vibe/chips-follow-up");
  assert.equal(record.status, "active");
  assert.equal(record.pullRequest, null);
  assert.equal(record.baseCommit, git(worktree, ["rev-parse", "origin/main"], home));
  assert.deepEqual(record.branchHistory.map(({ from, to }) => [from, to]), [["vibe/chips", "vibe/chips-follow-up"]]);
  assert.equal(record.branchHistory[0].pullRequest.number, 42);
  // Main-sync, the inventory, the handoff gate and the PR guard each match the record's branch to the checkout's,
  // and the canonical-worktree check accepts the moved branch.
  assert.equal(record.branch, git(worktree, ["branch", "--show-current"], home));
  assert.doesNotThrow(() => assertVibeCreatedWorktree(worktree, record));
  const touched = runNode(SCRIPT, ["touch", "--worktree", worktree, "--summary", "follow-up"], home);
  assert.equal(touched.status, 0, JSON.stringify(touched.json));
});

test("ISS-14052 moving is refused while the earlier pull request is open, off current main, or with unpushed work", (t) => {
  const { home, worktree, root, pr, checkout } = handedOff(t, "tabs");
  followUp(worktree, home, "vibe/tabs-follow-up");
  const move = (env, branch = "vibe/tabs-follow-up") => runNode(SCRIPT, ["move-branch", "--worktree", worktree, "--branch", branch], home, env);
  const open = move(ghPrinting(root, pr()));
  assert.equal(open.status, 1);
  assert.match(open.json.error, /acme\/app#42 is OPEN, not merged/);
  const merged = ghPrinting(root, pr({ state: "closed", merged_at: "2026-12-07T10:00:00Z" }));
  assert.match(move(merged, "vibe/elsewhere").json.error, /Check out vibe\/elsewhere in the session worktree first/);
  writeFileSync(path.join(checkout, "main-moved.txt"), "main moved on\n");
  git(checkout, ["add", "main-moved.txt"], home);
  git(checkout, ["commit", "-q", "-m", "main moves on"], home);
  git(checkout, ["push", "-q", "origin", "main"], home);
  assert.match(move(merged).json.error, /vibe\/tabs-follow-up is not based on current main/);
  git(worktree, ["checkout", "-q", "-B", "vibe/tabs-follow-up", "origin/main"], home);
  git(worktree, ["checkout", "-q", "vibe/tabs"], home);
  writeFileSync(path.join(worktree, "late.txt"), "never pushed\n");
  git(worktree, ["add", "-A"], home);
  git(worktree, ["commit", "-q", "-m", "late change"], home);
  git(worktree, ["checkout", "-q", "vibe/tabs-follow-up"], home);
  assert.match(move(merged).json.error, /vibe\/tabs still has 1 commit that is neither in the merged pull request nor on main/);
  assert.equal(JSON.parse(readFileSync(recordFile(worktree, home), "utf8")).branch, "vibe/tabs", "a refused move changes nothing");
});
