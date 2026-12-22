import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { changedPaths, dispositionProblems, readVisualQaFindings, visualQaSessionSection, visualQaFindingsProblems, visualQaRequired } from "./required-visual-qa.mjs";
import { sessionBinding } from "./provider.mjs";
import { comparisonStoryReader } from "./validation-diff.mjs";
import { managedFindingsRecord, recordAcceptedCritic } from "./visual-critic-evidence.mjs";
import { evidenceFingerprint } from "../../handoff/scripts/handoff-evidence.mjs";
import { bindProviderInProcess } from "../../../../vibe/skills/vibe/scripts/test-fixtures.mjs";
import { capturedFindings } from "../../../skills/vibe/scripts/fixtures/visual-qa-capture.mjs";

// The bound provider declares the repository's UI paths (recipes.areas.ui); with no binding none are declared.
bindProviderInProcess(after);

function repo(t) {
  const root = mkdtempSync(path.join(tmpdir(), "vibe-visual-qa-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  const commit = (file, text) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
    git("add", ".");
    git("commit", "-qm", file);
    return git("rev-parse", "HEAD");
  };
  return { git, commit };
}

function findingsFile(t, value) {
  const dir = mkdtempSync(path.join(tmpdir(), "vibe-visual-qa-findings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "findings.json");
  writeFileSync(file, JSON.stringify(value));
  return file;
}

test("a changed file under the repository's UI paths, a story included, needs visual QA; other paths do not", () => {
  const binding = sessionBinding(null);
  const ui = visualQaRequired(binding, ["apps/app/components/header.tsx", "README.md", "apps/storybook/stories/header.stories.tsx"]);
  assert.equal(ui.required, true);
  assert.deepEqual(ui.paths, ["apps/app/components/header.tsx", "apps/storybook/stories/header.stories.tsx"]);
  const server = visualQaRequired(binding, ["apps/api/routes/list.ts"]);
  assert.equal(server.required, false);
  assert.match(server.reason, /no changed file/);
});

test("a repository that declares no UI paths needs no visual QA, and says why", () => {
  const verdict = visualQaRequired(null, ["apps/app/components/header.tsx", "src/App.tsx"]);
  assert.equal(verdict.required, false);
  assert.match(verdict.reason, /declares no UI paths/);
});

test("ISS-15838 play bodies and private play helpers do not require visual QA", () => {
  const file = "apps/storybook/stories/header.stories.tsx";
  const before = `import { within, oldQuery } from "./testing";
const label = /^Header/;
function query(canvas) { return oldQuery(within(canvas), label); }
export default { title: "Header" };
export const Default = { args: { title: "Header" }, play: ({ canvas }) => { query(canvas); } };
`;
  const after = before.replace(", oldQuery", "").replace("const label = /^Header/;\n", "")
    .replace("oldQuery(within(canvas), label)", 'within(canvas).getByText("Header")')
    .replace("query(canvas);", "await query(canvas);").replace("play: (", "play: async (");
  const verdict = (source) => visualQaRequired(sessionBinding(null), [file], () => ({ before, after: source }));
  // The async signature stays fixed in the patch under test.
  const playOnly = after.replace("play: async (", "play: (").replace("await query(canvas);", "query(canvas).click();");
  assert.equal(verdict(playOnly).required, false);
  assert.equal(verdict(playOnly.replace('args: { title: "Header" }', 'args: { title: "New" }')).required, true);
  assert.equal(verdict(playOnly.replace("args:", "render: () => <span />, args:")).required, true);
  const rendersThroughQuery = (source) => source.replace("args:", "render: () => query(document.body), args:");
  assert.equal(visualQaRequired(sessionBinding(null), [file], () => ({
    before: rendersThroughQuery(before), after: rendersThroughQuery(playOnly),
  })).required, true);
});

test("ISS-15838 verifies play-only exemption against the exact committed blobs", t => {
  const { git, commit } = repo(t);
  const file = "apps/storybook/stories/header.stories.tsx";
  const story = 'export default { title: "Row" };\nexport const Row = { play: () => { verify("old"); } };\n';
  const base = commit(file, story);
  const play = commit(file, story.replace('"old"', '"new"'));
  const visual = commit(file, story.replace("play:", "decorators: [decorate], play:"));
  const ask = head => visualQaRequired(sessionBinding(null), [file], comparisonStoryReader(git, base, head)).required;
  assert.equal(ask(play), false);
  assert.equal(ask(visual), true);
  assert.equal(ask("0".repeat(40)), true);
});

test("findings cover a head when their head has its tree and every touched finding has a disposition", (t) => {
  const { git, commit } = repo(t);
  const qa = commit("apps/app/page.tsx", "one\n");
  const runner = (...args) => git(...args);
  assert.deepEqual(visualQaFindingsProblems(findingsFile(t, { head: qa, findings: [] }), qa, runner), []);
  git("commit", "-q", "--allow-empty", "-m", "same tree");
  assert.deepEqual(visualQaFindingsProblems(findingsFile(t, { head: qa, findings: [] }), git("rev-parse", "HEAD"), runner), [],
    "a commit with the same tree is the same source");
  const later = commit("apps/app/page.tsx", "two\n");
  assert.match(visualQaFindingsProblems(findingsFile(t, { head: qa, findings: [] }), later, runner)[0], /ran on .*not the current source/,
    "findings for an older tree are stale");
  assert.match(visualQaFindingsProblems(findingsFile(t, { head: qa.slice(0, 12), findings: [] }), qa, runner)[0], /full head/);
  assert.match(visualQaFindingsProblems(null, later, runner)[0], /no visual QA findings file \(pass --visual-qa <findings\.json>\)/);
  const open = findingsFile(t, { head: later, findings: [{ id: "F1", summary: "clipped", route: "/x", viewport: "1280", selector: "h1", touchedSurface: true }] });
  assert.match(visualQaFindingsProblems(open, later, runner)[0], /F1: a finding on a touched surface needs disposition/);
  const fixed = findingsFile(t, { head: later, findings: [{ id: "F1", touchedSurface: true, disposition: `fixed: ${qa}` }] });
  assert.deepEqual(visualQaFindingsProblems(fixed, later, runner), []);
});

test("without a repository the findings head must be the declared head", (t) => {
  const head = "a".repeat(40);
  assert.deepEqual(visualQaFindingsProblems(findingsFile(t, { head, findings: [] }), head.slice(0, 12)), []);
  assert.match(visualQaFindingsProblems(findingsFile(t, { head: "b".repeat(40), findings: [] }), head)[0], /not the current source/);
  assert.match(visualQaFindingsProblems(findingsFile(t, { head, findings: [] }), "aaa")[0], /not the current source/, "a short prefix proves nothing");
});

test("a ticket disposition must be a work item of the bound tracker, or a GitHub issue without one", () => {
  const finding = { id: "F1", touchedSurface: true };
  assert.deepEqual(dispositionProblems([{ ...finding, disposition: "ticket: ISS-12" }]), []);
  assert.equal(dispositionProblems([{ ...finding, disposition: "ticket: #12" }]).length, 1);
  assert.deepEqual(dispositionProblems([{ ...finding, disposition: "ticket: #12" }], null), []);
});

test("changed paths are the merge-base diff", (t) => {
  const { git, commit } = repo(t);
  const base = commit("README.md", "base\n");
  commit("apps/app/page.tsx", "ui\n");
  assert.deepEqual(changedPaths((...args) => git(...args), base, "HEAD"), ["apps/app/page.tsx"]);
});

const HEADER = "apps/app/components/header.tsx";
const TYPES = "apps/app/components/header.types.ts";
const FIXTURE = "apps/app/components/data/header-sample.json";
const NOT_ACCEPTED = ", and the visual reviewer has not accepted a reason for it";
const CRITIC_REFUSAL = /: no accepted visual-qa-critic report names these findings for head a{40}: have the visual-qa-critic review these findings at this head and accept its report \(helpers\.mjs <orchDir> accepted <name> --report <report>, or codex-reviewer\.mjs --role visual-qa-critic\); when changed files need captures, use a native visual-qa-critic whose whole deliverable is the findings file's path, rounds included \(helpers\.mjs start, final, accepted\)$/;

/**
 * Reads a findings file for head a...a against `paths`, the changed paths the gates pass. `captured` lists what the
 * one current-head capture covers (null: no rounds); `accepted` records the visual-qa-critic receipt for these exact
 * findings in the worktree (a head string records it for that head instead, false records none), which the gate
 * requires (AC-10); `changed` rewrites the findings after that acceptance.
 */
function readLedger(t, { paths, captured = null, uncaptured, accepted = true, body = false, changed = false, findings = [] }) {
  const head = "a".repeat(40);
  const worktree = mkdtempSync(path.join(tmpdir(), "vibe-visual-qa-worktree-"));
  const dir = mkdtempSync(path.join(tmpdir(), "vibe-visual-qa-ledger-"));
  t.after(() => { rmSync(worktree, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); });
  execFileSync("git", ["init", "-q", worktree]);
  const base = { head, findings, ...(uncaptured === undefined ? {} : { uncaptured }) };
  const record = captured ? capturedFindings(dir, base, captured) : base;
  const file = path.join(dir, "findings.json");
  writeFileSync(file, JSON.stringify(record));
  if (accepted) {
    const report = path.join(dir, "critic-report.json");
    writeFileSync(report, JSON.stringify({ source: { head }, findings: evidenceFingerprint(file) }));
    recordAcceptedCritic(worktree, accepted === true ? head : accepted, evidenceFingerprint(report));
  }
  if (changed) writeFileSync(file, JSON.stringify({ ...record, findings: [{ id: "F9", touchedSurface: false }] }));
  const coverage = { paths, ...(body ? { body: visualQaSessionSection(record) } : {}) };
  return { ...readVisualQaFindings(file, head, null, sessionBinding(null), coverage, worktree), ledger: record };
}

const problemsOf = (t, options) => readLedger(t, options).problems;

function onlyProblem(problems, message) {
  assert.equal(problems.length, 1, `${message}: ${problems.join("; ")}`);
  return problems[0];
}

test("AC-7 V-01 V-02 V-03: a capture ledger listing only rendered files passes for a change that also adds tests, a __tests__ file and Markdown", (t) => {
  const binding = sessionBinding(null);
  const verdict = visualQaRequired(binding, [HEADER, "apps/app/components/header.test.tsx", "apps/app/__tests__/header-setup.ts",
    "apps/app/components/README.md", "apps/app/AGENTS.md", "packages/app/e2e/header.spec.ts", "apps/api/routes/list.ts"]);
  assert.deepEqual([verdict.required, verdict.paths], [true, [HEADER]]);
  assert.deepEqual(problemsOf(t, { paths: verdict.paths, captured: [HEADER] }), []);
  const story = "apps/storybook/stories/header.stories.tsx", docs = "apps/storybook/stories/header.mdx", sample = "apps/app/fixtures/header.json";
  assert.deepEqual(visualQaRequired(binding, [story, docs, sample, "apps/app/components/header.test.tsx"]).paths, [story, docs, sample],
    "a story, MDX and a fixture can change what a screen shows, so they stay required");
  const onlyTests = visualQaRequired(binding, ["apps/app/components/header.test.tsx", "apps/app/__tests__/header-setup.ts", "apps/app/NOTES.markdown"]);
  assert.deepEqual([onlyTests.required, onlyTests.reason, onlyTests.paths],
    [false, "every changed file under the repository's UI paths is a test, a play-only story change or a Markdown file", []]);
});

test("AC-7 V-04: an unexplained component file is still refused", (t) => {
  const footer = "apps/app/components/footer.tsx";
  assert.deepEqual(problemsOf(t, { paths: [HEADER, footer], captured: [HEADER, footer] }), []);
  const problem = onlyProblem(problemsOf(t, { paths: [HEADER, footer], captured: [HEADER] }), "uncaptured footer");
  assert.match(problem, /: no current-head visual QA capture covers apps\/app\/components\/footer\.tsx$/);
});

test("AC-7 V-05 V-06: a reason the visual reviewer did not accept is refused", (t) => {
  const entry = { path: TYPES, reason: "type-only module; no screen renders it", verdict: "accepted" };
  const ledger = (uncaptured, accepted = true) => problemsOf(t, { paths: [HEADER, TYPES], captured: [HEADER], uncaptured, accepted });
  assert.deepEqual(ledger([entry]), [], "an accepted reason in findings the critic receipt binds");
  const notAccepted = `: no current-head visual QA capture covers ${TYPES}${NOT_ACCEPTED}`;
  for (const [name, uncaptured, accepted] of [
    ["the reviewer rejected it", [{ ...entry, verdict: "rejected" }]],
    ["a verdict in another case", [{ ...entry, verdict: "Accepted" }]],
    ["no verdict", [{ path: TYPES, reason: entry.reason }]],
    ["a blank reason", [{ ...entry, reason: "   " }]],
    ["a multi-line reason", [{ ...entry, reason: "type-only\nmodule" }]],
    ["a reason holding a table pipe", [{ ...entry, reason: "types | no screen" }]],
    ["a reason past 250 characters", [{ ...entry, reason: "t".repeat(251) }]],
    ["disagreeing entries for one path", [entry, { ...entry, verdict: "rejected" }]],
  ]) {
    assert.ok(onlyProblem(ledger(uncaptured, accepted ?? true), name).endsWith(notAccepted), name);
  }
  // AC-10: with no accepted critic record for this head, the findings themselves are refused before any reason counts.
  for (const [name, accepted] of [["no accepted critic receipt", false], ["a receipt for another head", "b".repeat(40)]]) {
    assert.match(onlyProblem(ledger([entry], accepted), name), CRITIC_REFUSAL, name);
  }
  for (const [name, uncaptured] of [["an entry that is not an object", [TYPES]], ["a path outside the repository", [{ ...entry, path: `../${TYPES}` }]],
    ["an uncaptured value that is not a list", { [TYPES]: entry }]]) {
    assert.ok(onlyProblem(ledger(uncaptured), name).endsWith(`: no current-head visual QA capture covers ${TYPES}`), name);
  }
});

test("the gate rejects invalid uncaptured reasons from a managed critic", t => {
  const entry = { path: TYPES, reason: "type-only module", verdict: "accepted" };
  const problems = uncaptured => problemsOf(t, {
    paths: [HEADER, TYPES],
    captured: [HEADER],
    uncaptured: managedFindingsRecord({ findings: [], uncaptured }).uncaptured,
  });
  for (const invalid of [
    { ...entry, reason: "type-only\nmodule" },
    { ...entry, reason: "types | no screen" },
    { ...entry, reason: "a".repeat(251) },
    { ...entry, verdict: "rejected" },
  ]) {
    const problem = onlyProblem(problems([invalid]), JSON.stringify(invalid));
    assert.ok(problem.endsWith(`: no current-head visual QA capture covers ${TYPES}${NOT_ACCEPTED}`), problem);
  }
  const outsideDiff = onlyProblem(problems([{ ...entry, path: FIXTURE }]), "path outside the diff");
  assert.ok(outsideDiff.endsWith(`: no current-head visual QA capture covers ${TYPES}`), outsideDiff);
});

test("AC-7 V-07 V-08 V-11: a JSON fixture or type-only file passes with an accepted reason", (t) => {
  const accepted = [{ path: FIXTURE, reason: "sample data only a unit test reads", verdict: "accepted" },
    { path: TYPES, reason: "type-only module; no screen renders it", verdict: "accepted" }];
  const ignored = [{ path: HEADER, reason: "captured below", verdict: "rejected" }, { path: "apps/app/components/header.test.tsx", reason: "a test", verdict: "rejected" },
    { path: "apps/app/components/other.tsx", reason: "not in this change", verdict: "rejected" }];
  assert.deepEqual(problemsOf(t, { paths: [HEADER, FIXTURE, TYPES], captured: [HEADER], uncaptured: [...accepted, ...ignored], accepted: true }), [],
    "the capture decides a captured file, and an entry outside the required paths changes nothing");
  const { problems, ledger } = readLedger(t, { paths: [FIXTURE, TYPES], uncaptured: accepted, accepted: true, body: true });
  assert.deepEqual(problems, [], "a change whose every required file has an accepted reason needs no capture round");
  assert.equal(visualQaSessionSection(ledger), "## Visual QA\n\n\nFindings\n- None");
  assert.match(onlyProblem(problemsOf(t, { paths: [FIXTURE, TYPES], uncaptured: accepted, accepted: false }), "no receipt"), CRITIC_REFUSAL);
  assert.match(onlyProblem(problemsOf(t, { paths: [], uncaptured: accepted, accepted: true }), "no required path"), /visual QA needs captured rounds$/);
});

test("AC-10 W-01 W-03 W-05 W-06: a checkout's findings are read only with its head's accepted visual-qa-critic record of the same bytes", (t) => {
  assert.deepEqual(problemsOf(t, { paths: [HEADER], captured: [HEADER] }), [], "W-01: findings a matching accepted critic fingerprinted pass");
  assert.match(onlyProblem(problemsOf(t, { paths: [HEADER], captured: [HEADER], accepted: false }), "W-03 no record"), CRITIC_REFUSAL);
  assert.match(onlyProblem(problemsOf(t, { paths: [HEADER], captured: [HEADER], accepted: "b".repeat(40) }), "W-03 another head"), CRITIC_REFUSAL);
  assert.match(onlyProblem(problemsOf(t, { paths: [HEADER], captured: [HEADER], changed: true }), "W-05 changed after acceptance"),
    /^visual QA findings \S+ changed after the visual-qa-critic accepted them: have the visual-qa-critic review these findings at this head/);
  const reasons = [{ path: TYPES, reason: "type-only module; no screen renders it", verdict: "accepted" }];
  assert.deepEqual(problemsOf(t, { paths: [TYPES], uncaptured: reasons }), [], "W-06: AC-7's reason-only path passes with the accepted critic");
  assert.match(onlyProblem(problemsOf(t, { paths: [TYPES], uncaptured: reasons, accepted: false }), "W-06 no record"), CRITIC_REFUSAL);
  assert.match(onlyProblem(problemsOf(t, { paths: [TYPES], uncaptured: reasons, changed: true }), "W-06 changed"), /changed after the visual-qa-critic accepted them/);
});

test("AC-10 W-08: an accepted critic record that cannot be read, or whose report names no findings fingerprint, is refused", (t) => {
  const head = "a".repeat(40);
  const worktree = mkdtempSync(path.join(tmpdir(), "vibe-visual-qa-worktree-"));
  const dir = mkdtempSync(path.join(tmpdir(), "vibe-visual-qa-ledger-"));
  t.after(() => { rmSync(worktree, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); });
  execFileSync("git", ["init", "-q", worktree]);
  const file = path.join(dir, "findings.json");
  writeFileSync(file, JSON.stringify({ head, findings: [] }));
  const read = () => visualQaFindingsProblems(file, head, null, sessionBinding(null), null, worktree);
  const report = path.join(dir, "critic-report.json");
  writeFileSync(report, JSON.stringify({ source: { head }, findings: evidenceFingerprint(file) }));
  recordAcceptedCritic(worktree, head, evidenceFingerprint(report));
  assert.deepEqual(read(), [], "the findings pass with a readable record whose report fingerprints them");
  writeFileSync(report, JSON.stringify({ source: { head } }));
  recordAcceptedCritic(worktree, head, evidenceFingerprint(report));
  assert.match(onlyProblem(read(), "a report without a findings fingerprint"), /^visual QA findings \S+ cannot be read: accepted critic report lacks the findings fingerprint for this head$/);
  const gitDir = execFileSync("git", ["-C", worktree, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
  writeFileSync(path.join(gitDir, "vibe-accepted-visual-critic", `${head}.json`), "{ not json");
  assert.match(onlyProblem(read(), "an unreadable record"), /^visual QA findings \S+ cannot be read: /);
});

test("ISS-16226 a finding the critic marked not blocking passes; a blocking or unmarked one still stops the gate", (t) => {
  const finding = { id: "F1", summary: "the label sits one pixel low", touchedSurface: true };
  const read = (mark) => readLedger(t, { paths: [HEADER], captured: [HEADER], findings: [{ ...finding, ...mark }] });
  const minor = read({ blocking: false });
  assert.deepEqual(minor.problems, []);
  assert.match(visualQaSessionSection(minor.record), /F1: the label sits one pixel low — not blocking, per the visual reviewer/);
  for (const mark of [{ blocking: true }, {}, { blocking: null }, { blocking: "false" }, { severity: "minor" }]) {
    assert.match(onlyProblem(read(mark).problems, JSON.stringify(mark)), /F1: a finding on a touched surface needs disposition/);
  }
  const head = "a".repeat(40);
  const unreviewed = findingsFile(t, { head, findings: [{ ...finding, blocking: false }] });
  assert.match(visualQaFindingsProblems(unreviewed, head)[0], /F1: a finding on a touched surface needs disposition/,
    "without the critic's acceptance the mark is only a claim");
  assert.equal(dispositionProblems([{ ...finding, blocking: false }]).length, 1);
});
