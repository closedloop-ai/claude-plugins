// The handoff gate and its PR-create read side scope mutation proofs by the last head that passed the gate, never by a pushed head (proof-scope.mjs).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { gatePath, handoffGateProblem } from "../../../lib/handoff/scripts/handoff-gate-check.mjs";
import { readProofReceipt } from "../../../lib/handoff/scripts/proof-receipts.mjs";
import { recordHandoffGate } from "./handoff-gate.mjs";
import { PROVIDER_BINDING, seedAlignedDecisionTable, SYMPHONY_REMOTE } from "../../vibe/scripts/test-fixtures.mjs";
import { RULINGS } from "./targeted-tests-ruling-test-fixture.mjs";
import { passingReviewReceipts } from "./handoff-review-test-fixture.mjs";

const AFTER_RULING = "2026-12-02T12:00:00Z";

/** A vibe worktree with a fetched origin main, a session record and a PR body. */
function fixture(t) {
  const worktree = mkdtempSync(path.join(tmpdir(), "vibe-gate-scope-"));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", worktree, "-c", "user.email=test@example.com", "-c", "user.name=Test", ...args],
    { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: AFTER_RULING, GIT_COMMITTER_DATE: AFTER_RULING } }).trim();
  execFileSync("git", ["init", "-q", "-b", "vibe/example", worktree]);
  writeFileSync(path.join(worktree, "file.txt"), "base\n");
  git("add", ".");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const gitDir = git("rev-parse", "--absolute-git-dir");
  const origin = path.join(gitDir, "origin.git");
  execFileSync("git", ["init", "--bare", "-q", origin]);
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "HEAD:refs/heads/main");
  writeFileSync(path.join(gitDir, "vibe-session.json"), `${JSON.stringify({ flagKeys: { surfaces: [] } })}\n`);
  seedAlignedDecisionTable(worktree);
  const body = path.join(gitDir, "body.md");
  writeFileSync(body, "PR body\n");
  const commit = (file, text) => { writeFileSync(path.join(worktree, file), text); git("add", "."); git("commit", "-qm", file); return git("rev-parse", "HEAD"); };
  const mark = (warn, inventoryResult, options = {}) => {
    const receipts = passingReviewReceipts(worktree);
    return recordHandoffGate({ worktree, base: "main", body, runs: receipts[0], receipts, ...options }, {
      warn, runScript: () => inventoryResult ?? ({ status: 0, stdout: JSON.stringify({ ok: true, blocking: { prBody: true, prEvidence: true } }), stderr: "" }) });
  };
  return { worktree, gitDir, git, body, commit, mark };
}

test("ISS-16226 the e2e evidence check runs when a rulings file is given", (t) => {
  const f = fixture(t);
  const origin = f.git("remote", "get-url", "origin").trim();
  f.git("remote", "set-url", "origin", SYMPHONY_REMOTE);
  f.git("config", `url.${origin}.insteadOf`, SYMPHONY_REMOTE);
  writeFileSync(path.join(f.gitDir, "vibe-session.json"), JSON.stringify({ flagKeys: { surfaces: [] }, provider: PROVIDER_BINDING }));
  f.commit("source.txt", "changed\n");
  const rulings = path.join(f.gitDir, "rulings.md");
  writeFileSync(rulings, RULINGS);
  const warnings = [];
  f.mark((line) => warnings.push(line), undefined, { rulings });
  const e2e = warnings.filter((line) => line.startsWith("E2E-NOT-RUN"));
  assert.match(e2e.join("\n"), /required web e2e lane/);
  assert.doesNotMatch(e2e.join("\n"), /could not check e2e evidence/);
});

const unproved = (name) => `import test from "node:test";\n\ntest("${name}", () => {});\n`;

test("ISS-14325 handoff names the active rule when the inventory times out", (t) => {
  const f = fixture(t);
  f.commit("source.txt", "changed\n");
  const error = Object.assign(new Error("spawnSync ETIMEDOUT"), { code: "ETIMEDOUT" });
  assert.throws(() => f.mark(() => {}, { status: null, stdout: "", stderr: "", error }),
    /pull-request inventory timed out after \d+s/);
  const stderr = "inventory step: read diff\ninventory step: checkStoryStateCoverage\n";
  assert.throws(() => f.mark(() => {}, { status: null, stdout: "", stderr, error }),
    /pull-request inventory \(checkStoryStateCoverage\) timed out after \d+s/);
  assert.throws(() => f.mark(() => {}, { status: 1, stdout: "", stderr: stderr + "rule failed\n" }),
    /pull-request inventory \(checkStoryStateCoverage\) failed: rule failed/);
});

test("handoff keeps the frozen render verdict alongside the writer's acceptance", (t) => {
  const f = fixture(t);
  const commit = f.commit("source.txt", "changed\n");
  const frozenRenderDisposition = { status: "accepted-change", verdict: "FROZEN BLOCK", commit,
    criterion: "AC-1", stories: [{ id: "table--default" }] };
  const inventory = { status: 0, stderr: "", stdout: JSON.stringify({ ok: true, blocking: { prBody: true, prEvidence: true },
    diffRules: { frozenRenderDisposition } }) };
  assert.deepEqual(f.mark(() => {}, inventory).frozenRenderDisposition, frozenRenderDisposition);
  assert.deepEqual(JSON.parse(readFileSync(gatePath(f.worktree), "utf8")).frozenRenderDisposition, frozenRenderDisposition);
});

test("the handoff gate asks about a case pushed by a redeploy after its last pass; PR create reads the passed heads the gate counted", (t) => {
  const f = fixture(t);
  const passed = f.commit("passed.test.mjs", unproved("passed case"));
  writeFileSync(path.join(f.gitDir, "vibe-proof-receipt.json"), JSON.stringify({ gatePassed: { head: passed, at: AFTER_RULING } }));
  const redeployed = f.commit("redeployed.test.mjs", unproved("redeployed case"));
  f.git("update-ref", "refs/remotes/origin/vibe/example", redeployed);
  f.git("branch", "--set-upstream-to=origin/vibe/example");
  const warnings = [];
  f.mark((line) => warnings.push(line));
  assert.match(warnings.join("\n"), /case "redeployed case" has no mutation proof/);
  assert.doesNotMatch(warnings.join("\n"), /passed case/);
  assert.equal(readProofReceipt(f.worktree).gatePassed.head, passed, "an advisory handoff cannot accept an unproved case");
  assert.equal(handoffGateProblem(f.worktree, { base: "main", bodyFile: f.body }), null);
  assert.match(handoffGateProblem(f.worktree, { base: "main", bodyFile: f.body, creatingPullRequest: true }),
    /case "redeployed case" has no mutation proof/);
  f.git("rm", "-q", "redeployed.test.mjs");
  f.git("commit", "-qm", "drop the redeployed case");
  const head = f.git("rev-parse", "HEAD");
  f.mark();
  const witness = JSON.parse(readFileSync(gatePath(f.worktree), "utf8"));
  assert.deepEqual(witness.proofAccepted, { passed: [passed] });
  assert.equal(readProofReceipt(f.worktree).gatePassed.head, head, "the gate records the head it passed");
  assert.equal(handoffGateProblem(f.worktree, { base: "main", bodyFile: f.body }), null);
  writeFileSync(gatePath(f.worktree), JSON.stringify({ ...witness, proofAccepted: undefined }));
  assert.match(handoffGateProblem(f.worktree, { base: "main", bodyFile: f.body, creatingPullRequest: true }) ?? "", /handoff proof receipts: test passed\.test\.mjs case "passed case" has no mutation proof/,
    "PR create counts only the passed heads the witness recorded");
});

test("ISS-15204 inventory blockers survive unrelated GitHub CLI hints", (t) => {
  const f = fixture(t);
  f.commit("source.txt", "changed\n");
  const fix = "Declare each as a recipe report output, or have its test or build command clean it";
  const publicationProblem = "the preview source does not match the prototype";
  const stdout = JSON.stringify({ ok: false, blocking: { forbiddenPaths: false, runLeftoversCleared: false,
    localPlansUntracked: false, prototypePublicationCurrent: false },
    unexplainedLockfileEntries: ["packages/0@1.0.0"], runLeftovers: { paths: ["out/runner"], fix },
    trackedLocalPlans: [".closedloop-ai/plans/local.md"], publicationProblem });
  assert.throws(() => f.mark(() => {}, { status: 1, stdout, stderr: "hint: gh event listen" }),
    error => /forbiddenPaths/.test(error.message) && error.message.includes("packages/0@1.0.0")
      && error.message.includes("out/runner") && error.message.includes(fix)
      && error.message.includes(".closedloop-ai/plans/local.md") && error.message.includes(publicationProblem)
      && !/event listen/.test(error.message));
});
