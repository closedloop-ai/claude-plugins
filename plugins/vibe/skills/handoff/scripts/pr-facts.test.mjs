import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import os, { hostname } from "node:os";
import { currentMachineId } from "../../../lib/vibe/scripts/machine-id.mjs";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { bodyProblems, capabilityProbeProblems, ciCheckProblems, computeOverlap, pathWorkflowProblems, evidenceProblems, knownMainFailureProblems, pullRequestFacts, requiredLanes, prRulesFor, selectionProblems, sessionRepository, STACKED_BASE_STATEMENT, targetedEvidenceProblems } from "./pr-facts.mjs";
import { templateHeadingProblems } from "./pr-template.mjs";
import { NOT_RUN_NO_DESKTOP_HARNESS, NOT_RUN_NO_IDENTITY } from "../../vibe/scripts/pre-pr-lanes.mjs";
import { git, gitEnv, makeCheckout, makeHome, PROVIDER_BINDING, runNode, SYMPHONY_PATH_POLICY, bindProviderInProcess } from "../../vibe/scripts/test-fixtures.mjs";
import { seedAlignedDecisionTable } from "../../vibe/scripts/test-fixtures.mjs";
import { GENERIC_AREAS, repositoryAreas } from "../../vibe/scripts/area-paths.mjs";
import { repositoryLaneReportProblems, workflowLaneDefinitions } from "./ci-job-shape.mjs";
import { renderEvidenceComment } from "./pr-evidence-comment.mjs";
import { committedLaneDelta, qaImpact, qaImpactRequest } from "./qa-impact.mjs";
import { RULING_ID, RULINGS, TICKET } from "./targeted-tests-ruling-test-fixture.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { PLAYS, ROUTE, TEST, SOURCES, SELECTED, selectionProblemsBound, siblingCarry, pairedMainFailure } from "./pr-facts-test-fixtures.mjs";
import { sessionPlanEvidencePaths } from "../../vibe/scripts/session-plan.mjs";
import { readSessionRecord, writeSessionRecord } from "../../../lib/vibe/scripts/session-record.mjs";
import { localPlanPaths, sessionChangeLog } from "../../../lib/vibe/scripts/session-artifact-paths.mjs";
import { SETTLED_BY_ORCHESTRATOR } from "./settlement-test-fixture.mjs";
import { pullRequestChangeFacts } from "../../vibe/scripts/pr-preflight.mjs";

// The repository the ClosedLoop provider serves, whose areas these cases name.
const AREAS = repositoryAreas(PROVIDER_BINDING);

const { sourceIdentity, committedSourceIdentity } = await vibeCore("lib/vibe/scripts/tested-head.mjs");
// The PR evidence rules of the repository the ClosedLoop provider serves.
// In-process checks resolve the session's binding through this conversation, bound like the repository they model.
bindProviderInProcess(after);

test("the PR check warns for missed direct tests and requires the parent collector rule answer", t => {
  const { root, home, cleanup } = makeHome("vibe-collector-evidence-");
  t.after(cleanup);
  const worktree = path.join(root, "checkout");
  const collector = "apps/desktop/src/main/collectors";
  const scanner = `${collector}/parsing/subagent-scanner.ts`;
  const instruction = "apps/desktop/AGENTS.md";
  const owner = `${collector}/AGENTS.md`;
  const revision = `${collector}/engine/data-revision.ts`;
  const history = "docs/desktop-data-revision-history.md";
  const quote = "Bump when parser/import semantics should re-derive already-imported sessions";
  const tests = ["golden", "import-session", "utility-worker", "graph-only", "path-reader"]
    .map(name => `apps/desktop/test/${name}.test.ts`);
  makeCheckout({ root, home, checkout: worktree, files: {
    [instruction]: `# Revision constants\n- ${quote}.\n`,
    [owner]: "# Collector invariants\n- Keep imports idempotent.\n",
    [scanner]: "export const result = 'before';\n",
    [revision]: "export const DATA_REVISION = 1;\n",
    [history]: "# History\n",
    [`${collector}/pipeline/parse.ts`]: "export * from '../parsing/subagent-scanner.js';\n",
    [`${collector}/engine/import.ts`]: "export * from '../pipeline/parse.js';\n",
    [tests[0]]: "import '../src/main/collectors/parsing/subagent-scanner.js';\n",
    [tests[1]]: "import '../src/main/collectors/engine/import.js';\n",
    [tests[2]]: "import '../src/main/collectors/pipeline/parse.js';\n",
    [tests[3]]: "export {};\n",
    [tests[4]]: "readFileSync('../src/main/collectors/parsing/subagent-scanner.ts');\n",
  } });
  writeSessionRecord(worktree, { status: "active", provider: PROVIDER_BINDING });
  const commit = () => {
    git(worktree, ["add", "-A"], home);
    git(worktree, ["commit", "-qm", "fix"], home);
    return git(worktree, ["rev-parse", "HEAD"], home);
  };
  const base = git(worktree, ["rev-parse", "HEAD"], home);
  writeFileSync(path.join(worktree, scanner), "export const result = 'fixed';\n");
  let head = commit();
  const testSelection = [{ file: scanner, selector: "code_tests_for_changes", tests: [tests[0], tests[3]] }];
  const reviews = [{ paths: [scanner], instruction: owner, reason: "Existing import keys and ordering are unchanged" }];
  const evidence = (paths, answers = [], repositoryInstructionReviews = reviews) => {
    writeFileSync(path.join(worktree, ".git/vibe-pr-evidence.json"), JSON.stringify({
      source: committedSourceIdentity(worktree, head), testSelection, repositoryInstructionReviews, repositoryRuleAnswers: answers,
      testRuns: paths.map(file => ({ path: file, command: "node --test", commit: head, status: "passed" })),
    }));
    return pullRequestChangeFacts(worktree, base, head);
  };
  const missed = evidence([]);
  assert.deepEqual(missed.directTestSelection.tests, [
    { test: tests[0], reasons: [`imports ${scanner}`], passed: false },
    { test: tests[1], reasons: [`reaches ${scanner} through ${collector}/engine/import.ts`], passed: false },
    { test: tests[2], reasons: [`reaches ${scanner} through ${collector}/pipeline/parse.ts`], passed: false },
  ]);
  assert.match(missed.directTestSelection.warnings.at(-1), /^2 tests reach a changed file through other modules and have no passing result/);
  assert.ok(missed.directTestSelection.warnings[0].startsWith(tests[0]));
  assert.ok(missed.problems.every(problem => tests.every(file => !problem.startsWith(file))));
  assert.ok(missed.problems.some(problem => problem.includes(`answer collector data revision at ${instruction}:2`)));
  const answer = { paths: [scanner], instruction, line: 2, quote, status: "done", evidence: "Revision and history changed" };
  assert.ok(evidence(tests, [answer]).problems.some(problem => problem.includes("answer collector data revision")));
  writeFileSync(path.join(worktree, revision), "export const DATA_REVISION = 2;\n");
  writeFileSync(path.join(worktree, history), "# History\n- Revision 2 reprocesses tool results.\n");
  head = commit();
  const additionalReviews = [
    ...reviews,
    { paths: [revision], instruction: owner, reason: "Revision increment leaves import identity and ordering intact" },
  ];
  const approved = evidence([], [{ ...answer, paths: [scanner, revision] }], additionalReviews);
  assert.deepEqual(approved.problems, []);
  assert.ok(approved.directTestSelection.warnings[0].startsWith(tests[0]));
  assert.deepEqual(approved.proofWarnings, []);

  // AC-4 and AC-5: a guard test with no red proof and a merge rule with untested input cases are reported, not refused.
  writeFileSync(path.join(worktree, scanner), "export const dedupeResults = (rows) => rows.filter((row, at) => rows.findIndex(({ id }) => id === row.id) === at);\n");
  writeFileSync(path.join(worktree, tests[0]), "import { test } from 'node:test';\nimport '../src/main/collectors/parsing/subagent-scanner.js';\ntest('keeps one result', () => {});\n");
  head = commit();
  const table = localPlanPaths(worktree).decisionTable;
  const decide = rows => {
    mkdirSync(path.dirname(table), { recursive: true });
    writeFileSync(table, `# Table\n\n## Rows\n\n| ID | Case | Test |\n| --- | --- | --- |\n${rows.map((row, at) => `| DT-${at + 1} | ${scanner}: ${row} | ${tests[0]} |\n`).join("")}`);
    return evidence([], [{ ...answer, paths: [scanner, revision] }], additionalReviews);
  };
  const gaps = decide(["timestamped result, then an equal one"]);
  assert.ok(gaps.problems.every(problem => !/red proof|changes how a parser/.test(problem)), "proof gaps never refuse");
  assert.equal(gaps.proofWarnings.length, 2);
  assert.match(gaps.proofWarnings[0], /^1 new or changed tests have no current red proof: test .*golden\.test\.ts case "keeps one result" has no mutation proof/);
  assert.match(gaps.proofWarnings[1], /subagent-scanner\.ts:1 changes how a parser merges .*: without a timestamp, unequal$/);
  const many = Array.from({ length: 7 }, (_, at) => `guards line ${at + 1}`);
  writeFileSync(path.join(worktree, tests[0]), `import { test } from 'node:test';\nimport '../src/main/collectors/parsing/subagent-scanner.js';\n${many.map(name => `test('${name}', () => {});\n`).join("")}`);
  head = commit();
  for (const name of many) assert.ok(decide([])?.proofWarnings[0].includes(`"${name}"`), `${name} is named`);
  assert.equal(decide(["timestamped result, then an equal one without a timestamp", "two unequal results"]).proofWarnings.length, 1);
});

test('a path-filtered pull_request workflow needs a receipt for every step of its jobs on the tested commit: a passing run, or a reasoned not-run row for a step that cannot run locally as written', () => {
  const commit = 'c'.repeat(40);
  const pass = (command, at = commit) => ({ lane: 'l', command, status: 'passed', commit: at });
  const notRun = (command, reason = 'reads the runner matrix; ran as pnpm turbo build --filter=app') => ({ lane: 'l', command, status: 'not-run', reason, commit });
  const named = (problems) => problems.map((problem) => /job (\w+) .*for `([\s\S]*)`$/.exec(problem).slice(1).join(' '));
  const workflow = (jobs) => [{ path: '.github/workflows/w.yml', text: `name: W\non:\n  pull_request:\n    paths: ['notes.md']\njobs:\n${jobs}` }];
  const plays = workflow(`  plays:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: pnpm install --frozen-lockfile\n      - run: ${PLAYS}\n`);
  const problems = (runsFile, changed = ['notes.md'], workflows = plays) => {
    const testRuns = runsFile.testRuns?.map((run) => ({ ...pairedMainFailure, ...run }));
    return pathWorkflowProblems({ ...runsFile, testRuns }, changed, workflows, commit);
  };
  assert.deepEqual(named(problems({ runs: [] })), [`plays ${PLAYS}`], 'an exact install is the one exempt step');
  assert.equal(problems({ runs: [{ ...pass(PLAYS), status: 'failed' }] }).length, 1, 'a failed run is no receipt');
  assert.equal(problems({ runs: [pass(PLAYS, 'd'.repeat(40))] }).length, 1, 'a run of another commit is no receipt');
  assert.equal(problems({ runs: [{ lane: 'l', command: PLAYS, status: 'passed' }] }).length, 1, 'a run naming no commit is no receipt');
  assert.equal(problems({ runs: [notRun(PLAYS)] }).length, 1, 'a step that runs locally needs a run, not a not-run row');
  assert.deepEqual(problems({ runs: [pass(PLAYS)] }), []);
  assert.deepEqual(problems({ testRuns: [{ path: 'x', command: PLAYS, status: 'main-preexisting', mainSha: 'a'.repeat(40), commit }] }), []);
  assert.deepEqual(problems({ runs: [] }, ['other.ts']), [], 'a diff outside the filter does not trigger it');
  assert.deepEqual(problems({ runs: [], targetedInventory: { laneReport: { source: { path: '.github/workflows/w.yml' } } } }), [], 'the declared lane source is not repeated');
  const prepare = 'set -euo pipefail; pnpm build:deps && pnpm prebuild';
  const twoJobs = workflow(`  prepare:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${prepare}\n      - run: node scripts/phase-a.ts\n  verify:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${prepare}\n      - run: node scripts/rehearsal-verify.ts\n`);
  assert.deepEqual(named(problems({ runs: [pass(prepare)] }, undefined, twoJobs)), ['prepare node scripts/phase-a.ts', 'verify node scripts/rehearsal-verify.ts'], 'a preparing step clears only itself');
  assert.deepEqual(named(problems({ runs: [pass('node scripts/phase-a.ts'), pass('node scripts/rehearsal-verify.ts')] }, undefined, twoJobs)), [`prepare ${prepare}`, `verify ${prepare}`], 'the check without its preparation is not the job');
  assert.deepEqual(problems({ runs: [pass(prepare), pass('node scripts/phase-a.ts'), pass('node scripts/rehearsal-verify.ts')] }, undefined, twoJobs), []);
  const signingKey = 'if [ -n "$SIGNING_KEY" ]; then echo "KEY=$SIGNING_KEY" >> "$GITHUB_ENV"; fi';
  const matrixBuild = 'pnpm turbo build --filter=${{ matrix.app }}';
  const runnerBound = workflow(`  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: '${signingKey}'\n      - run: ${matrixBuild}\n      - run: node scripts/check.ts\n`);
  assert.deepEqual(named(problems({ runs: [pass('node scripts/check.ts')] }, undefined, runnerBound)), [`build ${signingKey}`, `build ${matrixBuild}`], 'a runner-bound step is never silently skipped');
  assert.match(problems({ runs: [] }, undefined, runnerBound)[0], /a passing run, or a not-run row with its reason,/);
  assert.deepEqual(problems({ runs: [notRun(signingKey), notRun(matrixBuild), pass('node scripts/check.ts')] }, undefined, runnerBound), []);
  assert.equal(problems({ runs: [notRun(signingKey, ' '), notRun(matrixBuild), pass('node scripts/check.ts')] }, undefined, runnerBound).length, 1, 'a not-run row needs a reason');
  const budget = 'node --import tsx/esm scripts/ci/job-budget.ts --job test-shard';
  const bookkept = workflow(`  shard:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pnpm test\n      - run: ${budget}\n        if: always()\n        continue-on-error: true\n`);
  assert.deepEqual(named(problems({ runs: [pass(budget)] }, undefined, bookkept)), ['shard pnpm test'], 'a bookkeeping receipt clears only itself');
  assert.deepEqual(named(problems({ runs: [pass('pnpm test')] }, undefined, bookkept)), [`shard ${budget}`], 'a continue-on-error step stays required: a later step can read its outcome');
  const installTest = workflow(`  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pnpm install-test\n`);
  assert.equal(problems({ runs: [] }, undefined, installTest).length, 1, 'install-test runs the tests, so it is not an install');
  const desktop = workflow(`  d:\n    runs-on: ubuntu-latest\n    defaults:\n      run:\n        working-directory: apps/desktop\n    steps:\n      - run: pnpm test\n`);
  assert.equal(problems({ runs: [pass('pnpm test')] }, undefined, desktop).length, 1, 'a run at the root is no receipt for a job in apps/desktop');
  assert.deepEqual(problems({ runs: [pass('cd apps/desktop && pnpm test')] }, undefined, desktop), []);
  const unread = workflow(`  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pnpm build\n      - run: pnpm test\n        if: \${{ !cancelled() }}\n`);
  assert.deepEqual(named(problems({ runs: [pass('pnpm build')] }, undefined, unread)), ['test pnpm test'], 'a condition that may hold keeps its step required');
  const chained = workflow(`  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pnpm install --frozen-lockfile && pnpm test\n`);
  assert.equal(problems({ runs: [] }, undefined, chained).length, 1, 'an install chained to a check is not exempt');
  const reusable = workflow(`  shared:\n    uses: ./.github/workflows/shared.yml\n`);
  assert.match(problems({ runs: [] }, undefined, reusable)[0], /for `\.github\/workflows\/w\.yml job shared`$/);
  assert.deepEqual(problems({ runs: [notRun('.github/workflows/w.yml job shared', 'a reusable workflow runs only in CI')] }, undefined, reusable), []);
});

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INVENTORY = path.join(HERE, "handoff-inventory.mjs");
const SCHEMA = path.join(HERE, "pr-evidence-schema.mjs");
const SESSIONS = path.join(HERE, "..", "..", "vibe", "scripts", "vibe-sessions.mjs");
const BASE = {
  [ROUTE]: "export async function POST() {\n  return Response.json({ ok: true });\n}\n",
  "packages/api/src/types/links.ts": "export type LinkKind = \"a\";\nexport const LINK_LIMIT = 10;\n",
  [TEST]: "it(\"limits\", () => {\n  expect(limit()).toBe(10);\n  expect(kind()).toBe(\"a\");\n});\n",
  "packages/api/src/old.test.ts": "it(\"old\", () => { expect(1).toBe(1); });\n",
  "packages/api/src/service.ts": "export function run() {}\n",
  "packages/api/src/helper.ts": "export const helper = 1;\n",
};
// The checkout step is shared between two jobs, as in the PR test workflow.
const checkoutFold = "      - uses: actions/checkout@v7\n        with:\n          sparse-checkout: scripts/ci/fold.sh";
const anchoredWorkflow = `name: PR Tests
on:
  push:
    paths: &source-paths ['src/**', '!src/generated/**']
  pull_request:
    paths: *source-paths
jobs:
  unit:
    runs-on: ubuntu-latest
    steps:
${checkoutFold.replace("- uses:", "- &checkout-fold-script\n        uses:")}
      - run: npm test
  integration:
    runs-on: ubuntu-latest
    steps:
      - *checkout-fold-script
      - run: npm run test:integration
`;
const expandedWorkflow = anchoredWorkflow.replace("&source-paths ", "")
  .replace("*source-paths", "['src/**', '!src/generated/**']")
  .replace("      - &checkout-fold-script\n        uses:", "      - uses:")
  .replace("      - *checkout-fold-script", checkoutFold);
const prTestWorkflow = ".github/workflows/pr-test.yml";
const unreadableWorkflow = ".github/workflows/unreadable.yml";
const malformedYaml = "on: [\n";

test("ISS-16112 AC1 the handoff gate resolves anchored PR triggers, paths and checks", () => {
  const problems = (text, changed) => pathWorkflowProblems({}, changed, [{ path: prTestWorkflow, text }], "c".repeat(40));
  const files = ["src/main.mjs", "src/generated/out.mjs", "docs/notes.md"];
  const result = problems(anchoredWorkflow, files);
  assert.deepEqual(result, problems(expandedWorkflow, files));
  assert.deepEqual(result, [
    ".github/workflows/pr-test.yml job unit runs on this pull request (changed paths: src/main.mjs); record a passing run on the tested commit for `npm test`",
    ".github/workflows/pr-test.yml job integration runs on this pull request (changed paths: src/main.mjs); record a passing run on the tested commit for `npm run test:integration`",
  ]);
  assert.deepEqual(problems(anchoredWorkflow, files.slice(1)), []);
});

test("ISS-16112 AC4 declared CI lanes bind the same recipes when steps are aliased", () => {
  const lanes = workflowLaneDefinitions(anchoredWorkflow);
  assert.deepEqual(lanes, workflowLaneDefinitions(expandedWorkflow));
  assert.deepEqual(lanes.map(({ name }) => name), ["unit", "integration"]);
});

test("ISS-16112 AC1 both workflow readers limit alias expansion", () => {
  const excessive = anchoredWorkflow.replace("      - *checkout-fold-script\n", "      - *checkout-fold-script\n".repeat(101));
  assert.throws(() => workflowLaneDefinitions(excessive), /excessive alias count/i);
  const problems = pathWorkflowProblems({}, ["src/main.mjs"], [{ path: prTestWorkflow, text: excessive }], "c".repeat(40));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /pr-test\.yml: not a readable workflow .*excessive alias count/i);
});

const PRS = [
  { number: 8900, title: "shares", headRefName: "b", files: [ROUTE] },
  { number: 8938, title: "imports", headRefName: "c", files: ["packages/api/src/helper.ts"] },
  { number: 8999, title: "unrelated", headRefName: "d", files: ["x.ts"] },
];
const COMPLETE_BODY = [
  `New 409 at ${ROUTE}:2.`,
  `Flipped ${TEST}:2, removed ${TEST}:2, deleted packages/api/src/old.test.ts.`,
  "Changed LinkKind, removed LINK_LIMIT.",
  "Say why POST vs DELETE in the PR. POST carries the edge.",
].join("\n");
const TICKET_TEXT = "Say why POST vs DELETE in the PR.\nOverlap: #8900\nOverlap: #8938\n";

function session(t) {
  const fixture = makeHome("pr-facts-");
  t.after(fixture.cleanup);
  const checkout = path.join(fixture.home, "Documents", "Closedloop.ai - Active Work", "symphony-alpha");
  makeCheckout({ root: fixture.root, home: fixture.home, checkout, files: {
    ...BASE, "vibe-handoff-paths.json": SYMPHONY_PATH_POLICY } });
  const created = runNode(SESSIONS, ["new", "--repo", checkout, "--slug", "links", "--summary", "links", "--mode", "seeded",
    "--operator-id", "user-operator", "--operator-email", "operator@example.com"], fixture.home);
  assert.equal(created.status, 0, created.stderr);
  const wt = created.json.session.worktree;
  seedAlignedDecisionTable(wt);
  writeFileSync(sessionChangeLog(wt).file, TICKET_TEXT);
  const write = (file, content) => writeFileSync(path.join(wt, file), content);
  write(ROUTE, "export async function POST() {\n  return Response.json({ error: \"managed\" }, { status: 409 });\n}\n");
  write("packages/api/src/types/links.ts", "export type LinkKind = \"a\" | \"b\";\n");
  write(TEST, "it(\"limits\", () => {\n  expect(limit()).toBe(20);\n});\n");
  write("packages/api/src/service.ts", "import { helper } from \"./helper\";\nexport function run() { return helper; }\n");
  unlinkSync(path.join(wt, "packages/api/src/old.test.ts"));
  const file = (name, content) => {
    const target = path.join(fixture.root, name);
    writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
    return target;
  };
  return { ...fixture, wt, file, base: git(wt, ["merge-base", "HEAD", "origin/main"], fixture.home) };
}

function facts({ wt, base }, extra = {}) {
  const include = new Set([ROUTE, "packages/api/src/types/links.ts", TEST, "packages/api/src/service.ts", "packages/api/src/old.test.ts"]);
  return pullRequestFacts({ worktree: wt, base, include, prs: PRS, ownBranch: "vibe/links", ticketText: TICKET_TEXT, ...extra });
}

test("ISS-16112 AC2 PR facts name an unreadable workflow and still check its readable sibling", (t) => {
  const s = session(t);
  mkdirSync(path.join(s.wt, ".github/workflows"), { recursive: true });
  writeFileSync(path.join(s.wt, unreadableWorkflow), malformedYaml);
  writeFileSync(path.join(s.wt, ".github/workflows/z-valid.yml"), expandedWorkflow.replaceAll("src/**", "packages/api/src/**"));
  git(s.wt, ["add", "-A"], s.home);
  git(s.wt, ["commit", "--quiet", "-m", "Workflow fixtures"], s.home);
  const commit = git(s.wt, ["rev-parse", "HEAD"], s.home);
  const problems = facts(s, { runs: {}, commit }).prEvidenceProblems;
  assert.match(problems.find(problem => problem.startsWith(unreadableWorkflow)) ?? "", /not a readable workflow \(Flow sequence/);
  assert.ok(problems.some(problem => problem.startsWith(".github/workflows/z-valid.yml job unit runs on")));
});

test("ISS-16112 AC2 a malformed declared CI workflow retains the file and parser error", (t) => {
  const fixture = makeHome("pr-facts-lane-error-");
  t.after(fixture.cleanup);
  const wt = path.join(fixture.root, "wt");
  makeCheckout({ ...fixture, checkout: wt, files: { [unreadableWorkflow]: malformedYaml } });
  const commit = git(wt, ["rev-parse", "HEAD"], fixture.home);
  const sha256 = createHash("sha256").update(malformedYaml).digest("hex");
  const problems = repositoryLaneReportProblems({
    source: { kind: "github-workflow", path: unreadableWorkflow, commit, sha256 }, matches: [],
  }, wt, commit);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /unreadable\.yml: workflow lane source could not be verified: Flow sequence/);
});

test("facts name overlap by shared and imported file, assertion and export changes, refusals and asks", (t) => {
  const result = facts(session(t));
  assert.equal(result.serverOnly, true);
  assert.deepEqual(result.overlap.map((pr) => [pr.number, pr.sharedFiles, pr.importedFiles]), [
    [8900, [ROUTE], []], [8938, [], ["packages/api/src/helper.ts"]],
  ]);
  assert.deepEqual(result.assertionChanges.map((change) => [change.kind, change.path, change.line]), [
    ["flipped", TEST, 2], ["removed", TEST, 2], ["deleted-test-file", "packages/api/src/old.test.ts", undefined],
  ]);
  assert.deepEqual(result.contractChanges.map((change) => [change.kind, change.name]), [["changed", "LinkKind"], ["removed", "LINK_LIMIT"]]);
  assert.deepEqual(result.refusals, [{ path: ROUTE, line: 2, status: 409 }]);
  assert.deepEqual(result.asks, ["Say why POST vs DELETE in the PR."]);
});

test("PR facts flag an uncited human approval without adding a body refusal", t => {
  const result = facts(session(t), { body: COMPLETE_BODY + "\nThe operator explicitly approved the gate behavior." });
  assert.deepEqual(result.approvalClaimWarnings, [{ line: 5, text: "The operator explicitly approved the gate behavior." }]);
  assert.ok(!result.prBodyProblems.some(problem => String(problem).includes("approved the gate")));
});

test("overlap retrieves a complete file list when gh pr diff rejects a large PR", (t) => {
  const fixture = makeHome("pr-overlap-large-");
  t.after(fixture.cleanup);
  const worktree = sessionCheckout(fixture, "git@github.com:acme/widgets.git");
  const bin = path.join(fixture.root, "bin");
  mkdirSync(bin);
  const script = path.join(bin, "gh");
  writeFileSync(script, `#!/bin/sh
case "$1 $2" in
  "pr list") [ "$4" = acme/widgets ] || exit 4; printf '%s\\n' '[{"number":9191,"title":"Large PR","headRefName":"feature/large","files":${JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ path: `src/file-${i}.ts` })))} }]' ;;
  "pr diff") echo 'HTTP 422: diff exceeds 300 files' >&2; exit 1 ;;
  "api repos/acme/widgets/pulls/9191") printf '%s\\n' '320' ;;
  "api --paginate") i=0; while [ "$i" -lt 320 ]; do printf 'src/file-%s.ts\\n' "$i"; i=$((i+1)); done ;;
  *) exit 3 ;;
esac
`);
  chmodSync(script, 0o700);
  const code = `import { loadOpenPrs } from ${JSON.stringify(new URL("./pr-facts.mjs", import.meta.url).href)}; console.log(JSON.stringify({ prs: loadOpenPrs(${JSON.stringify(worktree)}) }));`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    cwd: fixture.root, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  assert.equal(child.status, 0, child.stderr);
  const prs = JSON.parse(child.stdout).prs;
  assert.equal(prs[0].files.length, 320);
  assert.equal(prs[0].unavailableReason, undefined);
  writeFileSync(script, readFileSync(script, "utf8").replace("'320'", "'3205'").replace("-lt 320", "-lt 3000"));
  const capped = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    cwd: fixture.root, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  assert.equal(capped.status, 0, capped.stderr);
  assert.deepEqual(JSON.parse(capped.stdout).prs[0].files, []);
  assert.equal(JSON.parse(capped.stdout).prs[0].unavailableReason, "GitHub file API exposes 3000 of 3205 changed files");
});

test("an API-capped overlap stays out of the body and is recorded in the session change log", (t) => {
  const s = session(t);
  const reason = "GitHub file API exposes 3000 of 3205 changed files";
  const prs = [{ number: 9191, title: "Very large PR", headRefName: "feature/large", files: [], unavailableReason: reason }];
  const disclosed = facts(s, { body: COMPLETE_BODY, prs });
  assert.deepEqual(disclosed.prBodyProblems, []);
  assert.deepEqual(disclosed.overlap, []);
  assert.deepEqual(disclosed.overlapUnavailable, [{ number: 9191, title: "Very large PR", reason }]);
  const commit = git(s.wt, ["rev-parse", "HEAD"], s.home);
  const overlapProblems = () => facts(s, { runs: {}, commit, prs }).prEvidenceProblems.filter((problem) => problem.includes("#9191"));
  assert.deepEqual(overlapProblems(), [`record "Overlap unavailable: #9191 (${reason})" in the session change log; no overlap conclusion is possible`]);
  writeFileSync(sessionChangeLog(s.wt).file, `Overlap unavailable: #9191 (${reason})\n`);
  assert.deepEqual(overlapProblems(), []);
});

test("the body gate refuses missing facts, uncited lines and a stacked base without its statement", (t) => {
  const s = session(t);
  assert.deepEqual(facts(s, { body: COMPLETE_BODY }).prBodyProblems, []);
  const empty = facts(s, { body: "Summary only." }).prBodyProblems.join("\n");
  for (const missing of [`${TEST}:2`, "old.test.ts", "LinkKind", "LINK_LIMIT", "409", "POST vs DELETE"]) {
    assert.ok(empty.includes(missing), missing);
  }
  assert.match(facts(s, { body: `${COMPLETE_BODY}\nSee ${ROUTE}:1.` }).prBodyProblems.join(), /route.ts:1 is not a changed line/);
  assert.match(facts(s, { body: COMPLETE_BODY, prBase: "vibe/dependency" }).prBodyProblems.join(), /add verbatim/);
  assert.deepEqual(facts(s, { body: `${COMPLETE_BODY}\n${STACKED_BASE_STATEMENT}`, prBase: "vibe/dependency" }).prBodyProblems, []);
  const local = facts(s, { body: `${COMPLETE_BODY}\n![after](/Users/x/file.png)\nLog in ~/foo\nPlan: .closedloop-ai/vibe-plans/r1.md` }).prBodyProblems;
  assert.deepEqual(local.map((problem) => problem.replace(/:.*/, "")), ["body line 5", "body line 6", "body line 7"]);
  assert.ok(local.every((problem) => !problem.includes("/Users/x") && !problem.includes("~/foo")), "never echoes the path");
});

test("ISS-14679: the body gate refuses an orchestrator's AC reading in the PR body unless it quotes a human ruling from the ticket", (t) => {
  const s = session(t);
  const settled = `${COMPLETE_BODY}\n- ${SETTLED_BY_ORCHESTRATOR.acMet}`;
  assert.match(facts(s, { body: settled }).prBodyProblems.join("\n"), /reads an acceptance criterion with no cited human ruling/);
  const cited = `${settled} Per Ruling 2026-11-24 (designer): "a new saved view is fine for AC-3".`;
  assert.match(facts(s, { body: cited }).prBodyProblems.join("\n"), /reads an acceptance criterion/, "the quote must match a ruling");
  const ticketText = 'Say why POST vs DELETE in the PR.\n- Ruling 2026-11-24 (designer): "a new saved view is fine for AC-3"; amends: AC-3\n';
  assert.match(facts(s, { body: cited + "\n" + ticketText, ticketText, rulingsText: ticketText }).prBodyProblems.join("\n"),
    /reads an acceptance criterion/, "neither a draft nor caller-supplied files authorize the quote");
  t.mock.method(os, "homedir", () => s.home);
  const record = readSessionRecord(s.wt);
  writeSessionRecord(s.wt, { ...record, liveTicket: "ISS-13117" });
  const evidence = sessionPlanEvidencePaths(s.wt);
  mkdirSync(evidence.root, { recursive: true });
  const save = (slug, version) => writeFileSync(evidence.liveTicketDocument, JSON.stringify({
    slug, latestVersion: 2, version: { version, content: ticketText },
  }));
  save("ISS-13117", 1);
  assert.match(facts(s, { body: cited }).prBodyProblems.join("\n"), /reads an acceptance criterion/, "stale read");
  save("ISS-9", 2);
  assert.match(facts(s, { body: cited }).prBodyProblems.join("\n"), /reads an acceptance criterion/, "wrong ticket");
  save("ISS-13117", 2);
  assert.deepEqual(facts(s, { body: cited }).prBodyProblems, [], "the bound ticket's independent latest read authorizes it");
});

test("AC-005 DT-08 DT-09: PR facts reject false CI coverage and uncited universal Summary claims", (t) => {
  const s = session(t);
  const runs = { testRuns: [
    { lane: "web-e2e", command: "pnpm test:e2e", status: "not-run" },
    { lane: "desktop-e2e", command: "pnpm --dir apps/desktop test:e2e", status: "not-run" },
  ] };
  const falseBody = `## Summary\n- Every picker has a search box.\n\n${COMPLETE_BODY}\nThe web e2e flag-on test and Desktop e2e have not run locally; CI covers them.`;
  const problems = facts(s, { body: falseBody, runs }).prBodyProblems.join("\n");
  assert.match(problems, /CI.*(?:not.run|coverage)/i);
  assert.match(problems, /Every picker.*(?:citation|file.*line)/i);
  const truthful = `## Summary\n- Every picker has a search box (${ROUTE}:2).\n\n${COMPLETE_BODY}\nNeither touches a path in this PR.\nWeb and Desktop E2E have not run. No CI runs these lanes before merge.`;
  assert.deepEqual(facts(s, { body: truthful, runs }).prBodyProblems, []);
});

test("AC-005 DT-08: PR facts bind a CI claim to later lane prose and distinguish each host clause", (t) => {
  const s = session(t);
  const runs = { testRuns: [
    { lane: "web-e2e", command: "pnpm test:e2e", status: "not-run" },
    { lane: "desktop-e2e", command: "pnpm --dir apps/desktop test:e2e", status: "not-run" },
  ] };
  const truthful = "Web and Desktop E2E have not run. No CI runs these lanes before merge.";
  const laterLane = `${COMPLETE_BODY}\n${truthful}\nCI covers them. Web and Desktop E2E have not run.`;
  assert.match(facts(s, { body: laterLane, runs }).prBodyProblems.join("\n"), /CI coverage claim for not-run web and Desktop E2E lane/);
  const otherHostNegation = `${COMPLETE_BODY}\n${truthful}\nWeb E2E CI covers; no CI runs Desktop E2E before merge.`;
  assert.match(facts(s, { body: otherHostNegation, runs }).prBodyProblems.join("\n"), /CI coverage claim for not-run web E2E lane/);
  assert.deepEqual(facts(s, { body: `${COMPLETE_BODY}\n${truthful}\nNeither touches a path in this PR.`, runs }).prBodyProblems, []);
});

test("R6 DT-08: explicit Unit test CI claim does not borrow Web E2E lane scope", (t) => {
  const s = session(t);
  const runs = { testRuns: [{ lane: "web-e2e", command: "pnpm test:e2e", status: "not-run" }] };
  const truthful = "Web E2E has not run. No CI runs it before merge.";
  const explicitUnit = `${COMPLETE_BODY}\n${truthful}\nUnit tests are covered by CI. Web E2E has not run.`;
  assert.deepEqual(facts(s, { body: explicitUnit, runs }).prBodyProblems, []);
  const pronoun = `${COMPLETE_BODY}\n${truthful}\nWeb E2E has not run; CI covers it.`;
  assert.match(facts(s, { body: pronoun, runs }).prBodyProblems.join("\n"), /CI coverage claim for not-run web E2E lane/);
});

test("S3 DT-08: lint CI claim is unrelated to the pending E2E lane", (t) => {
  const s = session(t);
  const runs = { testRuns: [{ lane: "web-e2e", command: "pnpm test:e2e", status: "not-run" }] };
  const truthful = "Web E2E has not run. No CI runs it before merge.";
  const lintClaim = `${COMPLETE_BODY}\n${truthful}\nCI runs lint on every push. Web E2E has not run.`;
  assert.deepEqual(facts(s, { body: lintClaim, runs }).prBodyProblems, []);
  const pronoun = `${COMPLETE_BODY}\n${truthful}\nWeb E2E has not run; CI covers it.`;
  assert.match(facts(s, { body: pronoun, runs }).prBodyProblems.join("\n"), /CI coverage claim for not-run web E2E lane/);
});

test("with no areas recipe a UI file is known by its extension, so a UI diff is never server-only", () => {
  assert.deepEqual(requiredLanes(["src/Button.tsx"], [], GENERIC_AREAS), ["web-host"]);
  assert.deepEqual(requiredLanes(["web/page.vue", "src/Card.stories.tsx"], [], GENERIC_AREAS), ["web-host", "storybook-plays"]);
  assert.deepEqual(requiredLanes(["src/server.ts", "README.md"], [], GENERIC_AREAS), []);
  assert.deepEqual(requiredLanes(["apps/app/page.tsx"], [], AREAS), ["web-host"], "a recipe's prefixes still decide when bound");
  assert.deepEqual(requiredLanes(["scripts/build.tsx"], [], AREAS), [], "and only they do");
});

test("the inventory reports the facts and gates only the pull-request phase", (t) => {
  const s = session(t);
  git(s.wt, ["add", "-A"], s.home);
  git(s.wt, ["commit", "--quiet", "-m", "checked fixture"], s.home);
  const commit = git(s.wt, ["rev-parse", "HEAD"], s.home);
  const selected = { ...SELECTED, source: sourceIdentity(s.wt),
    targetedInventory: { ...SELECTED.targetedInventory, commit },
    testRuns: SELECTED.testRuns.map(run => ({ ...run, commit })) };
  const prs = s.file("prs.json", PRS);
  const ticket = s.file("ticket.md", TICKET_TEXT);
  const handoff = runNode(INVENTORY, ["--worktree", s.wt, "--phase", "handoff", "--ticket", ticket], s.home);
  assert.equal(handoff.json.serverOnly, true);
  assert.equal(handoff.json.overlap, null);
  assert.equal("prBody" in handoff.json.blocking, false);
  const run = (body, evidence = selected) => runNode(INVENTORY, ["--worktree", s.wt, "--phase", "pull-request", "--ticket", ticket, "--prs-json", prs,
    "--body", s.file("body.md", body), "--runs", s.file("runs.json", { touchFlows: [], touchFlowsReason: "server only", runs: [], ...evidence }),
    "--commit", commit], s.home);
  const failing = run("Summary only.");
  assert.equal(failing.status, 1);
  assert.equal(failing.json.blocking.prBody, false);
  const passing = run(COMPLETE_BODY);
  assert.equal(passing.json.blocking.prBody, true, JSON.stringify(passing.json.prBodyProblems));
  assert.equal(passing.json.blocking.prEvidence, true);
  const noTargetedArtifact = run(COMPLETE_BODY, { testSelection: SELECTED.testSelection, testRuns: SELECTED.testRuns });
  assert.equal(noTargetedArtifact.json.blocking.prEvidence, false);
  assert.match(noTargetedArtifact.json.prEvidenceProblems.join(), /targeted inventory.*missing/);
  assert.match(runNode(INVENTORY, ["--worktree", s.wt, "--phase", "handoff", "--body", ticket], s.home).json.error, /--phase pull-request/);
});

test("a body that drops a heading of the repo's pull request template is refused (#8960, #8967)", (t) => {
  const template = "## Summary\n\n## Breaking changes\n\n## Test plan\n";
  assert.deepEqual(templateHeadingProblems("## Summary\nx\n## Breaking changes\nNone\n## Test plan\nran it\n", template), []);
  assert.deepEqual(templateHeadingProblems("## Summary\nx\n## Breaking changes\nNone\nTest plan: ran it\n", template), ["template heading \"## Test plan\" is missing"]);
  assert.deepEqual(templateHeadingProblems("anything", ""), []);
  const s = session(t);
  assert.match(facts(s, { body: COMPLETE_BODY, template }).prBodyProblems.join(), /template heading "## Summary" is missing/);
});

test("pull-request inventory treats missing base templates as optional and enforces a present one", (t) => {
  const inventory = (templates) => {
    const fixture = makeHome("pr-template-inventory-");
    t.after(fixture.cleanup);
    const checkout = path.join(fixture.root, "symphony-alpha");
    makeCheckout({ root: fixture.root, home: fixture.home, checkout, files: {
      "vibe-handoff-paths.json": SYMPHONY_PATH_POLICY,
      "apps/app/page.tsx": "export const page = 1;\n",
      ...templates,
    } });
    git(checkout, ["checkout", "-b", "vibe/no-template"], fixture.home);
    seedAlignedDecisionTable(checkout);
    writeFileSync(path.join(checkout, "apps/app/page.tsx"), "export const page = 2;\n");
    const body = path.join(fixture.root, "body.md");
    const prs = path.join(fixture.root, "prs.json");
    writeFileSync(body, "page changed.\n");
    writeFileSync(prs, "[]\n");
    return runNode(INVENTORY, ["--worktree", checkout, "--phase", "pull-request", "--body", body, "--prs-json", prs], fixture.home);
  };
  const absent = inventory({});
  assert.equal(absent.status, 0, JSON.stringify(absent.json));
  assert.equal(absent.json.ok, true);
  assert.equal(absent.stderr, "", "four absent optional candidates must emit no fatal Git stderr");
  assert.deepEqual(absent.json.prBodyProblems, [], JSON.stringify(absent.json));
  const present = inventory({ ".github/pull_request_template.md": "## Required heading\n",
    "docs/pull_request_template.md": "## Lower-priority heading\n" });
  assert.equal(present.status, 1);
  assert.equal(present.stderr, "");
  assert.deepEqual(present.json.prBodyProblems, ['template heading "## Required heading" is missing']);
});

test("test selection covers the whole branch diff, and every selected, required or edited test passed on the commit (#8963)", (t) => {
  const s = session(t);
  git(s.wt, ["add", "-A"], s.home);
  git(s.wt, ["commit", "--quiet", "-m", "checked fixture"], s.home);
  const commit = git(s.wt, ["rev-parse", "HEAD"], s.home);
  const gate = (runs, requiredTests = []) => facts(s, { runs: { touchFlows: [], touchFlowsReason: "server only", runs: [],
    ...runs, source: sourceIdentity(s.wt),
    ...(runs.targetedInventory ? { targetedInventory: { ...runs.targetedInventory, commit } } : {}),
    ...(runs.testRuns ? { testRuns: runs.testRuns.map(run => ({ ...run,
      commit: run.commit === "a".repeat(40) ? commit : run.commit })) } : {}) }, commit, requiredTests }).prEvidenceProblems;
  assert.deepEqual(gate(SELECTED), []);
  const oneFileLookup = SELECTED.testSelection.map((entry) => entry.selector === "change-tests"
    ? { ...entry, selector: "code_tests_for" } : entry);
  assert.match(gate({ ...SELECTED, testSelection: oneFileLookup }).join(), /code_tests_for_changes/,
    "a provider-bound whole-diff plan cannot substitute per-file graph lookup");
  const empty = gate({});
  for (const file of SOURCES) {
    assert.ok(empty.some((problem) => problem.startsWith(`${file}: no import selection`)), file);
    assert.ok(empty.some((problem) => problem.startsWith(`${file}: no e2e by-reference selection`)), file);
  }
  assert.ok(empty.some((problem) => problem.startsWith(`${TEST}: selected but no passing`)), "an edited spec is always selected");
  const unindexed = SELECTED.testSelection.map((entry) => (entry.file === "packages/api/src/service.ts" && entry.selector === "change-tests" ? { ...entry, tests: null } : entry));
  assert.match(gate({ ...SELECTED, testSelection: unindexed }).join(), /service\.ts: no import selection/);
  assert.deepEqual(gate({ ...SELECTED, testSelection: [...unindexed, { file: "packages/api/src/service.ts", selector: "related", tests: [] }] }), []);
  const emptyGraph = SELECTED.testSelection.map((entry) => (entry.selector === "change-tests" && entry.file === ROUTE ? { ...entry, tests: [] } : entry));
  assert.match(gate({ ...SELECTED, testSelection: emptyGraph }).join(), /route\.ts: no import selection/);
  assert.match(gate(SELECTED, [{ path: "e2e/links.spec.ts", reason: "names the endpoint" }]).join(), /e2e\/links\.spec\.ts: selected but no passing/);
  assert.match(gate({ ...SELECTED, testRuns: [{ ...SELECTED.testRuns[0], commit: "b".repeat(40) }] }).join(), /links\.test\.ts: selected but no passing/);
  assert.match(gate({ ...SELECTED, testRuns: [{ ...SELECTED.testRuns[0], status: "skipped" }] }).join(), /links\.test\.ts: selected but no passing/);
  assert.match(selectionProblemsBound({ testSelection: [{ file: ROUTE, selector: "guess", tests: [] }] }, [], [], commit).join(), /selector "guess"/);

  const lane = { lane: "api", command: "pnpm test:api", status: "passed", commit };
  const wholeLane = { testSelection: [], testRuns: [lane], qaImpactRequest: {
    laneSelections: { files: Object.fromEntries(SOURCES.map((file) => [file, [lane.lane]])) },
  } };
  const sources = SOURCES.map((path) => ({ path, status: "M" }));
  const missingReferences = selectionProblemsBound(wholeLane, sources, [], commit);
  assert.equal(missingReferences.length, sources.length);
  assert.ok(missingReferences.every((problem) => problem.includes("no e2e by-reference selection")));
  const references = SOURCES.map((file) => ({ file, selector: "e2e-reference", tests: [] }));
  assert.deepEqual(selectionProblemsBound({ ...wholeLane, testSelection: references }, sources, [], commit), [],
    "a passing whole unit lane covers import selection when each source still has E2E reference discovery");
  assert.match(selectionProblemsBound({ ...wholeLane, testRuns: [{ ...lane, commit: "b".repeat(40) }] },
    SOURCES.map((path) => ({ path, status: "M" })), [], commit).join(), /no import selection/,
  "an earlier whole lane without carry evidence does not cover the current source");
});

test("a required test with flag states needs a passing run with the flag on and with it off", () => {
  const commit = "c".repeat(40);
  const required = [{ path: "apps/a/sessions.test.tsx", reason: "shared", flagStates: ["on", "off"] }];
  const run = (flag) => ({ path: "apps/a/sessions.test.tsx", status: "passed", commit, ...(flag ? { flag } : {}) });
  const problems = (testRuns) => selectionProblemsBound({ testSelection: [], testRuns }, [], required, commit);
  assert.deepEqual(problems([run("on")]), [`apps/a/sessions.test.tsx: no passing run with the flag off for ${commit} (testRuns entry with flag: "off")`]);
  assert.equal(problems([run()]).length, 2, "a run that names no flag state counts for neither");
  assert.deepEqual(problems([run("on"), run("off")]), []);
});

test("the verifier's object-shaped selection and path-only inventory fail closed instead of crashing", (t) => {
  const s = session(t);
  const commit = "d".repeat(40);
  const actualVerifierShape = {
    testSelection: { codeTestsFor: { [ROUTE]: ["links.test.ts"] } },
    targetedInventory: { vitest: [TEST], storybook: [], webE2eSpecs: [], desktopE2eSpecs: [] },
    testRuns: [{ lane: "api", command: "pnpm --filter api test", commit, status: "pass" }],
  };
  const result = facts(s, { body: COMPLETE_BODY, runs: actualVerifierShape, commit });
  assert.match(result.prEvidenceProblems.join("\n"), /testSelection must be an array/);
  assert.match(result.prEvidenceProblems.join("\n"), /targetedInventory.*final committed diff/);
  assert.match(result.prEvidenceProblems.join("\n"), /targetedInventory.*exact entries/);
});

/** Five changed specs a Tier A probe proves cannot run locally, each left to its CI owner by a not-run row at `commit`. */
function tierACarry(commit) {
  const web = ["e2e/gated-route-shells.spec.ts", "e2e/org-issues-list.spec.ts", "e2e/shell-sidebar-v2-route-matrix.spec.ts"];
  const desktop = ["apps/desktop/test/e2e/issues-list.spec.ts", "apps/desktop/test/e2e/labs-signed-in-only-nav.spec.ts"];
  const specs = [...web, ...desktop];
  const lane = { name: "desktop-e2e", command: "DESKTOP_E2E_SMOKE_TAG='' DESKTOP_E2E_CHANGED_SPECS='' pnpm --dir apps/desktop test:e2e" };
  const missingPrerequisites = ["CLERK_SECRET_KEY", "NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY"];
  const displaylessLimitation = "no supported displayless Linux Electron harness";
  const capability = {
    selectedTier: "A",
    probedCommit: commit,
    container: { dockerPresent: true, dockerReachable: true, memoryGiB: 23.4, diskGiB: 936,
      minimumMemoryGiB: 20, minimumDiskGiB: 64, command: "docker version; docker info; dagger version; df",
      runnable: false, notRunnableReason: missingPrerequisites.join(", "),
      secretsSet: { CLERK_SECRET_KEY: false, NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: false, DEVOPS_CLOSEDLOOP_APP_PWD: true } },
    native: { available: false }, remote: { available: false },
    desktopHarness: { available: false, reason: displaylessLimitation, probe: "macOS has no Linux Xvfb/dbus/keyring harness" },
    unavailableSpecs: specs, ciCoverage: ["e2e-test.yml:e2e", "desktop-e2e-validation.yml:desktop-e2e/validated"],
  };
  const runs = [
    ...web.map((path) => ({ path, kind: "e2e", status: "not-run", commit, selectedTier: "A", missingPrerequisites,
      reason: NOT_RUN_NO_IDENTITY, ciOwner: "e2e-test.yml:e2e", selectionSource: "e2e-reference", laneReportSource: "pnpm test:lanes" })),
    ...desktop.map((path) => ({ path, kind: "e2e", status: "not-run", commit, selectedTier: "A", displaylessLimitation,
      reason: NOT_RUN_NO_DESKTOP_HARNESS, ciOwner: "desktop-e2e-validation.yml:desktop-e2e/validated",
      selectionSource: "e2e-reference", laneReportSource: "pnpm test:lanes" })),
    { lane: lane.name, command: lane.command, status: "not-run", commit, reason: NOT_RUN_NO_DESKTOP_HARNESS },
  ];
  const evidence = {
    touchFlows: [], touchFlowsReason: "no changed touch flow", runs: [], testRuns: runs, rerunCycles: [],
    testSelection: [{ file: ROUTE, selector: "e2e-reference", tests: specs }],
    targetedInventory: { actor: "read-only", source: "final-committed-diff", commit,
      laneReport: { command: "pnpm test:lanes", matches: [lane] },
      entries: specs.map((path) => ({ kind: "e2e", path, cases: ["changed name"], command: "not run locally" })) },
    e2eCapability: capability,
  };
  return { web, desktop, specs, capability, runs, evidence, changed: specs.map((path) => ({ path, status: "M" })) };
}

test("a targeted-tests ruling credits attested Desktop specs without a second CI lane run", (t) => {
  const fixture = makeHome("ruled-native-desktop-");
  t.after(fixture.cleanup);
  const worktree = sessionCheckout(fixture, "https://github.com/teal-loom/workbench.git");
  git(worktree, ["commit", "--allow-empty", "-qm", "seed"], fixture.home);
  const commit = git(worktree, ["rev-parse", "HEAD"], fixture.home);
  const specs = ["apps/desktop/test/e2e/thread.spec.ts", "apps/desktop/test/e2e/shuttle.spec.ts"];
  const command = "pnpm --dir apps/desktop test:e2e";
  const entries = specs.map(path => ({ kind: "e2e", path, cases: ["loads the workspace"], command: `${command} ${path}` }));
  const evidence = {
    touchFlows: [], touchFlowsReason: "No touch changes", runs: [],
    testSelection: [],
    targetedInventory: { actor: "read-only", source: "final-committed-diff", commit, entries,
      laneReport: { command: "pnpm test:lanes", matches: [{ name: "desktop-e2e", command }] } },
    testRuns: entries.map(entry => ({ ...entry, status: "passed", commit })),
    rerunCycles: [],
  };
  const check = (ruling, verifiedSpecs) => targetedEvidenceProblems(evidence, commit, worktree, undefined, ruling, undefined, undefined, undefined, null,
    (_worktree, at) => {
      assert.equal(at, commit);
      return new Set(verifiedSpecs);
    }).filter(problem => problem.startsWith("lane desktop-e2e:"));
  assert.deepEqual(check("R-TARGETED-TESTS", specs), []);
  assert.match(check(null, specs).join("\n"), /no passing run of its lane command/);
  assert.match(check("R-TARGETED-TESTS", specs.slice(1)).join("\n"), /no passing run of its lane command/);
  const gate = (changed, ruling = "R-TARGETED-TESTS", candidate = evidence) =>
    evidenceProblems(candidate, changed, commit, worktree, ruling, undefined, () => new Set(specs));
  assert.deepEqual(gate(specs), []);
  assert.match(gate(specs, null).join("\n"), /e2e: no run recorded/);
  assert.match(gate([...specs, "e2e/workbench.spec.ts"]).join("\n"), /e2e: no run recorded/);
  assert.match(gate(specs, "R-TARGETED-TESTS", { ...evidence, testRuns: evidence.testRuns.slice(1) }).join("\n"), /e2e: no run recorded/);
  const helper = "apps/desktop/test/e2e/helpers/session.ts";
  const referenced = { ...evidence, testSelection: [{ file: helper, selector: "e2e-reference", tests: specs }] };
  assert.deepEqual(gate([helper], "R-TARGETED-TESTS", referenced), []);
  assert.deepEqual(gate([helper, specs[0]], "R-TARGETED-TESTS", referenced), []);
  assert.match(gate([helper]).join("\n"), /e2e: no run recorded/);
  assert.match(gate([helper], "R-TARGETED-TESTS", { ...referenced, testRuns: evidence.testRuns.slice(1) }).join("\n"), /e2e: no run recorded/);
});

test("Tier A Docker can be ready while five selected specs lack required identity or displayless execution", () => {
  const commit = "f".repeat(40);
  const { web, desktop, specs, capability, runs, evidence, changed } = tierACarry(commit);
  assert.deepEqual(selectionProblemsBound(evidence, changed, [], commit), []);
  assert.deepEqual(targetedEvidenceProblems(evidence, commit), []);
  assert.deepEqual(evidenceProblems(evidence, specs, commit), []);
  const rejects = (candidate) => assert.match(selectionProblemsBound(candidate, changed, [], commit).join(), /selected but no passing or carried run/);
  rejects({ ...evidence, testRuns: runs.filter((run) => run.path !== web[0]) });
  rejects({ ...evidence, testRuns: runs.map((run) => run.path === web[0] ? { ...run, commit: "a".repeat(40) } : run) });
  rejects({ ...evidence, testRuns: runs.map((run) => run.path === web[0] ? { ...run, selectedTier: null } : run) });
  rejects({ ...evidence, testRuns: runs.map((run) => run.path === web[0] ? { ...run, ciOwner: "unknown" } : run) });
  rejects({ ...evidence, testRuns: runs.map((run) => run.path === web[0] ? { ...run, reason: "generic missing secrets" } : run) });
  rejects({ ...evidence, testRuns: runs.map((run) => run.path === web[0] ? { ...run, selectionSource: "guess" } : run) });
  rejects({ ...evidence, testRuns: runs.map((run) => run.path === web[0] ? { ...run, missingPrerequisites: ["LIVEBLOCKS_SECRET"] } : run) });
  rejects({ ...evidence, testRuns: runs.map((run) => run.path === desktop[0] ? { ...run, displaylessLimitation: "" } : run) });
  rejects({ ...evidence, testRuns: runs.filter((run) => run.lane !== "desktop-e2e") });
  rejects({ ...evidence, e2eCapability: { ...capability, container: { ...capability.container, command: "" } } });
  rejects({ ...evidence, e2eCapability: { ...capability, probedCommit: "a".repeat(40) } });
  rejects({ ...evidence, e2eCapability: { ...capability, container: { ...capability.container,
    secretsSet: { NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: false, DEVOPS_CLOSEDLOOP_APP_PWD: true } } } });
  rejects({ ...evidence, e2eCapability: { ...capability, container: { ...capability.container,
    runnable: true, secretsSet: { CLERK_SECRET_KEY: true, NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: true, DEVOPS_CLOSEDLOOP_APP_PWD: true } } } });
  rejects({ ...evidence, e2eCapability: { ...capability, desktopHarness: { ...capability.desktopHarness, available: true } } });
});

test("ISS-14225: a Tier A spec left to CI by the slot that ran the lanes binds by the head's Git tree, the proof commit absent here", (t) => {
  const f = makeHome("pr-facts-slot-carry-"); t.after(f.cleanup);
  const wt = path.join(f.root, "wt"); mkdirSync(wt); writeFileSync(path.join(wt, "a.txt"), "published\n");
  git(wt, ["init", "--quiet"], f.home); git(wt, ["add", "a.txt"], f.home); git(wt, ["commit", "--quiet", "-m", "published head"], f.home);
  const head = git(wt, ["rev-parse", "HEAD"], f.home); const gitTree = git(wt, ["rev-parse", "HEAD^{tree}"], f.home);
  const slot = path.join(f.root, "slot"); git(f.root, ["clone", "--quiet", wt, slot], f.home);
  const proof = git(slot, ["commit-tree", gitTree, "-m", "proof made on the heavy slot"], f.home);
  assert.throws(() => git(wt, ["cat-file", "-e", `${proof}^{commit}`], f.home), undefined, "the proof commit exists only on the slot");
  const { specs, capability, evidence, changed } = tierACarry(proof);
  evidence.targetedInventory.commit = head;
  evidence.e2eCapability = { ...capability, host: "heavy-slot", gitTree, runnerWorktree: "/srv/slot", probeScript: "/opt/vibe/e2e-capability-probe.mjs" };
  assert.deepEqual(selectionProblemsBound(evidence, changed, [], head, wt), []);
  assert.deepEqual(evidenceProblems(evidence, specs, head, wt), []);
  assert.deepEqual(targetedEvidenceProblems(evidence, head, wt), []);
  const rejects = (candidate, why) => assert.match(selectionProblemsBound(candidate, changed, [], head, wt).join(), /selected but no passing or carried run/, why);
  rejects({ ...evidence, e2eCapability: { ...evidence.e2eCapability, gitTree: git(wt, ["mktree"], f.home) } }, "a probe of another tree");
  const { host, ...hostless } = evidence.e2eCapability;
  rejects({ ...evidence, e2eCapability: hostless }, "a tree claim without its host");
  rejects({ ...evidence, testRuns: evidence.testRuns.map((run) => ({ ...run, commit: "2".repeat(40) })) }, "rows at a commit the probe does not name");
  assert.match(selectionProblemsBound(evidence, changed, [], head).join(), /selected but no passing or carried run/, "no worktree, no tree binding");
});

test("the PR gate rejects a claimed no-Docker carry when its live read-only probe sees Tier A", (t) => {
  const s = session(t);
  const commit = "a".repeat(40);
  const current = {
    probedCommit: commit,
    container: { dockerPresent: true, dockerReachable: true, memoryGiB: 23.4, diskGiB: 936,
      minimumMemoryGiB: 20, minimumDiskGiB: 64, command: "docker info",
      secretsSet: { CLERK_SECRET_KEY: false, NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: false, DEVOPS_CLOSEDLOOP_APP_PWD: true } },
    desktopHarness: { available: false, reason: "no supported displayless Linux Electron harness", probe: "darwin" },
  };
  const claimed = { ...current, selectedTier: null,
    container: { ...current.container, dockerPresent: false, dockerReachable: false, memoryGiB: 0 } };
  const runs = { ...SELECTED, touchFlows: [], touchFlowsReason: "server only", runs: [], e2eCapability: claimed,
    testRuns: [...SELECTED.testRuns, { path: "e2e/org-issues-list.spec.ts", status: "not-run", commit }] };
  const result = facts(s, { runs, commit, probeCapability: () => current });
  assert.match(result.prEvidenceProblems.join("\n"), /Docker runtime probe differs from the current machine/);
  const truthful = { ...runs, e2eCapability: { ...current, selectedTier: "A" } };
  assert.deepEqual(capabilityProbeProblems(truthful, s.wt, commit, () => current), []);
  assert.match(capabilityProbeProblems({ ...truthful, e2eCapability: { ...truthful.e2eCapability, probedCommit: undefined } },
    s.wt, commit, () => current).join(), /not bound to the final committed HEAD/);
  assert.match(capabilityProbeProblems({ ...truthful, e2eCapability: { ...truthful.e2eCapability,
    container: { ...current.container, secretsSet: { ...current.container.secretsSet, CLERK_SECRET_KEY: true } } } },
    s.wt, commit, () => current).join(), /identity-key presence differs/);
});

test("ISS-14225: the gate accepts a fresh probe from the host that ran the lanes when it is bound to the head's Git tree", (t) => {
  const f = makeHome("pr-facts-remote-probe-"); t.after(f.cleanup);
  const wt = path.join(f.root, "wt"); mkdirSync(wt);
  git(wt, ["init", "--quiet"], f.home); git(wt, ["commit", "--quiet", "--allow-empty", "-m", "published head"], f.home);
  const commit = git(wt, ["rev-parse", "HEAD"], f.home); const gitTree = git(wt, ["rev-parse", "HEAD^{tree}"], f.home);
  const probe = { probedCommit: "1".repeat(40), host: "heavy-slot", machineId: "a".repeat(64), gitTree, runnerWorktree: "/Users/fixture/slot", probeScript: "/opt/vibe/e2e-capability-probe.mjs",
    container: { dockerPresent: true, dockerReachable: true, memoryGiB: 23.4, diskGiB: 936, minimumMemoryGiB: 20, minimumDiskGiB: 64, command: "docker info",
      runnable: false, notRunnableReason: "CLERK_SECRET_KEY unset", secretsSet: { CLERK_SECRET_KEY: false, NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: true, DEVOPS_CLOSEDLOOP_APP_PWD: true } },
    desktopHarness: { available: false, reason: "no supported displayless Linux Electron harness", probe: "darwin" } };
  const evidence = { e2eCapability: { ...probe, selectedTier: "A" }, testRuns: [{ path: "e2e/org-issues-list.spec.ts", status: "not-run", commit }] };
  const asked = [];
  const reprobe = (answer) => (request) => { asked.push(request); return typeof answer === "function" ? answer() : structuredClone(answer); };
  assert.deepEqual(capabilityProbeProblems(evidence, wt, commit, reprobe(probe)), []);
  assert.deepEqual(asked.map((request) => request.remote?.host), ["heavy-slot"], "the recorded host is re-probed, never this machine");
  assert.equal(asked[0].remote.gitTree, gitTree);
  const sameHostname = { ...probe, host: hostname() };
  assert.deepEqual(capabilityProbeProblems({ ...evidence, e2eCapability: sameHostname }, wt, commit, reprobe(sameHostname)), []);
  assert.equal(asked.at(-1).remote?.host, hostname(), "a different machine with the same hostname still uses the remote route");
  const refused = (candidate, answer, pattern) => assert.match(capabilityProbeProblems(candidate, wt, commit, reprobe(answer)).join(), pattern);
  refused({ ...evidence, e2eCapability: { ...evidence.e2eCapability, gitTree: "2".repeat(40) } }, probe, /not bound to the final committed HEAD/);
  const { host, ...hostless } = evidence.e2eCapability;
  refused({ ...evidence, e2eCapability: hostless }, probe, /not bound to the final committed HEAD/);
  refused(evidence, { ...probe, container: { ...probe.container, dockerReachable: false } }, /Docker runtime probe differs/);
  refused(evidence, { ...probe, gitTree: "2".repeat(40) }, /incomplete/);
  refused(evidence, { ...probe, host: "other-slot" }, /incomplete/);
  refused(evidence, { ...probe, machineId: "b".repeat(64) }, /incomplete/);
  refused({ ...evidence, e2eCapability: { ...evidence.e2eCapability, machineId: undefined } }, probe, /missing a machine ID/);
  refused(evidence, () => { throw new Error("ssh refused"); }, /could not be verified/);
  asked.length = 0;
  const here = { ...evidence, e2eCapability: { ...evidence.e2eCapability, host: "local-alias", machineId: currentMachineId() } };
  assert.deepEqual(capabilityProbeProblems(here, wt, commit, reprobe({ ...probe, host: hostname(), machineId: currentMachineId(), probedCommit: commit })), []);
  assert.equal(asked[0].remote, undefined, "a probe from this machine is local even under a different SSH name");
});

test("the verifier's private shape check rejects path-only evidence and accepts exact entries", (t) => {
  const s = session(t);
  const invalid = s.file("invalid-pr-evidence.json", {
    testSelection: { codeTestsFor: { [ROUTE]: ["links.test.ts"] } },
    targetedInventory: { vitest: [TEST] }, testRuns: [],
  });
  const rejected = runNode(SCHEMA, ["--file", invalid], s.home);
  assert.equal(rejected.status, 1);
  assert.match(rejected.json.problems.join("\n"), /testSelection must be an array/);
  assert.match(rejected.json.problems.join("\n"), /targetedInventory needs exact entries/);
  const accepted = runNode(SCHEMA, ["--file", s.file("valid-pr-evidence.json", SELECTED)], s.home);
  assert.equal(accepted.status, 0, JSON.stringify(accepted.json));
  assert.deepEqual(accepted.json.problems, []);
});

test("matching failures on captured main are checked in the verifier record", (t) => {
  const commit = "a".repeat(40);
  const mainSha = "9".repeat(40);
  const red = (extra) => ({ status: "main-preexisting", mainSha, commit, ...pairedMainFailure, ...extra });
  const required = [{ path: "scripts/deploy/deploy-guards.test.ts", reason: "path gate" }];
  assert.deepEqual(selectionProblemsBound({ testSelection: [], testRuns: [red({ path: required[0].path })] }, [], required, commit), []);
  assert.match(selectionProblemsBound({ testSelection: [], testRuns: [red({ path: required[0].path, mainSha: undefined })] }, [], required, commit).join(), /selected but no passing/,
    "main-preexisting names the main it failed on");
  const lane = { name: "deploy-guards", command: "pnpm test:deploy-guards" };
  const lanes = { testSelection: [], targetedInventory: { actor: "read-only", source: "final-committed-diff", commit, laneReport: { command: "pnpm test:lanes", matches: [lane] }, entries: [], noTestsReason: "lane only" },
    testRuns: [red({ lane: lane.name, command: lane.command })], rerunCycles: [] };
  assert.deepEqual(targetedEvidenceProblems(lanes, commit), []);
  const changed = ["packages/app/list.tsx"];
  const runs = requiredLanes(changed, [], AREAS).map((name) => (name === "web-host" ? red({ lane: name, command: "control", outcome: "fails on main too" })
    : { lane: name, status: "passed", command: "control", outcome: "ok", commit }));
  assert.deepEqual(evidenceProblems({ touchFlows: [], touchFlowsReason: "none", runs }, changed, commit), []);
  assert.deepEqual(knownMainFailureProblems({ testRuns: lanes.testRuns }), []);
  assert.match(knownMainFailureProblems({ testRuns: [red({ lane: lane.name, mainFailures: [] })] }).join(), /record matching/);
});


/** Sibling publication: the repaired proof descends from QA, publication descends from base. */
for (const [name, mutate] of [
  ["Git tree mismatch", f => { f.evidence.treeEquivalentCarry.proof.gitTree = "0".repeat(40); }],
  ["source mismatch", f => { f.evidence.treeEquivalentCarry.proof.source.treeSha256 = "0".repeat(64); }],
  ["moved proof ref", f => { f.g("update-ref", f.evidence.treeEquivalentCarry.proof.ref, f.boundary); }],
  ["moved publication ref", f => { f.g("update-ref", "refs/heads/other", f.boundary); f.evidence.treeEquivalentCarry.published.ref = "refs/heads/other"; }],
  ["covered file mismatch", f => { f.evidence.treeEquivalentCarry.runs[0].coveredFiles[0].sha256 = "0".repeat(64); }],
  ["lane key mismatch", f => { f.evidence.treeEquivalentCarry.laneKey = "0".repeat(16); }],
  ["scope binding mismatch", f => { f.evidence.treeEquivalentCarry.runs[0].scopeKey = "0".repeat(16); }],
  ["incomplete receipt", f => { delete f.evidence.treeEquivalentCarry.runs[0].receipt; }],
  ["unverified commit", f => { f.evidence.treeEquivalentCarry.proof.commit = "0".repeat(40); }],
  ["altered recorded result", f => { f.evidence.treeEquivalentCarry.runs[0].result.exitCode = 9; }],
  ["altered receipt bytes", f => { writeFileSync(f.receiptFile, "{}"); }],
]) test(`tree carry refuses ${name}`, t => {
  const f = siblingCarry(t);
  assert.deepEqual(targetedEvidenceProblems(f.evidence, f.published, f.wt), [], "positive control");
  mutate(f);
  assert.notDeepEqual(targetedEvidenceProblems(f.evidence, f.published, f.wt), []);
});


/** ISS-14225: every lane ran on another host against a proof commit this clone never received; only its Git tree equals the head's. */
function remoteTreeCarry(t) {
  const f = siblingCarry(t);
  const carry = f.evidence.treeEquivalentCarry;
  const qaRef = "refs/heads/proof/qa"; f.g("update-ref", qaRef, f.boundary);
  f.g("update-ref", "-d", carry.proof.ref); f.g("update-ref", "-d", "ORIG_HEAD");
  f.g("reflog", "expire", "--expire=now", "--all"); f.g("gc", "--quiet", "--prune=now");
  assert.throws(() => f.g("cat-file", "-e", `${f.proof}^{commit}`), undefined, "the proof commit object is absent from this clone");
  const commitKind = structuredClone(f.evidence);
  carry.proof = { kind: "tree", host: "heavy-slot", proofCommit: f.proof, gitTree: carry.proof.gitTree,
    treeSha256: carry.proof.source.treeSha256, command: "ssh heavy-slot pre-pr-lanes.mjs run" };
  carry.proofs = [{ ref: qaRef, commit: f.boundary, gitTree: f.g("rev-parse", `${f.boundary}^{tree}`), source: committedSourceIdentity(f.wt, f.boundary) }];
  return { ...f, commitKind };
}

test("ISS-14225: a lane run on another host against an absent proof commit with the head's tree passes prEvidence", t => {
  const f = remoteTreeCarry(t);
  assert.match(targetedEvidenceProblems(f.commitKind, f.published, f.wt).join(), /lane results not carried/, "a commit point still needs its proof object");
  assert.deepEqual(targetedEvidenceProblems(f.evidence, f.published, f.wt), []);
  const runs = { ...f.evidence, touchFlows: [], touchFlowsReason: "fixture", runs: [], testSelection: [
    { file: "service.mjs", selector: "related", tests: [] }, { file: "service.mjs", selector: "e2e-reference", tests: [] }],
  e2eCapability: { selectedTier: null, container: { dockerPresent: false, dockerReachable: false, memoryGiB: 0, diskGiB: 0,
    minimumMemoryGiB: 20, minimumDiskGiB: 64, command: "fixture probe" }, native: { available: false, forbidden: false }, remote: { available: false } } };
  const gate = evidence => pullRequestFacts({ worktree: f.wt, base: f.base, include: new Set(["service.mjs"]), runs: evidence, commit: f.published }).prEvidenceProblems;
  assert.deepEqual(gate(runs), []);
  assert.match(gate({ ...runs, treeEquivalentCarry: f.commitKind.treeEquivalentCarry }).join(), /lane results not carried/);
  // A targeted test row at the absent proof commit carries through its inventory entry, read from this worktree.
  const targeted = structuredClone(runs); const testPath = "service.test.mjs"; const command = `node --test ${testPath}`;
  targeted.testSelection[0].tests = [testPath];
  delete targeted.targetedInventory.noTestsReason;
  targeted.targetedInventory.entries = [{ kind: "node", path: testPath, cases: ["value"], command, resultCommit: f.proof, carriedTo: f.published,
    carryReason: "ran on heavy-slot at a proof commit with the published Git tree",
    coveredFiles: targeted.treeEquivalentCarry.runs[0].coveredFiles.filter((file) => file.path === "service.mjs") }];
  targeted.testRuns.push({ path: testPath, cases: ["value"], status: "passed", commit: f.proof, command });
  assert.deepEqual(gate(targeted), []);
  targeted.targetedInventory.entries[0].coveredFiles[0].sha256 = "0".repeat(64);
  assert.match(gate(targeted).join(), /covered file hash changed/);
});

for (const [name, mutate] of [
  ["a different Git tree", f => { f.evidence.treeEquivalentCarry.proof.gitTree = f.g("rev-parse", `${f.boundary}^{tree}`); }],
  ["a different treeSha256", f => { f.evidence.treeEquivalentCarry.proof.treeSha256 = committedSourceIdentity(f.wt, f.boundary).treeSha256; }],
  ["a mismatched carry lane key", f => { f.evidence.treeEquivalentCarry.laneKey = "0".repeat(16); }],
  ["a mismatched run scope key", f => { f.evidence.treeEquivalentCarry.runs[0].scopeKey = "0".repeat(16); }],
  ["a missing host", f => { delete f.evidence.treeEquivalentCarry.proof.host; }],
  ["a missing command", f => { delete f.evidence.treeEquivalentCarry.proof.command; }],
  ["a result at another commit", f => { const e = f.evidence; e.testRuns[0].commit = e.treeEquivalentCarry.runs[0].result.commit = "1".repeat(40); }],
  ["a tree point as the publication", f => { const e = f.evidence.treeEquivalentCarry; e.published = { ...e.proof, proofCommit: f.published }; }],
]) test(`ISS-14225: a tree carry point refuses ${name}`, t => {
  const f = remoteTreeCarry(t);
  assert.deepEqual(targetedEvidenceProblems(f.evidence, f.published, f.wt), [], "positive control");
  mutate(f);
  assert.match(targetedEvidenceProblems(f.evidence, f.published, f.wt).join(), /lane results not carried/);
});




/** Actual one-sweep topology: full -> repair, publication -> two sibling proofs -> final publication. */
function multiProofCarry(t) {
  const f = makeHome("multi-proof-carry-"); t.after(f.cleanup);
  const wt = path.join(f.root, "wt"); const workflowPath = ".github/workflows/ci.yml";
  const workflow = readFileSync(new URL("../../../../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const lanes = workflowLaneDefinitions(workflow); assert.equal(lanes.length, 15);
  const worker = lanes.find(lane => lane.job === "tools-ts" && lane.matrix.tool === "vibe-workers").name;
  const nodeLanes = lanes.filter(lane => lane.job === "node-tests").map(lane => lane.name); assert.equal(nodeLanes.length, 3);
  makeCheckout({ ...f, checkout: wt, files: { [workflowPath]: workflow,
    "vibe-handoff-paths.json": JSON.stringify({ ...JSON.parse(SYMPHONY_PATH_POLICY), laneSource: { kind: "github-workflow", path: workflowPath } }),
    "node.mjs": "export const n=0;", "worker.ts": "export const w=0;", "contract.py": "value=0", "stable.txt": "stable" } });
  const g = (...args) => git(wt, args, f.home);
  const base = g("rev-parse", "HEAD");
  const snapshot = (name, parent) => { const sha = g("commit-tree", g("write-tree"), "-p", parent, "-m", name); g("update-ref", `refs/heads/proof/${name}`, sha); return sha; };
  const full = snapshot("full", base);
  writeFileSync(path.join(wt, "node.mjs"), "export const n=1;"); writeFileSync(path.join(wt, "contract.py"), "value=1"); g("add", ".");
  const repaired = snapshot("repaired", full);
  const interim = g("commit-tree", g("write-tree"), "-p", base, "-m", "intermediate publication");
  writeFileSync(path.join(wt, "node.mjs"), "export const n=2;"); writeFileSync(path.join(wt, "worker.ts"), "export const w=1;"); g("add", ".");
  const scoped = snapshot("scoped", interim);
  writeFileSync(path.join(wt, "contract.py"), "value=2"); g("add", ".");
  const final = snapshot("final", interim);
  const published = g("commit-tree", g("write-tree"), "-p", interim, "-m", "final publication"); g("reset", "--hard", published);
  const point = (commit, ref) => ({ ref, commit, gitTree: g("rev-parse", `${commit}^{tree}`), source: committedSourceIdentity(wt, commit) });
  const finalLanes = ["lint", "typecheck", "test"]; const scopedLanes = [...nodeLanes, worker];
  const stableLanes = lanes.filter(lane => ![...finalLanes, ...scopedLanes].includes(lane.name)).map(lane => lane.name); assert.equal(stableLanes.length, 8);
  const request = { lastQa: { boundary: scoped }, evidence: { screens: [] }, featureMap: { entries: [] }, graphImporters: { importers: {} },
    laneSelections: { files: { "node.mjs": nodeLanes, "worker.ts": [worker], "contract.py": finalLanes, "stable.txt": stableLanes } }, config: { docs: [] } };
  const selectionFor = (base, files) => ({ base, head: published, complete: true,
    testSelection: files.flatMap(file => ["change-tests", "e2e-reference"].map(selector => ({ file, selector, tests: [] }))) });
  request.committedSelection = [
    selectionFor(full, ["node.mjs", "worker.ts", "contract.py"]),
    selectionFor(scoped, ["contract.py"]),
    selectionFor(repaired, ["node.mjs", "worker.ts", "contract.py"]),
  ];
  const impact = qaImpact({ worktree: wt, since: scoped, ...request });
  const run = (lane, commit, status = "passed") => ({ lane: lane.name, command: lane.command, commit, status, exitCode: status === "passed" ? 0 : 1, laneKey: "9".repeat(16) });
  const history = lanes.map(lane => run(lane, full, [...nodeLanes, "test"].includes(lane.name) ? "failed" : "passed"));
  history.push(...lanes.filter(lane => [...nodeLanes, ...finalLanes].includes(lane.name)).map(lane => run(lane, repaired)));
  const records = lanes.map((lane, index) => {
    const origin = finalLanes.includes(lane.name) ? final : scopedLanes.includes(lane.name) ? scoped : full;
    const result = run(lane, origin); const input = finalLanes.includes(lane.name) ? "contract.py" : nodeLanes.includes(lane.name) ? "node.mjs" : lane.name === worker ? "worker.ts" : "stable.txt";
    const coveredFiles = [workflowPath, input].map(file => ({ path: file, sha256: createHash("sha256").update(readFileSync(path.join(wt, file))).digest("hex") }));
    const bytes = JSON.stringify({ version: 1, source: committedSourceIdentity(wt, origin), result, coveredFiles });
    const receipt = { path: `lane-${index}.json`, sha256: createHash("sha256").update(bytes).digest("hex") };
    writeFileSync(path.join(g("rev-parse", "--absolute-git-dir"), receipt.path), bytes);
    if (origin !== final) result.carryProof = committedLaneDelta(wt, request, origin, published).proof;
    return { scopeKey: impact.laneKey, result, coveredFiles, receipt };
  });
  const carry = { kind: "tree-equivalent", version: 1, proof: point(final, "refs/heads/proof/final"), published: point(published, "refs/heads/main"),
    proofs: [point(full, "refs/heads/proof/full"), point(scoped, "refs/heads/proof/scoped")], laneKey: impact.laneKey, runs: records };
  const evidence = { source: sourceIdentity(wt), testSelection: [], qaImpact: impact, qaImpactRequest: request, treeEquivalentCarry: carry,
    targetedInventory: { actor: "read-only", source: "final-committed-diff", commit: published, impactKey: impact.laneKey,
      laneReport: { source: { kind: "github-workflow", path: workflowPath, commit: published, sha256: createHash("sha256").update(workflow).digest("hex") },
        matches: lanes.map(({ name, command }) => ({ name, command })) }, entries: [], noTestsReason: "all fifteen declared workflow recipes" },
    testRuns: [...history, ...records.map(record => record.result),
      ...lanes.filter(lane => [...finalLanes, ...scopedLanes].includes(lane.name)).map(lane => run(lane, published))], rerunCycles: [] };
  return { wt, g, evidence: JSON.parse(JSON.stringify(evidence)), published, full, repaired, scoped, final, finalLanes, scopedLanes, stableLanes, nodeLanes };
}

test("multiple proof trees carry stable lanes and retain fresh results for the selected recipes", t => {
  const f = multiProofCarry(t);
  assert.throws(() => qaImpactRequest(f.wt, f.evidence.qaImpactRequest), /ancestor/);
  assert.deepEqual(targetedEvidenceProblems(f.evidence, f.published, f.wt), []);
  const origins = f.evidence.treeEquivalentCarry.runs.map(record => record.result.commit);
  assert.equal(origins.filter(commit => commit === f.full).length, 8);
  assert.equal(origins.filter(commit => commit === f.scoped).length, 4);
  assert.equal(origins.filter(commit => commit === f.final).length, 3);
});


for (const [name, mutate] of [
  ["moved older ref", f => f.g("update-ref", f.evidence.treeEquivalentCarry.proofs[0].ref, f.scoped)],
  ["wrong older Git tree", f => { f.evidence.treeEquivalentCarry.proofs[0].gitTree = "0".repeat(40); }],
  ["wrong older source tree", f => { f.evidence.treeEquivalentCarry.proofs[0].source.treeSha256 = "0".repeat(64); }],
  ["changed workflow recipe", f => { f.evidence.treeEquivalentCarry.runs[0].result.command = "echo hand-picked"; }],
  ["forged direct lane key", f => { const e=f.evidence; e.treeEquivalentCarry.laneKey=e.targetedInventory.impactKey=e.qaImpact.laneKey="0".repeat(16); }],
  ["omitted unchanged recipe", f => { f.evidence.treeEquivalentCarry.runs = f.evidence.treeEquivalentCarry.runs.filter(record => record.result.lane !== f.stableLanes[0]); }],
  ["changed covered file", f => { f.evidence.treeEquivalentCarry.runs.find(record => record.result.commit===f.full).coveredFiles[1].sha256="0".repeat(64); }],
  ["impacted sibling result", f => { const e=f.evidence; const record=e.treeEquivalentCarry.runs.find(record=>record.result.lane==="test"); e.testRuns=e.testRuns.filter(run=>run!==record.result); record.result.commit=f.scoped; e.testRuns.push(record.result); }],
  ["unbound sibling point", f => { f.evidence.treeEquivalentCarry.proofs = []; }],
  ["ordinary sibling evidence", f => { delete f.evidence.treeEquivalentCarry; }],
]) test(`multi-proof carry fails closed on ${name}`, t => {
  const f=multiProofCarry(t);
  assert.deepEqual(targetedEvidenceProblems(f.evidence,f.published,f.wt),[],"all fifteen positive control");
  mutate(f);
  assert.notDeepEqual(targetedEvidenceProblems(f.evidence,f.published,f.wt),[]);
});


test("direct sibling scope rejects an impacted older passing lane even with consistent unchanged covered hashes", t => {
  const f=multiProofCarry(t); const e=f.evidence;
  assert.deepEqual(targetedEvidenceProblems(e,f.published,f.wt),[]);
  const old=e.testRuns.find(run=>run.lane===f.nodeLanes[0]&&run.commit===f.repaired&&run.status==="passed");
  assert.ok(old, "actual earlier repair pass in fixture history");
  const record=e.treeEquivalentCarry.runs.find(item=>item.result.lane===f.nodeLanes[0]);
  record.result=structuredClone(old);
  e.treeEquivalentCarry.proofs.push({ ref:"refs/heads/proof/repaired", commit:f.repaired,
    gitTree:f.g("rev-parse",`${f.repaired}^{tree}`), source:committedSourceIdentity(f.wt,f.repaired) });
  record.coveredFiles=[".github/workflows/ci.yml","stable.txt"].map(file=>({path:file,
    sha256:createHash("sha256").update(readFileSync(path.join(f.wt,file))).digest("hex")}));
  const bytes=JSON.stringify({version:1,source:committedSourceIdentity(f.wt,f.repaired),result:record.result,coveredFiles:record.coveredFiles});
  writeFileSync(path.join(f.g("rev-parse","--absolute-git-dir"),record.receipt.path),bytes);
  record.receipt.sha256=createHash("sha256").update(bytes).digest("hex");
  record.result.carryProof = committedLaneDelta(f.wt, e.qaImpactRequest, f.repaired, f.published).proof;
  const recorded = e.testRuns.find(run => run.commit === f.repaired && run.lane === f.nodeLanes[0]);
  recorded.carryProof = record.result.carryProof;
  assert.match(targetedEvidenceProblems(e,f.published,f.wt).join(),/committed delta selects this lane/);
});

/** A checkout whose origin remote is `origin`, for the session-repository cases. */
function sessionCheckout(fixture, origin) {
  const worktree = path.join(fixture.root, `checkout-${Math.random().toString(36).slice(2)}`);
  mkdirSync(worktree);
  git(worktree, ["init", "--quiet"], fixture.home);
  if (origin) git(worktree, ["remote", "add", "origin", origin], fixture.home);
  return worktree;
}

test("a malformed SCP-style GitHub origin is shown as Git reports it", (t) => {
  const fixture = makeHome("pr-overlap-scp-");
  t.after(fixture.cleanup);
  const origin = "git@github.com:example-workspace";
  const checkout = sessionCheckout(fixture, origin);
  // Keep this malformed origin literal even when the runner rewrites GitHub URLs.
  git(checkout, ["config", `url.${origin}.insteadOf`, origin], fixture.home);
  assert.throws(() => sessionRepository(checkout), {
    message: "the worktree's origin remote (" + origin + ") is not a github.com repository, so its open pull requests cannot be listed",
  });
});

test("collision facts list the open pull requests of the session's own repository, never a fixed one", (t) => {
  const fixture = makeHome("pr-overlap-repo-");
  t.after(fixture.cleanup);
  assert.equal(sessionRepository(sessionCheckout(fixture, "https://github.com/closedloop-ai/claude-plugins.git")), "closedloop-ai/claude-plugins");
  assert.equal(sessionRepository(sessionCheckout(fixture, "git@github.com:acme/LocalFork.git")), "acme/LocalFork");
  for (const origin of ["/srv/git/LocalFork.git", undefined]) {
    assert.throws(() => sessionRepository(sessionCheckout(fixture, origin)), /is not a github\.com repository, so its open pull requests cannot be listed/);
  }
  const rewritten = sessionCheckout(fixture, "git@my-alias:example-workspace/service-a.git");
  git(rewritten, ["config", "url.https://github.com/.insteadOf", "git@my-alias:"], fixture.home);
  assert.equal(sessionRepository(rewritten), "example-workspace/service-a");
  const bitbucket = sessionCheckout(fixture, "git@ssh.bitbucket.org:example-workspace/service-a.git");
  assert.equal(sessionRepository(bitbucket), "example-workspace/service-a");
  const bin = path.join(fixture.root, "bin");
  mkdirSync(bin);
  const asked = path.join(fixture.root, "asked");
  writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$@" >> ${JSON.stringify(asked)}\nprintf '%s\\n' '[]'\n`);
  chmodSync(path.join(bin, "gh"), 0o700);
  const worktree = sessionCheckout(fixture, "git@github.com:closedloop-ai/claude-plugins.git");
  const code = `import { loadOpenPrs } from ${JSON.stringify(new URL("./pr-facts.mjs", import.meta.url).href)}; console.log(JSON.stringify(loadOpenPrs(${JSON.stringify(worktree)})));`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: fixture.root, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(child.status, 0, child.stderr);
  assert.match(readFileSync(asked, "utf8"), /^pr list --repo closedloop-ai\/claude-plugins --state open/m);
});

test("the inventory reads the cited targeted-tests ruling from the rulings file or ticket", (t) => {
  const s = session(t);
  git(s.wt, ["add", "-A"], s.home);
  git(s.wt, ["commit", "--quiet", "-m", "checked fixture"], s.home);
  const commit = git(s.wt, ["rev-parse", "HEAD"], s.home);
  const other = "packages/api/src/other.test.ts";
  const ruled = { path: other, command: `vitest run ${other}`, status: "not-run", ruling: RULING_ID, reason: "left to CI under the ruling", commit };
  const evidence = (source) => ({ ...SELECTED, source: sourceIdentity(s.wt), targetedTestsRuling: { id: RULING_ID, source },
    testSelection: SELECTED.testSelection.map((entry) => (entry.selector === "change-tests" ? { ...entry, tests: [TEST, other] } : entry)),
    targetedInventory: { ...SELECTED.targetedInventory, commit },
    testRuns: [...SELECTED.testRuns.map(run => ({ ...run, commit })), ruled] });
  const prs = s.file("prs.json", PRS);
  const run = (source, extra) => runNode(INVENTORY, ["--worktree", s.wt, "--phase", "pull-request", "--prs-json", prs,
    "--body", s.file("body.md", COMPLETE_BODY), "--runs", s.file("runs.json", { touchFlows: [], touchFlowsReason: "server only", runs: [], ...evidence(source) }),
    "--commit", commit, ...extra], s.home);
  const unread = run("rulings", ["--ticket", s.file("ticket.md", TICKET_TEXT)]);
  assert.equal(unread.json.blocking.prEvidence, false);
  assert.match(unread.json.prEvidenceProblems.join("\n"), /pass the rulings file with --rulings/);
  assert.match(unread.json.prEvidenceProblems.join("\n"), new RegExp(`${other}: selected but no passing`));
  const fromRulings = run("rulings", ["--ticket", s.file("ticket.md", TICKET_TEXT), "--rulings", s.file("rulings.md", RULINGS)]);
  assert.equal(fromRulings.json.blocking.prEvidence, true, JSON.stringify(fromRulings.json.prEvidenceProblems));
  const fromTicket = run("ticket", ["--ticket", s.file("ticket.md", `${TICKET_TEXT}${TICKET}`)]);
  assert.equal(fromTicket.json.blocking.prEvidence, true, JSON.stringify(fromTicket.json.prEvidenceProblems));
  const comment = (extra, source = "rulings") => spawnSync(process.execPath, [path.join(HERE, "pr-evidence-comment.mjs"), "--worktree", s.wt,
    "--evidence", s.file("comment-runs.json", { touchFlows: [], touchFlowsReason: "server only", runs: [], ...evidence(source) }),
    "--output", path.join(s.root, "comment.md"), ...extra], { encoding: "utf8", env: gitEnv(s.home) });
  assert.match(comment([]).stderr, /pass the rulings file with --rulings/, "the comment CLI refuses a citation it cannot read");
  const rendered = comment(["--rulings", s.file("rulings.md", RULINGS)]);
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.match(readFileSync(path.join(s.root, "comment.md"), "utf8"), new RegExp(`Not run under targeted-tests ruling ${RULING_ID} \\(rulings\\): \`${other}\``));
  const fromTicketComment = comment(["--ticket", s.file("ticket.md", `${TICKET_TEXT}${TICKET}`)], "ticket");
  assert.equal(fromTicketComment.status, 0, fromTicketComment.stderr);
  assert.match(readFileSync(path.join(s.root, "comment.md"), "utf8"), new RegExp(`Not run under targeted-tests ruling ${RULING_ID} \\(ticket\\): \`${other}\``));
});

test("the session's own pull request is never its overlap when the branch pushes under another name", t => {
  const { root, home, cleanup } = makeHome('own-pr-overlap-');
  t.after(cleanup);
  const wt = path.join(root, 'repo');
  mkdirSync(wt);
  writeFileSync(path.join(wt, 'a.ts'), 'export const a = 1;\n');
  git(wt, ['init', '--quiet', '--initial-branch=vibe/local'], home);
  git(wt, ['add', '.'], home);
  git(wt, ['commit', '--quiet', '-m', 'base'], home);
  git(wt, ['config', 'branch.vibe/local.remote', 'origin'], home);
  git(wt, ['config', 'branch.vibe/local.merge', 'refs/heads/vibe/local-2'], home);
  const prs = [
    { number: 438, title: 'own', headRefName: 'vibe/local-2', files: ['a.ts'] },
    { number: 437, title: 'other', headRefName: 'vibe/other', files: ['a.ts'] },
  ];
  const overlap = computeOverlap({ worktree: wt, changed: ['a.ts'], prs, ownBranch: 'vibe/local' });
  assert.deepEqual(overlap.map((pr) => pr.number), [437]);
});

test("the publication body does not repeat private frozen-story citations", () => {
  const disclosures = ["Frozen story moved: `composites-row--default` (ISS-1 AC-1).", "Frozen story retired: `composites-cell--default` (ISS-1 AC-2)."];
  const facts = { overlap: [], assertionChanges: [], contractChanges: [], refusals: [], asks: [],
    frozenStoryMoves: [{ disclosures: [disclosures[0]] }, { disclosures: [disclosures[1]] }] };
  const missing = (body) => bodyProblems(body, facts, [], "main").filter((problem) => problem.includes("Frozen story"));
  assert.deepEqual(missing("Moves the Row story.\n"), []);
});
