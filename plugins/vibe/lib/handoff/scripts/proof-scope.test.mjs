import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { pushProofLines } from "../../../skills/fleet-orchestrator/scripts/push-proof.mjs";
import { passedGateHeads, proofGateProblems, pushReadyProofProblems, readProofReceipt, recordGatePass, recordMutationProof } from "./proof-receipts.mjs";
import { dayFromRuling, LONG_LIVED_SHAPE, longLivedBranch } from "./long-lived-branch-fixture.mjs";
import { sourceIdentity } from "../../vibe/scripts/tested-head.mjs";
import { sessionDecisionTable } from "../../vibe/scripts/session-artifact-paths.mjs";

const NO_PROOF = /has no mutation proof/;
const BEFORE = dayFromRuling(-3);
const AFTER = dayFromRuling(1);

/** A repository on `main` with code, and a session record, ready for a `vibe/scope` branch. */
function repo(t) {
  const root = mkdtempSync(path.join(tmpdir(), "vibe-proof-scope-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktree = path.join(root, "wt");
  mkdirSync(path.join(worktree, "src"), { recursive: true });
  const git = (args, at) => execFileSync("git", ["-C", worktree, "-c", "user.email=test@example.com", "-c", "user.name=Test", ...args],
    { encoding: "utf8", env: { ...process.env, ...(at ? { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } : {}) } }).trim();
  const write = (file, text) => writeFileSync(path.join(worktree, file), text);
  const commit = (message, at) => { git(["add", "-A"]); git(["commit", "-qm", message], at); return git(["rev-parse", "HEAD"]); };
  execFileSync("git", ["init", "-q", "-b", "main", worktree]);
  write("src/add.mjs", "export const add = (a, b) => a + b;\n");
  const main = commit("base", dayFromRuling(-30));
  git(["checkout", "-q", "-b", "vibe/scope"]);
  writeFileSync(path.join(git(["rev-parse", "--absolute-git-dir"]), "vibe-session.json"), JSON.stringify({ status: "active", summary: "Add a filter", flagKeys: { surfaces: [] } }));
  return { worktree, main, git, write, commit };
}

const testFile = (cases) => `import assert from "node:assert/strict";\nimport test from "node:test";\nimport { add } from "./add.mjs";\n${cases.map(([name, body]) => `\ntest("${name}", () => {\n${body}\n});\n`).join("")}`;
const gate = (r, options = {}) => proofGateProblems(r.worktree, { base: r.main, ticketText: "", bodyText: "", ...options });
const cases = (problems) => problems.map((line) => /case "([^"]+)"/.exec(line)?.[1] ?? line).sort();

test("AC-1 a case last committed before the 2026-12-01 ruling needs no proof; one added or changed after it does, on a branch begun before it", (t) => {
  const r = repo(t);
  r.write("src/add.test.mjs", testFile([["old one", "  assert.equal(add(1, 2), 3);"], ["old two", "  assert.equal(add(2, 2), 4);"]]));
  r.commit("old cases", BEFORE);
  r.write("src/add.test.mjs", testFile([["old one", "  assert.equal(add(1, 2), 3);"], ["old two", "  assert.equal(add(2, 3), 5);"], ["new one", "  assert.equal(add(0, 0), 0);"]]));
  const head = r.commit("new case and a changed old one", AFTER);
  for (const [where, options] of [["push-check", { head }], ["handoff and PR create", {}]]) {
    const problems = gate(r, options);
    assert.deepEqual(cases(problems), ["new one", "old two"], where);
    assert.ok(problems.every((line) => NO_PROOF.test(line)), where);
  }
  r.write("src/add.test.mjs", testFile([["old one", "  assert.equal(add(1, 1), 2);"], ["old two", "  assert.equal(add(2, 3), 5);"], ["new one", "  assert.equal(add(0, 0), 0);"]]));
  assert.deepEqual(cases(gate(r)), ["new one", "old one", "old two"], "an uncommitted change to an old case is a change after the ruling");
});

test("AC-1 a line deleted after the ruling inside a case committed before it brings the case back into scope", (t) => {
  const r = repo(t);
  r.write("src/add.test.mjs", testFile([["old one", "  assert.equal(add(1, 2), 3);\n  assert.equal(add(2, 2), 4);"]]));
  r.commit("old case", BEFORE);
  assert.deepEqual(gate(r), []);
  r.write("src/add.test.mjs", testFile([["old one", "  assert.equal(add(1, 2), 3);"]]));
  const head = r.commit("weaken the old case", AFTER);
  assert.deepEqual(cases(gate(r, { head })), ["old one"]);
});

test("missing inventory runs are required only for cases added or edited after the ruling", (t) => {
  const r = repo(t);
  const original = [["old unchanged", "  assert.equal(add(1, 2), 3);"], ["old edited", "  assert.equal(add(2, 2), 4);"]];
  r.write("src/add.test.mjs", testFile(original));
  r.commit("old cases", BEFORE);
  r.write("src/add.test.mjs", testFile([original[0], ["old edited", "  assert.equal(add(2, 3), 5);"],
    ["added later", "  assert.equal(add(0, 0), 0);"]]));
  const head = r.commit("edit and add cases", AFTER);
  const table = sessionDecisionTable(r.worktree);
  mkdirSync(path.dirname(table), { recursive: true });
  const names = ["old unchanged", "old edited", "added later", "invalid case name"];
  writeFileSync(table, "## Mutant Inventory\n\n| Test file | Case | Mutation | Outcome |\n| --- | --- | --- | --- |\n"
    + names.map((name) => `| src/add.test.mjs | ${name} | change add | killed |\n`).join(""));
  const fromInventory = (problems) => cases(problems.filter((problem) => problem.includes("mutant inventory lists")));
  assert.deepEqual(fromInventory(pushReadyProofProblems(r.worktree, { base: r.main, head, pushed: [head] })),
    ["added later", "invalid case name", "old edited"]);
  assert.deepEqual(fromInventory(gate(r)), ["added later", "invalid case name", "old edited"], "handoff and PR create");
});

test("a main merge alone does not reopen a pre-cutoff case, but a branch edit does", (t) => {
  const r = repo(t);
  const file = "src/add.test.mjs";
  const name = "pre-cutoff case";
  const writeCase = (body) => r.write(file, testFile([[name, body]]));
  r.git(["checkout", "-q", "main"]);
  writeCase("  assert.equal(add(1, 2), 3);");
  const pinned = r.commit("pre-existing test", BEFORE);
  r.git(["checkout", "-q", "vibe/scope"]);
  r.git(["merge", "-q", "--ff-only", "main"]);
  r.write("src/branch.mjs", "export const branch = true;\n");
  r.commit("unrelated branch work", BEFORE);
  const fork = r.git(["rev-parse", "HEAD"]);
  r.git(["checkout", "-q", "main"]);
  writeCase("  assert.equal(add(2, 3), 5);");
  const mergedMain = r.commit("main edits the test after the ruling", AFTER);
  // A newer unmerged edit must not replace the actual merge parent as the comparison snapshot.
  writeCase("  assert.equal(add(8, 9), 17);");
  r.commit("main advances again", dayFromRuling(2));
  r.git(["update-ref", "refs/remotes/origin/main", "main"]);
  r.git(["checkout", "-q", "vibe/scope"]);
  r.git(["merge", "-q", "--no-edit", mergedMain], dayFromRuling(3));
  const table = sessionDecisionTable(r.worktree);
  mkdirSync(path.dirname(table), { recursive: true });
  writeFileSync(table, `## Mutant Inventory\n\n| Test file | Case | Mutation | Outcome |\n| --- | --- | --- | --- |\n| ${file} | ${name} | change add | killed |\n`);

  const check = (head) => [
    pushReadyProofProblems(r.worktree, { base: pinned, head }),
    gate(r, { base: pinned }),
    gate(r, { base: mergedMain }),
  ];
  const board = (head) => pushProofLines("w", { worktree: r.worktree, branch: "vibe/scope" },
    { head, trustedBase: () => pinned, published: () => null }).refuse;
  const merged = r.git(["rev-parse", "HEAD"]);
  assert.deepEqual(check(merged), [[], [], []]);
  assert.deepEqual(board(merged), []);

  writeCase("  assert.equal(add(3, 4), 7);");
  const edited = r.commit("branch edits the same case", dayFromRuling(4));
  for (const problems of check(edited)) {
    assert.equal(problems.length, 2);
    assert.match(problems[0], NO_PROOF);
    assert.match(problems[1], /mutant inventory lists/);
    assert.deepEqual(cases(problems).filter((caseName) => caseName === name), [name, name]);
  }
  assert.equal(board(edited).filter((line) => line.startsWith("PROOF-MISSING")).length, 2);

  r.git(["checkout", "-q", "-b", "vibe/resolve", fork]);
  writeCase("  assert.equal(add(6, 7), 13);");
  r.commit("branch edits the assertion before the ruling", BEFORE);
  assert.throws(() => r.git(["merge", "-q", "--no-edit", mergedMain], dayFromRuling(3)), /Command failed/);
  writeCase("  assert.equal(add(2, 3), 5);");
  const resolved = r.commit("resolve the merge by accepting main's version of the case", dayFromRuling(3));
  assert.deepEqual(check(resolved), [[], [], []]);
});

test("AC-2 a long-lived branch with many inherited cases, a main sync and one new case gets exactly one refusal", (t) => {
  const shape = LONG_LIVED_SHAPE;
  const f = longLivedBranch(t);
  const check = (options) => proofGateProblems(f.worktree, { base: f.main, ticketText: "", bodyText: "", ...options });
  assert.deepEqual(check({ head: f.head, accepted: { pushed: [f.pushed] } }).map((line) => line.replace(/"[^"]+"/, "<case>")),
    ["test src/new.test.mjs case <case> has no mutation proof (proof-receipts.mjs mutation)"], "push-check");
  assert.equal(check({ head: f.head }).length, shape.newCases, "the handoff gate and PR create read the same pre-ruling scope");
  const uncommitted = longLivedBranch(t, { commitNew: false });
  assert.equal(proofGateProblems(uncommitted.worktree, { base: uncommitted.main, ticketText: "", bodyText: "" }).length, shape.newCases, "an uncommitted new case at handoff");
});

test("proof scope follows the fetched default branch when its name is trunk", (t) => {
  const r = repo(t);
  r.git(["switch", "-qc", "trunk"]);
  r.write("src/add.test.mjs", testFile([["inherited", "  assert.equal(add(1, 2), 3);"]]));
  r.commit("test on the default branch", AFTER);
  r.git(["update-ref", "refs/remotes/origin/trunk", "HEAD"]);
  r.git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]);
  r.git(["switch", "-q", "vibe/scope"]);
  r.git(["merge", "-q", "--no-ff", "--no-edit", "origin/trunk"], AFTER);
  assert.deepEqual(gate(r), []);
  r.write("src/add.test.mjs", testFile([["inherited", "  assert.equal(add(2, 2), 4);"]]));
  assert.deepEqual(cases(gate(r)), ["inherited"]);
});

/** A branch begun after the ruling: two cases passed the gate at `passed`, one more was pushed by a redeploy, main was synced and a fourth added. */
function afterRuling(t) {
  const r = repo(t);
  r.write("src/add.test.mjs", testFile([["gated", "  assert.equal(add(1, 2), 3);"]]));
  const passed = r.commit("gated case", dayFromRuling(1));
  r.write("src/add.test.mjs", testFile([["gated", "  assert.equal(add(1, 2), 3);"], ["redeployed", "  assert.equal(add(2, 2), 4);"]]));
  const pushed = r.commit("redeployed case", dayFromRuling(1.1));
  r.git(["checkout", "-q", "main"]);
  r.write("src/main.test.mjs", `import test from "node:test";\n\ntest("main case", () => {});\n`);
  r.main = r.commit("main moves on", dayFromRuling(1.2));
  r.git(["checkout", "-q", "vibe/scope"]);
  r.git(["merge", "-q", "--no-edit", "main"], dayFromRuling(1.3));
  r.write("src/add.test.mjs", testFile([["gated", "  assert.equal(add(1, 2), 3);"], ["redeployed", "  assert.equal(add(2, 2), 4);"], ["latest", "  assert.equal(add(0, 0), 0);"]]));
  const head = r.commit("latest case", dayFromRuling(1.4));
  return { ...r, passed, pushed, head };
}

test("AC-2 after a redeploy push past the last gate pass, push-check asks only what changed since the push; handoff and PR create ask what changed since the pass", (t) => {
  const r = afterRuling(t);
  assert.deepEqual(cases(gate(r, { head: r.head, accepted: { pushed: [r.pushed], passed: [r.passed] } })), ["latest"], "push-check");
  assert.deepEqual(cases(gate(r, { head: r.head, accepted: { passed: [r.passed] } })), ["latest", "redeployed"], "handoff gate");
  assert.deepEqual(cases(gate(r, { accepted: { passed: [r.passed] } })), ["latest", "redeployed"], "PR create reads the worktree with the gate's passed heads");
  assert.deepEqual(cases(gate(r, { head: r.head })), ["gated", "latest", "redeployed"], "no accepted head: every case changed after the ruling");
});

test("AC-2 the push-check form reads the last passed gate head from the receipt and the pushed head from its caller", (t) => {
  const r = afterRuling(t);
  assert.deepEqual(passedGateHeads(r.worktree), []);
  r.git(["checkout", "-q", r.passed]);
  assert.equal(recordGatePass(r.worktree, sourceIdentity(r.worktree)).head, r.passed);
  r.git(["checkout", "-q", "vibe/scope"]);
  r.write("src/scratch.txt", "uncommitted\n");
  assert.equal(recordGatePass(r.worktree, sourceIdentity(r.worktree)), null, "a gate pass on uncommitted source is no commit to compare with");
  assert.deepEqual(passedGateHeads(r.worktree), [r.passed]);
  const push = (pushed) => cases(pushReadyProofProblems(r.worktree, { base: r.main, head: r.head, pushed }));
  assert.deepEqual(push([r.pushed]), ["latest"]);
  assert.deepEqual(push([]), ["latest", "redeployed"]);
});

test("ruling split: a case committed before the ruling is never asked, even when its old proof expired", (t) => {
  const r = repo(t);
  r.write("src/add.test.mjs", testFile([["old one", "  assert.equal(add(1, 2), 3);"]]));
  r.commit("old case", BEFORE);
  const receipt = path.join(r.git(["rev-parse", "--absolute-git-dir"]), "vibe-proof-receipt.json");
  writeFileSync(receipt, JSON.stringify({ mutations: [{ path: "src/add.test.mjs", case: "old one", target: "src/add.mjs", caseSha256: "0".repeat(64), testSha256: "0".repeat(64), targetSha256: "0".repeat(64), mutatedExit: 1, restoredPass: true }] }));
  r.write("src/add.mjs", "export const add = (a, b) => b + a;\n");
  const head = r.commit("the code under test changes", AFTER);
  const testLines = (problems) => problems.filter((line) => line.startsWith("test "));
  assert.deepEqual(testLines(gate(r, { head })), []);
  assert.deepEqual(testLines(gate(r, { head, accepted: { passed: [head] } })), []);
});

test("ruling split: a case exempt only by the last gate pass is still asked when the code it tests changed", (t) => {
  const r = repo(t);
  r.write("src/add.test.mjs", testFile([["adds", "  assert.equal(add(1, 2), 3);"]]));
  r.commit("case", AFTER);
  recordMutationProof(r.worktree, { path: "src/add.test.mjs", case: "adds", target: "src/add.mjs", mutation: "add subtracts", find: "a + b", replace: "a - b",
    command: "node --test src/add.test.mjs", request: "r1-build", grant: "tests-required" });
  const passed = r.git(["rev-parse", "HEAD"]);
  assert.ok(gate(r, { head: passed }).every((line) => !/case "adds"/.test(line)), "the proof holds where the gate passed");
  r.write("src/add.mjs", "export const add = (a, b) => b + a;\n");
  const head = r.commit("the code under test changes", dayFromRuling(2));
  const asked = gate(r, { head, accepted: { passed: [passed] } }).filter((line) => /case "adds"/.test(line));
  assert.equal(asked.length, 1);
  assert.match(asked[0], /its mutation proof no longer holds/);
  assert.equal(readProofReceipt(r.worktree).mutations.length, 1);
});

test("ruling split: a case exempt at push-check only by the pushed head, never proven, is asked at the handoff gate and PR create", (t) => {
  const r = repo(t);
  r.write("src/add.test.mjs", testFile([["pushed only", "  assert.equal(add(1, 2), 3);"]]));
  const pushed = r.commit("pushed case", AFTER);
  assert.deepEqual(gate(r, { head: pushed, accepted: { pushed: [pushed] } }), [], "push-check");
  assert.deepEqual(cases(gate(r, { head: pushed })), ["pushed only"], "handoff gate");
  assert.deepEqual(cases(gate(r)), ["pushed only"], "PR create");
  assert.match(readFileSync(path.join(r.worktree, "src/add.test.mjs"), "utf8"), /pushed only/);
});
