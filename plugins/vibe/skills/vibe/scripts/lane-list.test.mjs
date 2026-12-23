import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { groupLanes, LaneState, laneState, uncoveredCiChecks } from "./lane-list.mjs";
import { git, makeHome } from "./test-fixtures.mjs";

const SCRIPT = fileURLToPath(new URL("./pre-pr-lanes.mjs", import.meta.url));
const PASS = "node -e \"process.exit(0)\"";
const FAIL = "node -e \"process.exit(1)\"";

/** A workspace with a `web` package, a pull request workflow, and a committed change to one web source and its test. */
function laneRepo(t, reportLanes) {
  const { root, home, cleanup } = makeHome("vibe-lane-list-");
  t.after(cleanup);
  const worktree = path.join(root, "app");
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(worktree, file)), { recursive: true });
    writeFileSync(path.join(worktree, file), text);
  };
  const commit = (message) => {
    git(worktree, ["add", "."], home);
    git(worktree, ["commit", "--quiet", "-m", message], home);
    return git(worktree, ["rev-parse", "HEAD"], home);
  };
  mkdirSync(worktree, { recursive: true });
  git(worktree, ["init", "--quiet", "-b", "main"], home);
  write("package.json", JSON.stringify({ name: "root", scripts: { "check:all": "pnpm check:style && pnpm check:types",
    "check:style": "node style.js", "check:types": "node types.js", "check:line-growth": "node growth.js" } }));
  write("pnpm-workspace.yaml", "packages: ['packages/*']\n");
  write("turbo.json", "{\"tasks\":{\"test\":{}}}");
  write("packages/web/package.json", JSON.stringify({ name: "web", scripts: { test: "vitest run" } }));
  write("packages/web/src/list.ts", "export const list = 1;\n");
  write("packages/web/src/list.test.ts", "import { readFileSync } from \"node:fs\";\nreadFileSync(\"packages/web/src/list.ts\");\n");
  write(".github/workflows/pr.yml", `on: pull_request
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm install --frozen-lockfile
      - run: pnpm check:style
      - run: pnpm check:line-growth
  test:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm --filter web test
  publish:
    runs-on: ubuntu-latest
    steps:
      - run: |
          if [ -f x ]; then echo "$X"; fi
`);
  const base = commit("base");
  git(worktree, ["update-ref", "refs/remotes/origin/main", base], home);
  write("packages/web/src/list.ts", "export const list = 2;\n");
  const head = commit("change");
  const report = path.join(root, "lanes.txt");
  writeFileSync(report, reportLanes.map((lane) => `    ${lane}\n`).join(""));
  const env = { ...process.env, HOME: home };
  for (const key of ["VIBE_LAUNCHED_AGENT", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"]) delete env[key];
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: worktree, env, encoding: "utf8", timeout: 30_000 });
  return { worktree, home, head, report, commit, write, run, records: path.join(worktree, ".git", "vibe-lane-results.json"),
    list: () => run("list", "--worktree", worktree, "--report", report),
    lane: (command, at = head) => run("run", "--worktree", worktree, "--head", at, "--command", command, "--report", report) };
}

test("ISS-16226 AC-61 the list marks each selected lane passed, reused, failed or not run with the reason", (t) => {
  const r = laneRepo(t, [PASS, FAIL, "pnpm check:all"]);
  assert.equal(r.lane(PASS).status, 0);
  assert.notEqual(r.lane(FAIL).status, 0);
  const listed = r.list();
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, new RegExp(`^## Lanes for \`${r.head.slice(0, 12)}\``));
  assert.match(listed.stdout, /^- Passed on this commit: `node -e "process\.exit\(0\)"`$/m);
  assert.match(listed.stdout, /^- Failed: `node -e "process\.exit\(1\)"`$/m);
  // The brief named neither of these, so no run exists; the list still names them.
  assert.match(listed.stdout, /^- Not run \(no run recorded for this commit\): .*`check:all`.*`web#test`/m);

  r.write("notes.txt", "later\n");
  r.commit("later change");
  assert.match(r.list().stdout, new RegExp(`^- Not run \\(last passed on ${r.head.slice(0, 12)}, not run since\\): \`node -e "process\\.exit\\(0\\)"\``, "m"));
});

test("ISS-16226 AC-61 every recorded outcome has a plain state and reason", () => {
  const head = "a".repeat(40);
  const state = (record, more) => laneState("x", { head, treeSha256: "t", records: [{ command: "x", head, source: { treeSha256: "t" }, ...record }], ...more });
  assert.deepEqual(state({ result: "cached", reusedFrom: { head: "b".repeat(40) } }), { state: LaneState.Reused, reason: `from ${"b".repeat(12)}` });
  assert.deepEqual(state({ result: "pass", head: "b".repeat(40) }), { state: LaneState.Reused, reason: `from ${"b".repeat(12)}, same content` });
  assert.deepEqual(state({ result: "not-run", reason: "outside the ruled set" }), { state: LaneState.NotRun, reason: "outside the ruled set" });
  assert.equal(state({ result: "interrupted" }).state, LaneState.NotRun);
  assert.equal(state({ result: "main-preexisting", mainSha: "c".repeat(40) }).state, LaneState.Failed);
  assert.equal(state({ result: "pass", targeted: ["a.spec.ts"] }).state, LaneState.NotRun, "a targeted run is not the whole lane");
  assert.deepEqual(state({ result: "pass" }, { problemOf: () => "its log changed" }), { state: LaneState.NotRun, reason: "its recorded pass could not be confirmed: its log changed" });
  assert.deepEqual(laneState("x", { head, treeSha256: "t", records: [], limitation: "no harness here" }), { state: LaneState.NotRun, reason: "no harness here" });
});

test("ISS-16226 AC-62 the list groups single tests under their lane and names CI checks no lane covers", (t) => {
  const r = laneRepo(t, ["pnpm check:all", "pnpm --filter web test"]);
  const { stdout } = r.list();
  assert.match(stdout, /`web#test` \(also runs 1 selected single test: 1 not run\)/);
  assert.doesNotMatch(stdout, /list\.test\.ts/, "a single test its lane already runs is not listed again");
  assert.equal(stdout.match(/web#test/g).length, 1, "the package lane and its report line are one lane");
  const checks = stdout.slice(stdout.indexOf("CI checks this change can trigger that no listed lane covers"));
  assert.match(checks, /^- pr\.yml lint: `check:line-growth`$/m, "check:all already runs check:style, and an install is no check");
  assert.match(checks, /^Note: 1 other triggered CI job has no single check command to name\.$/m);
});

test("ISS-16226 AC-61 a run of part of a lane never marks the whole lane passed", () => {
  const packages = new Map([[".", { id: ".", scripts: { test: "pnpm --filter web test src/a.test.ts" } }],
    ["packages/web", { id: "web", scripts: { test: "vitest run" } }], ["web", { id: "web", scripts: { test: "vitest run" } }]]);
  const whole = { command: "pnpm --filter web test", state: LaneState.NotRun };
  const states = (...partial) => groupLanes([...partial.map((command) => ({ command, state: LaneState.Passed })), whole], packages).map(({ lane }) => lane.state);
  for (const part of ["VITEST_SHARD= pnpm --dir packages/web run test src/list.test.ts", "pnpm --filter web test --shard=1/4",
    "VITEST_SHARD=1/4 pnpm --filter web test", "pnpm turbo run test --filter=web -- --changed", "pnpm test"]) {
    assert.deepEqual(states(part), [LaneState.Passed, LaneState.NotRun], part);
  }
  assert.deepEqual(states("pnpm turbo run test --filter=web --concurrency=4"), [LaneState.Passed], "the same whole lane in another form is one lane");
});

test("ISS-16226 AC-62 a job is left out only when a listed lane runs its checks", () => {
  const packages = new Map([[".", { id: ".", scripts: { lint: "biome check", "test:unit": "vitest run" } }]]);
  const workflows = [{ path: ".github/workflows/ci.yml", text: "on: pull_request\njobs:\n  a:\n    steps:\n      - run: pnpm lint\n      - run: node scripts/check-size.mjs\n      - run: node scripts/upload.mjs\n" },
    { path: ".github/workflows/lanes.yml", text: "on: pull_request\njobs:\n  b:\n    steps:\n      - run: pnpm test:unit\n" }];
  const found = (lanes, workflowPath) => uncoveredCiChecks({ workflows, changedFiles: ["a.ts"], lanes, packages, workflowPath }).jobs;
  assert.deepEqual(found([]), [["ci.yml a", ["lint", "node scripts/check-size.mjs"]], ["lanes.yml b", ["test:unit"]]]);
  const lint = { lane: { command: "pnpm lint" }, keys: new Set([".#lint"]) };
  assert.deepEqual(found([lint], ".github/workflows/lanes.yml"), [["ci.yml a", ["node scripts/check-size.mjs"]]]);
});

test("ISS-16226 AC-63 the list only informs: it writes no record, adds no advisory and exits 0 when it cannot read a source", (t) => {
  const r = laneRepo(t, [FAIL]);
  const before = git(r.worktree, ["status", "--porcelain", "--ignored"], r.home);
  const listed = r.list();
  assert.equal(listed.status, 0);
  assert.equal(listed.stderr, "");
  assert.equal(existsSync(r.records), false);
  assert.equal(existsSync(path.join(r.worktree, ".git", "vibe-policy-advisories.jsonl")), false);
  assert.equal(git(r.worktree, ["status", "--porcelain", "--ignored"], r.home), before);
  writeFileSync(r.records, "not JSON");
  rmSync(r.report);
  const broken = r.list();
  assert.equal(broken.status, 0, broken.stderr);
  assert.match(broken.stdout, /^Note: The lane records could not be read/m);
  assert.match(broken.stdout, /^Note: The lane selection could not be read/m);
  assert.doesNotMatch(broken.stdout, new RegExp(r.home), "a published list names no local path");
  assert.equal(readFileSync(r.records, "utf8"), "not JSON");
});
