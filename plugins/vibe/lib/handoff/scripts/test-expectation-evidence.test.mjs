import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";
import { bindProviderInProcess } from "../../../skills/vibe/scripts/test-fixtures.mjs";
import { bitbucketMergeProblem, mergeProblem } from "../../../hooks/merge-guard.mjs";
import { recordWriterApprovalClaims } from "../../../hooks/questions-desk-stop.mjs";
import { pushExpectationAdvice } from "../../../hooks/pre-tool-use.mjs";
import { ProviderBroken } from "../../vibe/scripts/provider.mjs";
import { advisePushExpectations, approvalClaimWarnings, expectationRulings, mergeExpectationProblem, mergeExpectationWarning, pushExpectationEvidence, pushPullRequest, pushReviewEvidence, recordedExpectationLines, testExpectationEvidence } from "./test-expectation-evidence.mjs";

const file = "restore.integration.test.ts";

/** The warnings a merge prints; the citation check never refuses one. */
function mergeWarnings(command, gh, options) {
  const warnings = [];
  assert.equal(mergeProblem(command, gh, { ...options, warn: line => warnings.push(line) }), null);
  return warnings;
}

test("handoff formats recorded criterion and ruling sources only for the exact changed expectations", () => {
  const criterionFile = "src/visibility.test.ts", rulingFile = "src/order.test.ts";
  const lines = recordedExpectationLines([
    { path: criterionFile, line: 3, source: "unsourced" },
    { path: rulingFile, line: 8, source: "unsourced" },
    { path: rulingFile, line: 80, source: "unsourced" },
    { path: criterionFile, line: 5, source: "ISS-55 AC-3" },
  ], "ISS-55", [{ id: "AC-2", text: `Change the visibility assertion in \`${criterionFile}\`.` }],
  [{ date: "2026-12-16", decision: `Update the ordering expectation in \`${rulingFile}:8\`.` }]);
  assert.deepEqual(lines, [
    `Test expectation source: \`${criterionFile}:3\` — ISS-55 AC-2`,
    `Test expectation source: \`${rulingFile}:8\` — Ruling 2026-12-16 "${rulingFile}:8"`,
  ]);
});
const sessions = new URL("../../../skills/vibe/scripts/vibe-sessions.mjs", import.meta.url);
// The three expectation changes from PR #10722, 72ade9249b vs parent 5f65b834.
const before = [
  'expect(() => restored.requireReady()).toThrow("replay has not completed");',
  'expect(bucket.versions).toHaveLength(2);',
  'expect(() => restored.requireReady()).toThrow("replay has not completed");',
  'expect(bucket.versions).toHaveLength(2);',
  'expect(await checkpoint()).not.toEqual({ journalId, position: 1n });',
];
const premature = 'expect(restored.requireReady().port).toBe(port);';
const reset = 'expect(await checkpoint()).toEqual({ journalId, position: 0n });';
const after = [premature, 'expect(await sessionExists(fixture.sessionArtifactId)).toBe(false);',
  reset, before[1], premature, before[3], reset];

function fixture(t, { conflict = false } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "test-evidence-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const put = (name, contents) => writeFileSync(path.join(dir, name), contents);
  function commit(message) {
    git("add", "-A");
    git("commit", "--allow-empty", "-qm", message);
    return git("rev-parse", "HEAD");
  }
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  const contents = lines => lines.join("\n") + "\n";
  put(file, contents(conflict ? [before[0].replace("replay has not completed", "old message"), ...before.slice(1)] : before));
  const initial = commit("Write existing assertions");
  git("switch", "-q", "-c", "vibe/fixture");
  put("writer.md", "branch\n");
  if (conflict) put(file, contents([before[0].replace("replay has not completed", "branch message"), ...before.slice(1)]));
  const first = commit("Write feature on first parent");
  git("switch", "-q", "main");
  put("base.md", "main\n");
  if (conflict) put(file, contents(before));
  const base = commit("Advance main");
  git("switch", "-q", "vibe/fixture");
  return { dir, git, put, commit, initial, first, base };
}

test("ISS-16038 reports expectation inversions inside a main merge and every merge-only resolution hunk", t => {
  const { dir, git, put, commit, base, first } = fixture(t, { conflict: true });
  assert.throws(() => git("merge", "--no-commit", "--no-ff", "main"), /CONFLICT|Command failed/);
  assert.equal(git("diff", "--name-only", "--diff-filter=U"), file);
  put(file, after.join("\n") + "\n");
  put("implementation.mjs", "export const readiness = 'hash confirmed';\n");
  const head = commit("Merge main");
  assert.equal(git("rev-list", "--parents", "-1", head), [head, first, base].join(" "));
  for (const parent of [first, base]) {
    assert.ok(git("diff", "-U0", parent, head, "--", file).includes("+" + premature));
  }
  const evidence = pushExpectationEvidence(dir, { base, head, report: "The approved gate behavior now applies." });
  assert.deepEqual(evidence.changes.map(row => [row.path, row.line, row.source]), [
    [file, 1, "unsourced"], [file, 5, "unsourced"], [file, 7, "unsourced"],
  ]);
  assert.deepEqual(evidence.mergeHunks.map(row => [row.path, row.line, row.review]), [
    ["implementation.mjs", 1, true], [file, 1, true], [file, 5, true], [file, 7, true],
  ]);
  assert.deepEqual(evidence.approvalClaims.map(row => row.line), [1]);
  git("update-ref", "refs/remotes/origin/main", base);
  const review = pushReviewEvidence(dir, { base, head }, { advisory: () => {} });
  assert.deepEqual(review.mergeResolutionReview, evidence.mergeHunks);
  const command = execFileSync(process.execPath, [fileURLToPath(sessions), "push-expectations", "--worktree", dir], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  assert.deepEqual(JSON.parse(command).mergeResolutionReview, evidence.mergeHunks);
  const routed = [];
  const notes = advisePushExpectations(dir, { base, head }, { inspect: () => evidence, advisory: row => routed.push(row) });
  assert.deepEqual(routed.filter(row => row.code === "MERGE_RESOLUTION_REVIEW").map(row => row.found),
    evidence.mergeHunks.map(row => `${head} ${row.path}:${row.line} (${row.count} lines)`));
  assert.ok(notes.some(note => note.includes("independent read-only reviewer before pushing")));
});

test("a verbatim file move is silent, but a widened matcher and disabling a test are reported", t => {
  const { dir, git, put, commit, base } = fixture(t);
  const moved = "moved.integration.test.ts";
  git("mv", file, moved);
  const rename = commit("Move spec verbatim");
  assert.deepEqual(pushExpectationEvidence(dir, { base, head: rename }).changes, []);
  put(moved, after.join("\n") + "\ntest.skip('remaining contract', () => {});\n");
  const changed = commit("Alter renamed expectations");
  const found = pushExpectationEvidence(dir, { base: rename, head: changed }).changes;
  assert.ok(found.some(row => row.path === moved && row.line === 1 && row.kind === "changed-expectation"));
  assert.ok(found.some(row => row.path === moved && row.line === 8 && row.kind === "disabled-test"));
});

test("the merge guard lets a merge and an auto-arm with an unsourced expectation go on with one warning (ISS-16226 AC-98)", t => {
  const { dir, git, put, commit, base } = fixture(t);
  put(file, after.join("\n") + "\n");
  const head = commit("Implement the changed readiness");
  let body = "Source-backed author note";
  const gh = args => {
    if (args[0] === "api") return "owner";
    return JSON.stringify({ author: { login: "owner" }, number: 7, headRefName: "vibe/fixture", baseRefOid: base, headRefOid: head, body });
  };
  const uncited = [`Merge warning: test expectations changed with no current source at ${[1, 5, 7].map(line => `${file}:${line}`).join(", ")}. The merge goes on.`];
  const merge = command => mergeWarnings(command, gh, { cwd: dir });
  assert.deepEqual(merge("gh pr merge 7 --squash"), uncited);
  assert.deepEqual(merge("gh pr merge 7 --auto"), uncited);
  assert.deepEqual(merge("gh pr merge 7 --disable-auto"), []);
  body = [1, 5, 7].map(line => "Test expectation source: " + file + ":" + line + " — ISS-55 AC-2").join("\n");
  assert.deepEqual(merge("gh pr merge 7 --auto"), uncited, "the pull request body is not a source");
  git("commit", "--allow-empty", "-m", "Cite the authority\n\n" + body);
  const cited = git("rev-parse", "HEAD");
  assert.equal(mergeExpectationWarning(dir, { number: 7, baseRefOid: base, headRefOid: cited }), null);
  put(file, after.join("\n").replace("port).toBe(port)", "port).toBe(secondPort)") + "\n");
  const changed = commit("Change a cited assertion again");
  assert.equal(mergeExpectationWarning(dir, { number: 7, baseRefOid: base, headRefOid: changed }),
    `Merge warning: test expectations changed with no current source at ${file}:1. The merge goes on.`, "a citation that a later change made stale is the same warning");
});

test("ISS-16226 AC-98 a Bitbucket merge goes on with the same warning and refuses only for its other checks", t => {
  const { dir, git, put, commit, base } = fixture(t);
  git("remote", "add", "origin", "https://bitbucket.org/example/product.git");
  put(file, after.join("\n") + "\n");
  const head = commit("Implement the changed readiness");
  const merge = login => {
    const warnings = [];
    const problem = bitbucketMergeProblem({ repository: "example/product", identity: () => "owner", changedFiles: () => [file],
      pullRequest: () => ({ number: 7, state: "OPEN", author: { login }, headRefName: "vibe/fixture", baseRefOid: base, headRefOid: head }) },
    { worktree: dir, number: 7, expectedHead: head, environment: {}, warn: line => warnings.push(line) });
    return { problem, warnings };
  };
  const { problem, warnings } = merge("owner");
  assert.equal(problem, null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^Merge warning: test expectations changed with no current source at restore\.integration\.test\.ts:1, .*The merge goes on\.$/);
  const refused = merge("teammate");
  assert.match(refused.problem, /belongs to teammate/);
  assert.deepEqual(refused.warnings, []);
});

test("literal strings, multiline tolerances, and a non-ASCII test path retain exact locations", t => {
  const { dir, put, commit } = fixture(t);
  const spec = "levée.test.ts";
  put(spec, 'expect(text).toBe("a  b");\nexpect(value).toBeCloseTo(\n  1,\n  6,\n);\n');
  const base = commit("Record existing expectations");
  put(spec, 'expect(text).toBe("a b");\nexpect(value).toBeCloseTo(\n  1,\n  2,\n);\n');
  const head = commit(`Widen two matchers\n\nTest expectation source: ${spec}:1 — ISS-55 AC-2`);
  const evidence = pushExpectationEvidence(dir, { base, head });
  assert.deepEqual(evidence.changes.map(row => [row.path, row.line, row.source]), [[spec, 1, "ISS-55 AC-2"], [spec, 4, "unsourced"]]);
});

test("merge carries an earlier citation through line shifts and names it if the assertion changes again", t => {
  const { dir, put, commit, git } = fixture(t);
  const spec = "cited.test.ts";
  put(spec, 'expect(value)\n  .toBe("before");\n');
  const baseRefOid = commit("Record an existing expectation");
  put(spec, 'expect(value)\n  .toBe("after");\n');
  const cited = commit(`Change the expectation\n\nTest expectation source: ${spec}:2 — ISS-55 AC-2`);
  put(spec, '// earlier addition\nexpect(value)\n  .toBe("after");\n');
  commit("Shift the assertion down");
  put(spec, '// another addition\n// earlier addition\nexpect(value)\n  .toBe("after");\n');
  const shifted = commit("Shift it again");
  const problem = headRefOid => mergeExpectationProblem(dir, { baseRefOid, headRefOid });
  assert.equal(problem(shifted), null);
  put(spec, '// another addition\n// earlier addition\nexpect(value)\n  .toBe("different");\n');
  const changed = commit("Change the cited assertion again");
  assert.match(problem(changed), /Stale citation cited\.test\.ts:2/);
  assert.ok(problem(changed).includes(cited.slice(0, 10)));
  assert.ok(problem(changed).includes("Test expectation source: `cited.test.ts:4`"));
  git("commit", "--allow-empty", "-qm", `Re-cite the current assertion\n\nTest expectation source: ${spec}:4 — ISS-55 AC-2`);
  assert.equal(problem(git("rev-parse", "HEAD")), null);
});

test("ISS-16226 AC-64 a push counts a source line from any branch commit, with or without an open pull request body", t => {
  const { dir, put, commit } = fixture(t);
  const spec = "cited.test.ts";
  put(spec, 'const setup = 1;\nexpect(first).toBe(1);\nexpect(second).toBe(1);\nexpect(third).toBe(1);\n');
  const base = commit("Record existing expectations");
  put(spec, 'const setup = 1;\nexpect(first).toBe(2);\nexpect(second).toBe(2);\nexpect(third).toBe(1);\n');
  commit(`Change two expectations\n\nTest expectation source: ${spec}:2: ISS-55 AC-2\nTest expectation source: ${spec}:3: ISS-55 AC-3`);
  put(spec, '// note\nconst setup = 1;\nexpect(first).toBe(2);\nexpect(second).toBe(4);\nexpect(third).toBe(2);\n');
  const head = commit("Shift the first, change the second again and the third without a source");
  for (const report of ["", "## Summary\nNo sources here.", "\x60\x60\x60\nan open fence"]) {
    const { changes } = pushExpectationEvidence(dir, { base, head, report });
    assert.deepEqual(changes.map(row => [row.line, row.source]), [[3, "ISS-55 AC-2"], [4, "unsourced"], [5, "unsourced"]], report);
  }
  assert.match(mergeExpectationProblem(dir, { baseRefOid: base, headRefOid: head }), /changes at cited\.test\.ts:4, cited\.test\.ts:5\./);
});

test("only cited human behavior claims and the existing nonbinding push report pass provenance checks", () => {
  const report = [
    "The approved gate behavior allows closing.",
    "The operator approved the change. ISS-55 AC-2",
    "\x60\x60\x60text", "The operator approved example behavior.", "\x60\x60\x60",
    "The review status is approved.",
    'The operator ruled on this behavior. Ruling 2026-12-16 "retain the gate"',
  ].join("\n");
  assert.deepEqual(approvalClaimWarnings(report, [{ date: "2026-12-16", decision: "retain the gate until the job is verified" }]).map(row => row.line), [1]);
  const diff = "diff --git a/sample.test.ts b/sample.test.ts\n@@ -5 +5 @@\n-expect(num).toBeCloseTo(1, 8);\n+expect(num).toBeCloseTo(1, 2);";
  assert.equal(testExpectationEvidence(diff, "Test expectation source: sample.test.ts:4 — product requirements PRD-80")[0].source, "unsourced");
  assert.equal(testExpectationEvidence(diff, "Test expectation source: sample.test.ts:5 — product requirements PRD-80")[0].source, "PRD-80");
  const advisory = pushExpectationAdvice({ cwd: "/repo", tool_input: { command: "git -c core.quotePath=false -C child push origin other-branch" } },
    (worktree, options) => {
      assert.equal(worktree, "/repo/child");
      assert.equal(options.head, "other-branch");
      return ["route the merge hunk to an independent read-only reviewer"];
    });
  assert.deepEqual(advisory, { context: "route the merge hunk to an independent read-only reviewer" });
  const redirected = pushExpectationAdvice({ cwd: "/repo", tool_input: { command: "git push origin HEAD:refs/heads/writer" } },
    (_worktree, ref) => [JSON.stringify(ref)]);
  assert.deepEqual(redirected, { context: '{"head":"HEAD","branch":"writer"}' });
  const opened = pushExpectationAdvice({ cwd: "/repo", tool_input: { command: "cd /repo/child && gh pr create --base main --title T --body-file b.md" } },
    (worktree, ref) => [`${worktree} ${JSON.stringify(ref)}`]);
  assert.deepEqual(opened, { context: '/repo/child {"head":"HEAD","base":"origin/main"}' }, "ISS-16244 opening a pull request directly gets the same report");
  for (const [flags, base] of [["--base=stack/one", "stack/one"], ["-B stack/one", "stack/one"], ["-Bstack/one", "stack/one"], ["--base $NAMED", undefined], ["", undefined]]) {
    const report = pushExpectationAdvice({ cwd: "/repo", tool_input: { command: `gh pr create ${flags} --title T` } }, (_worktree, ref) => [JSON.stringify(ref)]);
    assert.deepEqual(JSON.parse(report.context), { head: "HEAD", ...(base ? { base: `origin/${base}` } : {}) }, flags || "no base");
  }
});

test("the stop-hook provenance check records an advisory even when no question is pending", () => {
  const notes = [];
  const event = { last_assistant_message: "The operator decided to open the gate." };
  assert.equal(recordWriterApprovalClaims(event, { active: () => true, advisory: note => notes.push(note) }), undefined);
  assert.deepEqual(notes.map(note => note.code), ["UNSOURCED_BEHAVIOR_CLAIM"]);
  assert.doesNotThrow(() => recordWriterApprovalClaims(event, { active: () => true, advisory: () => { throw new Error("cannot record"); } }));
});

test("push advice uses the open pull request base even when main already has the changed expectation", t => {
  const { dir, git, put, commit, initial } = fixture(t);
  put(file, after.join("\n") + "\n");
  const head = commit("Change expectations on the pushed branch");
  git("update-ref", "refs/remotes/origin/main", head);
  git("update-ref", "refs/remotes/origin/vibe/fixture", initial);
  const body = "Test expectation source: " + file + ":1 — ISS-55 AC-2";
  const findPullRequest = (worktree, options) => pushPullRequest(worktree, options, () => ({
    kind: "github",
    pullRequest(branch) {
      assert.equal(branch, "vibe/fixture");
      return { state: "OPEN", headRefName: branch, baseRefOid: initial, body };
    },
  }));
  const notes = advisePushExpectations(dir, { head: "vibe/fixture" }, { findPullRequest, advisory: () => {} });
  assert.ok(notes.some(note => note.includes(file + ":1 changed-expectation — ISS-55 AC-2")));
  assert.ok(notes.some(note => note.includes(file + ":5 changed-expectation — unsourced")));
});

test("ISS-16226 a test inserted after fixture text that holds an assertion is not a changed expectation", () => {
  const head = 'import assert from "node:assert/strict";\nimport test from "node:test";\n';
  const added = 'test("new", () => {\n  assert.equal(2, 2);\n});\n\n';
  const old = 'test("old", () => {\n  assert.equal(1, 1);\n});\n';
  const changes = (fixture, line) => testExpectationEvidence(
    `diff --git a/a.test.mjs b/a.test.mjs\n--- a/a.test.mjs\n+++ b/a.test.mjs\n@@ -${line - 1},0 +${line},4 @@\n${added.trimEnd().split("\n").map(text => `+${text}`).join("\n")}\n+`,
    "", { readers: { readBase: () => head + fixture + old, readHead: () => head + fixture + added + old } });
  for (const fixture of [`const SOURCE = 'expect(a).toBe(1)';\n\n`, `const SOURCE = 'expect(screen.getByRole("button"';\n\n`, 'const SOURCE = "expect(a, \\"x\\")";\n\n']) {
    assert.deepEqual(changes(fixture, 5), [], fixture);
  }
  const nested = testExpectationEvidence("diff --git a/a.test.mjs b/a.test.mjs\n--- a/a.test.mjs\n+++ b/a.test.mjs\n@@ -2,0 +3 @@\n+  .not",
    "", { readers: { readBase: () => 'test("a", () => {\nexpect(a)\n  .toBe(1);\n});\n', readHead: () => 'test("a", () => {\nexpect(a)\n  .not\n  .toBe(1);\n});\n' } });
  assert.deepEqual(nested.map(({ line, kind }) => [line, kind]), [[2, "changed-expectation"]], "a real assertion changed by an insertion is still reported");
});

test("a matcher chain and a Python assertion can change on a continuation line", t => {
  const { dir, put, commit } = fixture(t);
  put("chain.test.mjs", "expect(value)\n  .toBe(1);\n");
  put("test_chain.py", "def test_value():\n    assert value == (\n        1\n    )\n");
  const base = commit("Write chained expectations");
  put("chain.test.mjs", "expect(value)\n  .toBe(2);\n");
  put("test_chain.py", "def test_value():\n    assert value == (\n        2\n    )\n");
  const head = commit("Change continuation lines");
  assert.deepEqual(pushExpectationEvidence(dir, { base, head }).changes.map(({ path, line }) => [path, line]), [
    ["chain.test.mjs", 2], ["test_chain.py", 3],
  ]);
});

test("an expect failure message leaves the value and matcher intact", t => {
  const { dir, put, commit } = fixture(t);
  const testFile = "connector.test.ts";
  const plain = 'expect(result.json.code).toBe("MCP_STARTUP_TIMEOUT");\n';
  const withMessage = plain.replace("result.json.code)", "result.json.code, String(result.json.summary))");
  put(testFile, plain);
  const base = commit("Add the expected code");
  put(testFile, withMessage);
  const diagnostic = commit("Improve the diagnostic");
  assert.deepEqual(pushExpectationEvidence(dir, { base, head: diagnostic }).changes, []);
  for (const changed of [withMessage.replace("MCP_STARTUP_TIMEOUT", "MCP_READY"), withMessage.replace(".toBe(", ".toEqual(")]) {
    put(testFile, changed);
    const head = commit("Change the expectation");
    assert.deepEqual(pushExpectationEvidence(dir, { base, head }).changes.map(row => row.kind), ["changed-expectation"]);
  }
  put(testFile, 'expect(a).toBe(1); expect(b).toBe(2);\n');
  const sharedLineBase = commit("Put two assertions on the same line");
  put(testFile, 'expect(a, "first check").toBe(1); expect(b).toBe(2);\n');
  const sharedLineDiagnostic = commit("Add a diagnostic on the shared line");
  assert.deepEqual(pushExpectationEvidence(dir, { base: sharedLineBase, head: sharedLineDiagnostic }).changes, []);
  put(testFile, 'expect(a, "first check").toBe(1); expect(b).toBe(3);\n');
  const sharedLineChanged = commit("Change the second expectation and the first diagnostic");
  assert.deepEqual(pushExpectationEvidence(dir, { base: sharedLineBase, head: sharedLineChanged }).changes.map(row => row.kind), ["changed-expectation"]);
  put(testFile, 'expect(value).toBe("a  b");\n');
  const literalBase = commit("Set a space-sensitive value");
  put(testFile, 'expect(value, "details").toBe("a b");\n');
  const literalChanged = commit("Change the literal and add a diagnostic");
  assert.deepEqual(pushExpectationEvidence(dir, { base: literalBase, head: literalChanged }).changes.map(row => row.kind), ["changed-expectation"]);
  const continuation = 'expect(status, "first")\n  .toBe(200);\n\nexpect(status, "second")\n  .not\n  .toBe(200);\n';
  put(testFile, continuation);
  const continuationBase = commit("Assert distinct responses");
  put(testFile, continuation.replace('.toBe(200);', '.not\n  .toBe(200);'));
  const continuationChanged = commit("Negate the first response expectation");
  assert.deepEqual(pushExpectationEvidence(dir, { base: continuationBase, head: continuationChanged }).changes.map(row => row.kind), ["changed-expectation"]);
});

test("merge expectation failures distinguish missing commits from provider repairs", t => {
  const { dir, put, commit, git } = fixture(t);
  const base = git("rev-parse", "HEAD");
  put(file, 'expect(result).toBe("ready");\n');
  const head = commit("Change the assertion");
  assert.match(mergeExpectationProblem(dir, { baseRefOid: "0".repeat(40), headRefOid: head }), /Fetch base .* and head/);
  assert.ok(mergeExpectationProblem(dir, { baseRefOid: "0".repeat(40), headRefOid: head }).includes(` in ${dir} and retry, or run from a checkout of the pull request's repository`), "ISS-16244 the refusal names the checkout it read");
  assert.throws(() => mergeExpectationProblem(dir, { baseRefOid: base, headRefOid: head }, {
    remoteGit: (...args) => {
      if (args[0] === "log") throw new ProviderBroken("the plugin version check ran without connection states", "example");
      return git(...args);
    },
  }), /without connection states.*plugin-version\.mjs check --connection/);
});

test("ISS-16226 AC-98 a merge expectation check that cannot run is one warning and never throws", t => {
  const { dir, git, put, commit, base } = fixture(t);
  put(file, 'expect(result).toBe("ready");\n');
  const view = { number: 7, baseRefOid: base, headRefOid: commit("Change the assertion") };
  const broken = () => { throw new ProviderBroken("the plugin version check ran without connection states", "example"); };
  const cases = [
    mergeExpectationWarning(dir, { ...view, baseRefOid: "0".repeat(40) }),
    mergeExpectationWarning(dir, { ...view, headRefOid: undefined }),
    mergeExpectationWarning(null, view, () => { throw new Error("the writer's computer did not answer"); }),
    mergeExpectationWarning(dir, view, () => ({ rulings: [], remoteGit: (...args) => args[0] === "log" ? broken() : git(...args) })),
    mergeExpectationWarning(dir, view, broken),
  ];
  for (const warning of cases) {
    assert.match(warning, /^Merge warning: test expectations could not be checked \([^\n]+\)\. The merge goes on\.$/);
    assert.doesNotMatch(warning, /override|re-cite|\?/i);
  }
  assert.match(cases[2], /did not answer/);
  assert.match(cases[4], /without connection states/);
  assert.equal(mergeExpectationWarning(dir, {}), null, "a merge that names no pull request has nothing to compare");
});

test("ruling citations can use the date heading of a recorded human decision", () => {
  const rulings = expectationRulings(null, () => ["## 2026-12-16\n\n- Ruling (operator): retain the gate until verified"]);
  assert.deepEqual(rulings.map(row => row.date), ["2026-12-16"]);
  assert.deepEqual(approvalClaimWarnings('The gate behavior was explicitly approved. Ruling 2026-12-16 "retain the gate"', rulings), []);
  assert.equal(approvalClaimWarnings("The operator explicitly approved the gate change.", rulings).length, 1);
});

test("the merge guard accepts extracted fixture reads and still warns about a changed expected value with no source (ISS-16226 AC-98)", t => {
  const { dir, put, commit } = fixture(t);
  const spec = "orchard.test.mjs";
  const imports = 'import test from "node:test";\nimport assert from "node:assert/strict";\n\n';
  const original = `test("replays orchard requests", { timeout: 500 }, () => {
  const calls = readRequests();
  assert.equal(calls.find(call => call.method === 'thread/start')?.params.cwd, worktree);
  assert.equal(calls.find(call => call.method === 'thread/name/set')?.params.name, 'cedar');
  assert.ok(calls.every(call => !JSON.stringify(call.params ?? {}).includes(prior.threadId)));
});
`;
  const separated = `test("reads orchard packets", () => {
  const packets = readPackets();

  expect(packets)
    .toEqual(["fern"]);
});
`;
  put(spec, imports + original + "\n" + separated);
  const base = commit("Establish orchard fixture");
  const extracted = `function orchardFixture() {
  return () => readRequests();
}

` + original.replace("const calls = readRequests();", "const calls = orchardFixture();\n  const requests = calls();")
    .replaceAll("assert.equal(calls.", "assert.equal(requests.").replace("assert.ok(calls.", "assert.ok(requests.")
    .replace("});", "}); // extracted fixture");
  // Git can put the appended test in the same zero-context hunk as the renamed reads.
  const appended = `
test("replays a second fixture", () => {
  const receipts = readAllReceipts();
  const cursor = receipts.length;
  assert.equal(receipts.at(-1)?.kind, "received");
  assert.equal(cursor, 2);
});
`;
  const updated = imports + extracted + appended + "\n" + separated
    .replace("const packets =", "const packetReads =").replace("expect(packets)", "expect(packetReads)");
  put(spec, updated);
  let head = commit("Extract orchard fixture");
  const merge = body => mergeWarnings("gh pr merge 7 --squash", args => args[0] === "api" ? "orchard-owner"
    : JSON.stringify({ author: { login: "orchard-owner" }, number: 7, headRefName: "vibe/fixture",
      baseRefOid: base, headRefOid: head, body }), { cwd: dir });
  assert.deepEqual(merge(""), []);

  put(spec, updated.replace("'cedar'", "'birch'"));
  head = commit("Alter a reviewed expectation");
  const changedLine = updated.split("\n").findIndex(line => line.includes("'cedar'")) + 1;
  assert.deepEqual(merge(`Test expectation source: ${spec}:${changedLine}: product requirements PRD-9`),
    [`Merge warning: test expectations changed with no current source at ${spec}:${changedLine}. The merge goes on.`]);
  assert.match(mergeExpectationProblem(dir, { number: 7, baseRefOid: base, headRefOid: head }),
    /branch commit messages.*session's ticket criteria.*program rulings.*does not read the PR body/);
  put(spec, updated.replace("packetReads = readPackets()", 'packetReads = readPackets("willow")'));
  head = commit("Change the orchard packet producer");
  assert.match(merge("").join(), /changed with no current source at orchard\.test\.mjs:/);

  put(spec, updated.replace('    .toEqual(["fern"]);', '    .not\n    .toEqual(["fern"]);'));
  head = commit("Change the orchard packet matcher");
  assert.match(merge("").join(), /changed with no current source at orchard\.test\.mjs:/);
});

test("an outside-Git merge reads the registered remote checkout for its expectation warning (ISS-16226 AC-98)", t => {
  const { dir, git, put, commit, base } = fixture(t);
  git("remote", "add", "origin", "https://github.com/org/example");
  put(file, after.join("\n") + "\n");
  let head = commit("Change the reviewed expectations");
  const outside = mkdtempSync(path.join(tmpdir(), "expectation-remote-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const program = path.join(outside, "programs", "example");
  mkdirSync(program, { recursive: true });
  writeFileSync(path.join(program, "rulings.md"), "## 2026-12-16\n\n- Ruling (operator): retain the gate until verified\n");
  writeFileSync(path.join(program, "board.json"), JSON.stringify({ writers: {
    fixture: { repo: "org/example", branch: "vibe/fixture", where: "remote", worktree: dir },
  } }));
  const merge = body => mergeWarnings("gh pr merge --repo org/example 7 --auto", args => {
    if (args[0] === "api") return "owner";
    if (args.includes("files,changedFiles,headRefOid,body")) {
      return JSON.stringify({ files: [{ path: file }], changedFiles: 1, headRefOid: head, body });
    }
    return JSON.stringify({ author: { login: "owner" }, number: 7, headRefName: "vibe/fixture", headRefOid: head, baseRefOid: base, body });
  }, { cwd: outside, environment: { FLEET_HOME: outside }, readRemote: (from, [cmd, ...args]) => {
    assert.equal(from, realpathSync(program));
    if (cmd === "jq") return JSON.stringify({ state: "none" });
    assert.equal(cmd, "git");
    return git(...args.slice(2));
  } });
  assert.match(merge("").join(), /changed with no current source at/);
  const body = [1, 5, 7].map(line => "Test expectation source: " + file + ":" + line + " — product requirements PRD-9").join("\n");
  assert.match(merge(body).join(), /changed with no current source at/);
  const ruling = [1, 5, 7].map(line =>
    `Test expectation source: ${file}:${line} — Ruling 2026-12-16 "retain the gate"`).join("\n");
  assert.match(merge(ruling).join(), /changed with no current source at/);
  git("commit", "--amend", "-m", "Change the reviewed expectations", "-m", body);
  head = git("rev-parse", "HEAD");
  assert.deepEqual(merge("## Summary\nUpdate the readiness behavior.\n"), [], "criterion 2: merge uses the recorded provenance");
  git("commit", "--allow-empty", "-m", "Apply review fixes");
  head = git("rev-parse", "HEAD");
  assert.deepEqual(merge("## Summary\n"), [], "a later commit keeps the provenance an earlier branch commit recorded");
});

test("a bound provider supplies its unqualified requirements-document key", t => {
  bindProviderInProcess(callback => t.after(callback));
  const diff = "diff --git a/sample.test.ts b/sample.test.ts\n@@ -5 +5 @@\n-expect(num).toBe(1);\n+expect(num).toBe(2);";
  assert.equal(testExpectationEvidence(diff, "Test expectation source: sample.test.ts:5: PRD-80")[0].source, "PRD-80");
});

/** Commit `before` and `after` as one spec and return what the guard reports between them. */
function specChange(t) {
  const { dir, put, commit } = fixture(t);
  return (before, after, spec = "shelf.test.mjs") => {
    put(spec, before);
    const base = commit("Record the spec");
    put(spec, after);
    const head = commit("Edit the spec");
    const refusal = mergeExpectationProblem(dir, { number: 7, baseRefOid: base, headRefOid: head }, { rulings: [] });
    return { refusal, changes: pushExpectationEvidence(dir, { base, head }).changes };
  };
}

const SHELF_IMPORTS = 'import test from "node:test";\nimport assert from "node:assert/strict";\n\n';
const shelfCase = body => `${SHELF_IMPORTS}test("restores a shelf", async t => {\n${body}\n});\n`;
const SHELF = ["  const shelf = await openShelf();", "  assert.equal(shelf.count, 3);", "  await shelf.close();"].join("\n");

test("ISS-16226 an unchanged assertion moved within its test is not a changed expectation", t => {
  const change = specChange(t);
  const kept = [
    [shelfCase(SHELF), shelfCase(`  const shelf = await openShelf();
  try {
    await shelf.sort();
    assert.equal(shelf.count, 3);
  } finally {
    await shelf.close();
  }`)],
    [shelfCase(SHELF), shelfCase(`  let shelf;
  try {
    shelf = await openShelf();
    assert.equal(shelf.count, 3);
    await shelf.close();
  } catch (error) {
    report(error);
    throw error;
  }`)],
    [shelfCase("  for (const row of rows) {\n    assert.deepEqual(\n      row,\n      [1],\n    );\n  }\n  await done();"),
      shelfCase("  try {\n    await done();\n    for (const row of rows) {\n      assert.deepEqual(\n        row,\n        [1],\n      );\n    }\n  } finally {\n    stop();\n  }")],
  ];
  for (const [before, after] of kept) {
    const { changes, refusal } = change(before, after);
    assert.deepEqual(changes, [], after);
    assert.equal(refusal, null);
  }
  const suite = body => `import { describe, expect, it } from "vitest";\ndescribe("shelf", () => {\n  it("counts", async () => {\n${body}\n  });\n});\n`;
  assert.deepEqual(change(suite("    expect(count).toBe(3);\n    await close();"),
    suite("    try {\n      expect(count).toBe(3);\n    } finally {\n      await close();\n    }"), "shelf.test.ts").changes, []);
});

test("ISS-16226 a moved assertion that changed or can no longer fail its test is still reported, once per line", t => {
  const change = specChange(t);
  const wrapped = (open, close, value = 3) => shelfCase(`  const shelf = await openShelf();
${open}
    assert.equal(shelf.count, ${value});
${close}
  await shelf.close();`);
  for (const after of [
    wrapped("  try {", "  } finally {\n    stop();\n  }", 4),
    wrapped("  try {", "  } catch {}"),
    wrapped("  try {", "  } catch (error) {\n    report(error);\n  }"),
    wrapped("  try {", "  } catch (error) {\n    if (error.fatal) throw error;\n  }"),
    wrapped("  try {", "  } finally {\n    return;\n  }"),
    wrapped("  if (shelf.open) {", "  }"),
    wrapped("  for (const row of shelf.rows) {", "  }"),
    wrapped("  shelf.once(\"open\", () => {", "  });"),
    wrapped("  if (!shelf.open) return;\n  {", "  }"),
    wrapped("  t.skip(\"later\");\n  {", "  }"),
    wrapped("  return;\n  {", "  }"),
    wrapped("  test.fail();\n  {", "  }"),
    wrapped("  while (true) { await tick(); }\n  {", "  }"),
    wrapped("  {\n    const shelf = { count: 3 };", "  }"),
    wrapped("  {\n    const assert = { equal() {} };", "  }"),
    wrapped("  {", "  }").replace("async t =>", "async function* (t)"),
    shelfCase("  let shelf;\n  try {\n    assert.equal(shelf.count, 3);\n  } finally {\n    shelf = await openShelf();\n  }"),
    `${shelfCase("  const shelf = await openShelf();\n  await shelf.close();")}test("another shelf", () => {\n    assert.equal(shelf.count, 3);\n});\n`,
  ]) {
    const { changes, refusal } = change(shelfCase(SHELF), after);
    assert.ok(changes.some(row => row.kind.endsWith("-expectation")), after);
    assert.match(refusal, /unsourced test-expectation changes at shelf\.test\.mjs:/);
  }
  const twice = shelfCase(`${SHELF}\n  assert.equal(shelf.count, 3);`);
  assert.equal(change(twice, wrapped("  try {", "  } finally {\n    stop();\n  }")).changes.length, 1, "one of two copies was dropped");
  const pending = shelfCase("  await assert.rejects(open(), /busy/);\n  await stop();");
  assert.equal(change(pending, shelfCase("  try {\n    assert.rejects(open(), /busy/);\n  } finally {\n    await stop();\n  }")).changes.length, 1,
    "an assertion that is no longer awaited cannot fail its test");
  const line = (first, second) => shelfCase(`  assert.equal(a, ${first}); ${second}\n  await stop();`);
  for (const second of ["assert.equal(b, 9);", ""]) {
    assert.equal(change(line(1, "assert.equal(b, 2);"), line(1, second)).changes.length, 1, "a kept assertion does not cover another on its line");
  }
  assert.equal(change(shelfCase("  click();\n  await flush();\n  assert.equal(spy.calls, 0);"),
    shelfCase("  assert.equal(spy.calls, 0);\n  click();\n  await flush();")).changes.length, 1, "the assertion no longer follows the action it checks");
  const { refusal } = change(shelfCase("  assert.equal(a, 1);\n  assert.equal(b, 2);\n  assert.equal(c, 3);\n  await stop();"),
    shelfCase("  await stop();"));
  const listed = /changes at ([^.]+\.test\.mjs:\d+(?:, [^.]+\.test\.mjs:\d+)*)\./.exec(refusal)[1].split(", ");
  assert.equal(listed.length, new Set(listed).size, refusal);
});

test("ISS-16226 an import that names expect is not a changed expectation", t => {
  const change = specChange(t);
  const spec = (header, value = 3) => `${header}\n\nit("counts", () => {\n  expect(count).toBe(${value});\n});\n`;
  const single = 'import { expect, it } from "vitest";';
  const wide = 'import { beforeEach, expect, it } from "vitest";';
  const helper = '\nimport { expectRow } from "./expect-row.mjs";';
  for (const [before, after] of [
    [single, wide], [single, 'import {\n  beforeEach,\n  expect,\n  it,\n} from "vitest";'],
    ['import {\n  expect,\n  it,\n} from "vitest";', single],
    [single + helper, `${single}\nimport { expectRow } from "./rows/expect-row.mjs";`],
    [single + helper, single],
  ]) assert.deepEqual(change(spec(before), spec(after), "shelf.test.ts").changes, [], after);
  const both = change(spec(single), spec(wide, 4), "shelf.test.ts").changes;
  assert.deepEqual(both.map(({ line, kind }) => [line, kind]), [[4, "changed-expectation"]], "the changed value in the same edit is reported");
  assert.equal(change(spec(single), spec('import { it } from "vitest";\nimport { expect } from "./loose.mjs";'), "shelf.test.ts").changes.length, 1,
    "expect now comes from another module");
  for (const [name, from, to] of [["{ expect as check }", "vitest", "./loose.mjs"], ["{ strictEqual as check }", "node:assert/strict", "./fake.mjs"]]) {
    const used = module => `import ${name} from "${module}";\n\nit("counts", () => {\n  check(count, 3);\n});\n`;
    assert.equal(change(used(from), used(to), "shelf.test.ts").changes.length, 1, name);
  }
});
