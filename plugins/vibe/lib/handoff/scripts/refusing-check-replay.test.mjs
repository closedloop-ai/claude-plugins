// A pull request that changes a replayed refusing check needs that check replayed against real work on its exact tree
// (refusing-check-replay.mjs), read by PR create.
import { assertPolicyAdvisory } from "../../../skills/vibe/scripts/policy-refusal-guard-test-support.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { REPLAY_RECEIPT } from "./refusing-check-replay.mjs";
import { longLivedBranch } from "./long-lived-branch-fixture.mjs";
import { CI_LANES, recordLanes } from "./full-ci-fixture.mjs";

const SCRIPT = fileURLToPath(new URL("./refusing-check-replay.mjs", import.meta.url));
const SCRIPTS = "plugins/vibe/lib/handoff/scripts";

/** A plugin repository whose branch changes the proof scope, with origin's main at its base. */
function pluginChange(t) {
  const worktree = mkdtempSync(path.join(tmpdir(), "vibe-replay-pr-"));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", worktree, "-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", worktree]);
  mkdirSync(path.join(worktree, SCRIPTS), { recursive: true });
  writeFileSync(path.join(worktree, SCRIPTS, "refusing-checks.mjs"), "export {};\n");
  writeFileSync(path.join(worktree, SCRIPTS, "proof-scope.mjs"), "export const scope = 1;\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("checkout", "-q", "-b", "feat/scope");
  writeFileSync(path.join(worktree, SCRIPTS, "proof-scope.mjs"), "export const scope = 2;\n");
  git("add", ".");
  git("commit", "-qm", "change the scope");
  const receipt = path.join(git("rev-parse", "--absolute-git-dir"), REPLAY_RECEIPT);
  return { worktree, git, base, head: git("rev-parse", "HEAD"), receipt };
}

test("replay records findings and writes the receipt for the proposed tree", (t) => {
  const pr = pluginChange(t);
  const target = longLivedBranch(t);
  target.git("update-ref", "refs/remotes/origin/main", target.main);
  target.git("branch", "pushed", target.pushed);
  target.git("branch", "--set-upstream-to=pushed");
  const args = [SCRIPT, "--worktree", pr.worktree, "--target", target.worktree, "--check", "proofGateProblems"];
  const run = () => spawnSync(process.execPath, args, { encoding: "utf8", env: { ...process.env, CLAUDE_CODE_SESSION_ID: "" } });
  const session = path.join(target.gitDir, "vibe-session.json");
  const original = readFileSync(session, "utf8");
  writeFileSync(session, JSON.stringify({ ...JSON.parse(original), summary: "Fix a broken fixture" }));
  const reported = run();
  assert.equal(reported.status, 0, reported.stderr);
  assertPolicyAdvisory(reported.stderr, "CHECK_REPLAY_FINDINGS", /proofGateProblems: [1-9]/, /inspect the replay receipt/);
  const receipt = JSON.parse(readFileSync(pr.receipt, "utf8"));
  assert.equal(receipt.head, pr.head);
  assert.ok(receipt.targets[0].refusals.proofGateProblems > 0);
  writeFileSync(session, original);
  recordLanes(target.worktree, target.pushed, CI_LANES.map(({ command }) => command));
  assert.equal(run().status, 0);
  assert.equal(JSON.parse(readFileSync(pr.receipt, "utf8")).targets[0].refusals.proofGateProblems, 0);
});

test("replay uses the configured base even when origin/HEAD resolves", async t => {
  const pr = pluginChange(t);
  pr.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  pr.git("config", "vibe.baseRef", "integration");
  const { replayTarget } = await import("./refusing-check-replay.mjs");
  const replay = () => replayTarget(pr.worktree, pr.head, ["e2eGateProblems"]);
  assert.throws(replay, /integration/);
  pr.git("update-ref", "refs/remotes/origin/integration", pr.head);
  assert.deepEqual(replay().refusals, { e2eGateProblems: [] });
});
