import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { sourceIdentity } from "../../../lib/vibe/scripts/tested-head.mjs";
import { lanesTouchedSince } from "./pre-pr-lanes.mjs";
import { bindProvider, desktopHarnessFixture, git, makeHome, passingPnpmPath, witnessArgs } from "./test-fixtures.mjs";

// A suite run from a launched reviewer or verifier must not hand that role to the scripts it spawns.
delete process.env.VIBE_LAUNCHED_AGENT;

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "pre-pr-lanes.mjs");
const UNIT = "pnpm --filter @repo/api test";
const LINT = "pnpm lint";
const REPORT = `IN THE TURBO GRAPH: 2 lanes\n    ${UNIT}\n    ${LINT}\n`;

function fixture(t) {
  const { root, home, cleanup } = makeHome("vibe-lanes-unaffected-");
  t.after(cleanup);
  const worktree = path.join(root, "wt");
  git(root, ["init", "--quiet", "--initial-branch=main", worktree], home);
  const commit = (message, files) => {
    for (const [file, text] of Object.entries(files)) {
      mkdirpSync(path.dirname(path.join(worktree, file)));
      writeFileSync(path.join(worktree, file), text);
    }
    git(worktree, ["add", "-A"], home);
    git(worktree, ["commit", "--quiet", "-m", message], home);
    return git(worktree, ["rev-parse", "HEAD"], home).trim();
  };
  const report = path.join(root, "lanes.txt");
  writeFileSync(report, REPORT);
  const env = desktopHarnessFixture(root, { ...process.env, HOME: home, PATH: passingPnpmPath(root) });
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env });
  // AC-5: a recorded pass needs its run's witness, so each pass is witnessed first.
  const pass = (head, lane) => run("record", "--worktree", worktree, "--head", head, "--command", lane, "--result", "pass", "--report", report, ...witnessArgs(run, worktree, head, lane));
  const request = (boundary, files) => {
    const file = path.join(root, "impact.json");
    const head = git(worktree, ["rev-parse", "HEAD"], home).trim();
    const changed = git(worktree, ["diff", "--name-only", boundary, head], home).trim().split("\n").filter(Boolean);
    const testSelection = changed.flatMap(file => ["change-tests", "e2e-reference"].map(selector => ({ file, selector, tests: [] })));
    writeFileSync(file, JSON.stringify({ lastQa: { boundary }, evidence: { screens: [] }, laneSelections: { files },
      committedSelection: { base: boundary, head, complete: true, testSelection } }));
    return file;
  };
  return { root, home, worktree, commit, report, run, pass, request, env };
}

function mkdirpSync(dir) {
  spawnSync("mkdir", ["-p", dir]);
}

test("the real check builds a committed carry from the repository selector and a saved graph turn", t => {
  const { root, home, worktree, commit, report, run, pass, env } = fixture(t);
  const first = commit("source and repository selector", {
    "src/feature.ts": "export const value = 1;\n",
    "checks/lint.test.ts": "export {};\n",
    "checks/cost.integration.test.ts": "import '../src/feature';\n",
    "scripts/lint/affected-test-lanes.ts": "export async function loadOutOfGraphLanes() { return []; }",
    "scripts/lint/packaged-lanes.ts": "export function workspacePackageDirectories() { return new Map(); }",
    "scripts/lint/report-test-lanes.ts": `
      export function probeInGraphPackages() { return []; }
      export function laneReportFor(input) { return input; }
      export function uncoveredPaths() { return []; }
      export function formatLaneReport(row) {
        if (row.changedPaths.length !== 1) throw new Error("needs an exact path");
        return row.changedPaths[0].endsWith(".integration.test.ts")
          ? "    ${UNIT}\\n" : "    pnpm lint\\n";
      }`,
  });
  git(worktree, ["remote", "add", "origin", "https://github.com/fixture/widgets.git"], home);
  for (const lane of [UNIT, LINT]) assert.equal(pass(first, lane).status, 0);
  const head = commit("small final change", { "src/feature.ts": "export const value = 2;\n" });
  const request = path.join(root, "request.json");
  const launcher = path.join(root, "launcher.json");
  const trace = path.join(root, "trace.jsonl");
  writeFileSync(request, JSON.stringify({ lastQa: { boundary: first }, evidence: { screens: [] } }));
  writeFileSync(launcher, JSON.stringify({ runtime: "claude", status: "DONE", sessionId: "saved",
    source: sourceIdentity(worktree, head), tracePath: trace }));
  const checkArgs = ["check", "--worktree", worktree, "--report", report, "--reuse-unaffected", request];
  const unbound = run(...checkArgs);
  assert.match(unbound.stdout, /does not name a graph selector for src\/feature\.ts/);
  assert.doesNotMatch(unbound.stdout, /^CACHED-LANE/m);
  writeFileSync(path.join(root, "bin", "pnpm"), '#!/bin/sh\nif [ "$1" = exec ] && [ "$2" = node ] && [ "$3" = --import ] && [ "$4" = tsx/esm ]; then\n  shift 4\n  exec node "$@"\nfi\nexit 0\n');
  const bound = { ...env, ...bindProvider(home) };
  const check = (...extra) => spawnSync(process.execPath, [SCRIPT, ...checkArgs, ...extra], { encoding: "utf8", env: bound });
  const missing = check();
  assert.match(missing.stdout, /code_tests_for_changes\(\{"repo":"fixture\/widgets","files":\["src\/feature\.ts"\]\}\)/);
  assert.doesNotMatch(missing.stdout, /^CACHED-LANE/m);
  const saveGraph = (files, candidates, rows = ["checks/lint.test.ts"]) => writeFileSync(trace, JSON.stringify({ message: { content: [
    { type: "tool_use", id: "exact", name: "mcp__fixture_graph__code_tests_for_changes", input: { repo: "fixture/widgets", files } },
    { type: "tool_result", tool_use_id: "exact", content: JSON.stringify({
      repo: "fixture/widgets", mode: "SELECTED", selected: [], tier1: { candidates_total: candidates, rows },
    }) },
  ] } }) + "\n");
  for (const [files, candidates] of [[["src/feature.ts"], 2], [["src/another.ts"], 1]]) {
    saveGraph(files, candidates);
    assert.doesNotMatch(check("--graph-launcher-result", launcher).stdout, /^CACHED-LANE/m);
  }
  saveGraph(["src/feature.ts"], 1);
  const carried = check("--graph-launcher-result", launcher);
  assert.match(carried.stdout, /^CACHED-LANE pnpm --filter @repo\/api test /m);
  assert.match(carried.stdout, /^MISSING-LANE pnpm lint:/m);
  const records = JSON.parse(readFileSync(path.join(worktree, ".git", "vibe-lane-results.json"), "utf8"));
  const proof = records.find(row => row.head === head && row.command === UNIT && row.result === "cached")?.carryProof;
  assert.deepEqual(proof.selection.lanes, [LINT]);
  assert.deepEqual(proof.selection.tests, ["checks/lint.test.ts"]);
  assert.equal(proof.selection.graph.graphEvidence.toolCallId, "exact");
  assert.match(check().stdout, /^CACHED-LANE pnpm --filter @repo\/api test /m);
  saveGraph(["src/another.ts"], 1);
  assert.doesNotMatch(check("--graph-launcher-result", launcher).stdout, /^CACHED-LANE/m);

  saveGraph(["src/feature.ts"], 1, ["checks/cost.integration.test.ts"]);
  const withIntegration = check("--graph-launcher-result", launcher);
  assert.match(withIntegration.stdout, /^MISSING-LANE pnpm --filter @repo\/api test:/m);
  assert.doesNotMatch(withIntegration.stdout, /^CACHED-LANE pnpm --filter @repo\/api test/m);
});

test("a lane the changes since an earlier fresh pass do not touch is reused as cached, never as a pass", (t) => {
  const { worktree, commit, report, run, pass, request } = fixture(t);
  const first = commit("base", { "README.md": "docs\n", "apps/api/a.ts": "export const a = 1;\n", "apps/web/b.ts": "export const b = 1;\n" });
  for (const lane of [UNIT, LINT]) assert.equal(pass(first, lane).status, 0);
  commit("docs only", { "README.md": "more docs\n" });
  const selections = { "README.md": [LINT], "apps/api/a.ts": [UNIT], "apps/web/b.ts": [LINT] };

  const off = run("check", "--worktree", worktree, "--report", report);
  assert.equal(off.status, 1, "off by default: a new tree has no record");
  assert.match(off.stdout, /^MISSING-LANE /m);

  const reused = run("check", "--worktree", worktree, "--report", report, "--reuse-unaffected", request(first, selections));
  assert.equal(reused.status, 1, reused.stdout + reused.stderr);
  assert.equal([...reused.stdout.matchAll(/^CACHED-LANE /gm)].length, 1, "the repository selected lint for this file");
  assert.match(reused.stdout, /not a fresh run/);
  const records = JSON.parse(readFileSync(path.join(git(worktree, ["rev-parse", "--absolute-git-dir"], "").trim() || "", "vibe-lane-results.json"), "utf8"));
  const cached = records.filter((record) => record.unaffectedSince);
  assert.deepEqual(cached.map((record) => record.result), ["cached"]);
  assert.deepEqual(cached[0].carryProof.files, ["README.md"]);
  assert.deepEqual(cached[0].carryProof.selection.lanes, [LINT]);
  assert.ok(cached.every((record) => record.unaffectedSince === first && record.reusedFrom.head === first));
  assert.equal(run("check", "--worktree", worktree, "--report", report, "--reuse-unaffected", request(first, selections)).status, 1, "idempotent on a second check");
});

test("a lane a changed file names is not reused, and neither is any lane when a changed file names none", (t) => {
  const { worktree, commit, report, run, pass, request } = fixture(t);
  const first = commit("base", { "README.md": "docs\n", "apps/api/a.ts": "export const a = 1;\n", "apps/web/b.ts": "export const b = 1;\n" });
  for (const lane of [UNIT, LINT]) pass(first, lane);
  commit("api change", { "apps/api/a.ts": "export const a = 2;\n" });
  const selections = { "README.md": [LINT], "apps/api/a.ts": [UNIT], "apps/web/b.ts": [LINT] };
  const partial = run("check", "--worktree", worktree, "--report", report, "--reuse-unaffected", request(first, selections));
  assert.equal(partial.status, 1);
  assert.match(partial.stdout, new RegExp(`^MISSING-LANE ${UNIT.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}`, "m"));
  assert.match(partial.stdout, new RegExp(`^CACHED-LANE ${LINT}`, "m"));
});

test("only a pass recorded at the boundary commit is reused, not one recorded at another head", (t) => {
  const { worktree, commit, report, run, pass, request } = fixture(t);
  const first = commit("base", { "README.md": "docs\n", "apps/api/a.ts": "export const a = 1;\n" });
  const second = commit("docs", { "README.md": "docs 2\n" });
  const selections = { "README.md": [LINT], "apps/api/a.ts": [UNIT] };
  for (const lane of [UNIT, LINT]) pass(second, lane);
  commit("docs 3", { "README.md": "docs 3\n" });
  const atOtherHead = run("check", "--worktree", worktree, "--report", report, "--reuse-unaffected", request(first, selections));
  assert.equal(atOtherHead.status, 1, "the pass was at the second commit, not the boundary");
  const atBoundary = run("check", "--worktree", worktree, "--report", report, "--reuse-unaffected", request(second, selections));
  assert.match(atBoundary.stdout, /^CACHED-LANE pnpm --filter @repo\/api test/m);
});

test("lanesTouchedSince: outcome None touches nothing, a changed file without a lane entry proves nothing", () => {
  assert.deepEqual([...lanesTouchedSince({ laneSelections: {} }, { outcome: "None", changedFiles: ["README.md"] })], []);
  assert.deepEqual([...lanesTouchedSince({ laneSelections: { files: { "a.ts": [UNIT], "b.ts": [LINT, UNIT] } } }, { outcome: "Lanes only", changedFiles: ["a.ts", "b.ts"] })].sort(), [LINT, UNIT].sort());
  assert.equal(lanesTouchedSince({ laneSelections: { "a.ts": [UNIT] } }, { outcome: "Lanes only", changedFiles: ["a.ts", "c.tsx"] }), null);
  assert.equal(lanesTouchedSince({ laneSelections: { "a.ts": [] } }, { outcome: "Visual QA", changedFiles: ["a.ts"] }), null);
});

test("ISS-15232 an unaffected lane carries its known failure only while the verified main commit stays the same", t => {
  const { root, home, worktree, commit, report, run, request } = fixture(t);
  writeFileSync(report, `IN THE TURBO GRAPH: 1 lane\n    ${UNIT}\n`);
  const main = commit("main", { "README.md": "original docs\n", "apps/api/a.ts": "export const a = 1;\n" });
  const tracking = "refs/remotes/origin/trunk";
  git(worktree, ["update-ref", tracking, main], home);
  git(worktree, ["symbolic-ref", "refs/remotes/origin/HEAD", tracking], home);
  const first = commit("reviewed source", { "apps/api/a.ts": "export const a = 2;\n" });
  git(worktree, ["update-ref", "refs/remotes/origin/stack-parent", first], home);
  git(worktree, ["config", "vibe.baseRef", "stack-parent"], home);
  const failure = { id: "existing failure", assertion: "expected 2 to equal 1" };
  const failures = path.join(root, "failures.json");
  writeFileSync(failures, JSON.stringify({ branch: [failure], main: [failure] }));
  const mark = run("record", "--worktree", worktree, "--head", first, "--command", UNIT,
    "--result", "main-preexisting", "--report", report, "--main-sha", main, "--failures", failures);
  assert.equal(mark.status, 0, mark.stdout + mark.stderr);

  const current = commit("docs only", { "README.md": "new docs\n" });
  const reuse = request(first, { "apps/api/a.ts": [UNIT], "README.md": [LINT] });
  const check = () => run("check", "--worktree", worktree, "--report", report, "--reuse-unaffected", reuse);
  let result = check();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /MAIN-PREEXISTING-LANE .*reused from .*captured main/);

  git(worktree, ["update-ref", tracking, first], home);
  assert.match(check().stdout, /^MISSING-LANE /m, "a new main SHA needs fresh evidence");
  git(worktree, ["update-ref", tracking, main], home);
  commit("changed lane", { "apps/api/a.ts": "export const a = 3;\n" });
  assert.match(check().stdout, /^MISSING-LANE /m, "a delta reaching this lane needs fresh evidence");
  git(worktree, ["reset", "--hard", current], home);
  const latest = run("record", "--worktree", worktree, "--head", current, "--command", UNIT,
    "--result", "fail", "--report", report);
  assert.match(latest.stdout, /recorded fail/);
  result = check();
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /^MISSING-LANE /m, "a current failure takes priority over an older known failure");
});

test("an amend keeps the lanes the amended delta does not reach, and a dirty tree keeps none", (t) => {
  const { home, worktree, commit, report, run, pass, request } = fixture(t);
  const first = commit("base", { "CHANGELOG.md": "- one\n", "apps/api/a.ts": "export const a = 1;\n", "apps/web/b.ts": "export const b = 1;\n" });
  for (const lane of [UNIT, LINT]) assert.equal(pass(first, lane).status, 0);
  const selections = { "CHANGELOG.md": [LINT], "apps/api/a.ts": [UNIT], "apps/web/b.ts": [LINT] };
  const amend = (file, text) => {
    writeFileSync(path.join(worktree, file), text);
    git(worktree, ["commit", "--quiet", "--all", "--amend", "--no-edit"], home);
  };
  amend("CHANGELOG.md", "- one\n- two\n");
  const changelog = run("check", "--worktree", worktree, "--report", report, "--reuse-unaffected", request(first, selections));
  assert.equal(changelog.status, 1, changelog.stdout + changelog.stderr);
  assert.equal([...changelog.stdout.matchAll(/^CACHED-LANE /gm)].length, 1, "the repository selected lint for this file");
  amend("apps/web/b.ts", "export const b = 2;\n");
  const code = run("check", "--worktree", worktree, "--report", report, "--reuse-unaffected", request(first, selections));
  assert.equal(code.status, 1, code.stdout + code.stderr);
  assert.match(code.stdout, new RegExp(`^CACHED-LANE ${UNIT.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")}`, "m"));
  assert.match(code.stdout, new RegExp(`^MISSING-LANE ${LINT}`, "m"));
  writeFileSync(path.join(worktree, "apps/api/a.ts"), "export const a = 2;\n");
  const dirty = run("check", "--worktree", worktree, "--report", report, "--reuse-unaffected", request(first, selections));
  assert.doesNotMatch(dirty.stdout, /^CACHED-LANE /m, "uncommitted inputs are outside a direct delta, so nothing is carried");
});

const escaped = (text) => text.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&");

test("AC-14 AC-15 a test-file-only fix after review reports the reused lanes as cached and asks only for the affected lanes and roles", (t) => {
  const { worktree, commit, report, run, pass, request } = fixture(t);
  const first = commit("reviewed", { "apps/api/a.ts": "export const a = 1;\n", "apps/api/a.test.ts": "test('a', () => {});\n", "apps/web/b.ts": "export const b = 1;\n" });
  for (const lane of [UNIT, LINT]) assert.equal(pass(first, lane).status, 0);
  commit("test fix", { "apps/api/a.test.ts": "test('a', () => { expect(1).toBe(1); });\n" });
  const evidence = request(first, { "apps/api/a.ts": [UNIT], "apps/api/a.test.ts": [UNIT], "apps/web/b.ts": [LINT] });
  writeFileSync(evidence, JSON.stringify({ ...JSON.parse(readFileSync(evidence, "utf8")),
    graphImporters: { importers: [{ file: "apps/api/a.test.ts", importers: [] }] } }));
  const plan = run("check", "--worktree", worktree, "--report", report, "--reuse-unaffected", evidence);
  assert.equal(plan.status, 1, plan.stdout + plan.stderr);
  assert.match(plan.stdout, new RegExp(`^CACHED-LANE ${escaped(LINT)} \\(reused from ${first.slice(0, 12)}: nothing changed since touches this lane; not a fresh run\\)$`, "m"));
  assert.deepEqual([...plan.stdout.matchAll(/^MISSING-LANE (.*?): /gm)].map((match) => match[1]), [UNIT], "only the lane the test file selects runs again");
  assert.match(plan.stdout, new RegExp(`^REVIEW-ROLES vibe-guardrails-reviewer, vibe-adversarial-reviewer, vibe-verify-worker \\(the delta since ${first.slice(0, 12)} affects these; earlier clean reviews still hold for vibe-storybook-decomposer\\)$`, "m"));
  assert.match(plan.stdout, /pre-pr lanes: 2 lanes, 1 missing, 1 cached/);
});

test("AC-15 a change outside any lane's selections still reruns every lane and every reviewer role", (t) => {
  const { worktree, commit, report, run, request, pass } = fixture(t);
  const first = commit("reviewed", { "apps/api/a.ts": "export const a = 1;\n", "apps/web/b.ts": "export const b = 1;\n" });
  for (const lane of [UNIT, LINT]) assert.equal(pass(first, lane).status, 0);
  commit("outside", { "apps/other/c.ts": "export const c = 1;\n" });
  const plan = run("check", "--worktree", worktree, "--report", report, "--reuse-unaffected", request(first, { "apps/api/a.ts": [UNIT], "apps/web/b.ts": [LINT] }));
  assert.equal(plan.status, 1, plan.stdout + plan.stderr);
  assert.deepEqual([...plan.stdout.matchAll(/^MISSING-LANE (.*?): /gm)].map((match) => match[1]), [UNIT, LINT]);
  assert.doesNotMatch(plan.stdout, /^CACHED-LANE /m);
  assert.match(plan.stdout, /^REUSE-NONE \(repository lane selector did not classify apps\/other\/c\.ts\): every lane and every reviewer role runs again$/m);
  assert.match(plan.stdout, /^REVIEW-ROLES vibe-guardrails-reviewer, vibe-adversarial-reviewer, vibe-storybook-decomposer, vibe-verify-worker \(.*no earlier review still holds\)$/m);
});

test("AC-18 a lane recorded again after check --reuse-unaffected reused it carries rerunOf with the boundary it was reused from", (t) => {
  const { worktree, commit, report, run, request, pass } = fixture(t);
  const first = commit("reviewed", { "apps/api/a.ts": "export const a = 1;\n", "apps/web/b.ts": "export const b = 1;\n" });
  for (const lane of [UNIT, LINT]) assert.equal(pass(first, lane).status, 0);
  const second = commit("api fix", { "apps/api/a.ts": "export const a = 2;\n" });
  assert.equal(run("check", "--worktree", worktree, "--report", report, "--reuse-unaffected", request(first, { "apps/api/a.ts": [UNIT], "apps/web/b.ts": [LINT] })).status, 1);
  const records = () => JSON.parse(readFileSync(path.join(worktree, ".git", "vibe-lane-results.json"), "utf8")).filter((record) => record.head === second);
  assert.deepEqual(records().map((record) => [record.command, record.result]), [[LINT, "cached"]]);
  for (const lane of [UNIT, LINT]) assert.equal(pass(second, lane).status, 0);
  const byLane = Object.fromEntries(records().map((record) => [record.command, record]));
  assert.deepEqual(byLane[LINT].rerunOf, { reusedFrom: first }, "the reused lane ran again");
  assert.equal(byLane[LINT].result, "pass");
  assert.equal(byLane[UNIT].rerunOf, undefined, "a lane the delta touches is not a rerun");
});
