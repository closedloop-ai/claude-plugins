// A pull request that changes a replayed refusing check needs that check replayed against real work on its exact tree
// (refusing-check-replay.mjs), read by PR create.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { REFUSAL_REPLAY_OVERRIDE, REPLAY_RECEIPT, refusalReplayProblem } from "./refusing-check-replay.mjs";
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

test("class A: a change to a replayed check is refused until a replay against real work on its tree refuses nothing accepted", (t) => {
  const pr = pluginChange(t);
  const check = (bodyText = "") => refusalReplayProblem(pr.worktree, { base: pr.base, head: pr.head, bodyText });
  assert.match(check() ?? "", /changes refusing checks \(proofGateProblems, pushReadyProofProblems\) that have not been replayed against real work on this head/);
  const target = longLivedBranch(t);
  target.git("update-ref", "refs/remotes/origin/main", target.main);
  target.git("branch", "pushed", target.pushed);
  target.git("branch", "--set-upstream-to=pushed");
  recordLanes(target.worktree, target.pushed, CI_LANES.map(({ command }) => command));
  const run = spawnSync(process.execPath, [SCRIPT, "--worktree", pr.worktree, "--target", target.worktree], { encoding: "utf8", env: { ...process.env, CLAUDE_CODE_SESSION_ID: "" } });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, new RegExp(`${target.pushed.slice(0, 12)} .+ pushReadyProofProblems: 0`));
  assert.equal(check(), null);
  const receipt = JSON.parse(readFileSync(pr.receipt, "utf8"));
  writeFileSync(pr.receipt, JSON.stringify({ ...receipt, targets: [{ ...receipt.targets[0], refusals: { ...receipt.targets[0].refusals, proofGateProblems: 551 } }] }));
  assert.match(check() ?? "", /checks refusing accepted work \(proofGateProblems refused 551 at [0-9a-f]{12}\)/);
  assert.equal(check(`Vibe gate override: #12: ${REFUSAL_REPLAY_OVERRIDE}: "cases changed after the ruling are asked" (orchestrator, 2026-12-02)\n`), null);
  writeFileSync(pr.receipt, JSON.stringify({ ...receipt, targets: [] }));
  assert.match(check() ?? "", /does not cover any real target/);
  writeFileSync(pr.receipt, JSON.stringify({ ...receipt, treeSha256: "0".repeat(64) }));
  assert.match(check() ?? "", /not been replayed against real work on this head/, "a replay of another tree does not count");
});

test("class A: a change outside the replayed checks, or in a repository without the registry, needs no replay", (t) => {
  const pr = pluginChange(t);
  writeFileSync(path.join(pr.worktree, "README.md"), "docs\n");
  pr.git("add", ".");
  pr.git("commit", "-qm", "docs");
  assert.ok(refusalReplayProblem(pr.worktree, { base: pr.head, head: pr.git("rev-parse", "HEAD") }) === null);
  pr.git("rm", "-q", `${SCRIPTS}/refusing-checks.mjs`);
  pr.git("commit", "-qm", "no registry");
  assert.equal(refusalReplayProblem(pr.worktree, { base: () => { throw new Error("not read"); }, head: pr.git("rev-parse", "HEAD") }), null);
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
