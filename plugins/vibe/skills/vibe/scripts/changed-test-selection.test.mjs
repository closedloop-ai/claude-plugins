import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { changedTestLanes, fileReaderTestLanes } from "../../../lib/handoff/scripts/changed-test-lanes.mjs";
import { sourceIdentity } from "../../../lib/vibe/scripts/tested-head.mjs";
import { witnessedLaneRun } from "./lane-run-witness.mjs";
import { PROVIDER_BINDING, bindProvider, git, gitEnv, makeCheckout, makeHome, passingPnpmPath } from "./test-fixtures.mjs";

const DRIVER = new URL("./pre-pr-lanes.mjs", import.meta.url).pathname;
const FULL_CI = new URL("../../../lib/handoff/scripts/full-ci-check.mjs", import.meta.url).pathname;
const SUITE = "pnpm test:ci";
const STORY = "apps/storybook/stories/row.stories.tsx";
const DESKTOP = "apps/desktop/test/row.test.ts";
const SPEC = "scripts/ci/report.test.ts";
const PRODUCTION = "scripts/ci/report.ts";
const STORY_TEXT = 'export default { title: "Row" };\nexport const Default = { play: () => { verify("old"); } };\n';

function setup(t) {
  const fixture = makeHome("changed-test-selection-");
  t.after(fixture.cleanup);
  const { root, home } = fixture;
  const worktree = path.join(root, "repo");
  makeCheckout({ root, home, checkout: worktree, files: {
    "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n",
    "turbo.json": "{}",
    "package.json": JSON.stringify({ scripts: { "test:ci": "vitest run --config scripts/ci/vitest.config.ts" } }),
    "apps/storybook/package.json": JSON.stringify({ name: "storybook", scripts: { "test:storybook": "STORYBOOK_BROWSER_TESTS=1 vitest run" } }),
    "apps/desktop/package.json": JSON.stringify({ name: "desktop", scripts: { "test:node": "pnpm assert:test-prereqs && node scripts/run-node-tests.mjs" } }),
    [STORY]: STORY_TEXT,
    [DESKTOP]: "verify('old');\n",
    [SPEC]: "verify('old');\n",
    [PRODUCTION]: "export const data = 0;\n",
  } });
  const base = git(worktree, ["rev-parse", "HEAD"], home).trim();
  const report = path.join(root, "lanes.txt");
  writeFileSync(report, `    ${SUITE}\n    pnpm test:lint\n`);
  const write = (file, content) => writeFileSync(path.join(worktree, file), content);
  const commit = () => {
    git(worktree, ["add", "-A"], home);
    git(worktree, ["commit", "-qm", "follow-up"], home);
    return git(worktree, ["rev-parse", "HEAD"], home).trim();
  };
  const runScript = (script, args) => spawnSync(process.execPath, [script, ...args],
    { encoding: "utf8", env: { ...gitEnv(home), ...bindProvider(home), PATH: passingPnpmPath(root) } });
  const runAtBase = (boundary, mode, ...args) => runScript(DRIVER, [mode, "--worktree", worktree, "--base", boundary, "--report", report, ...args]);
  const run = (mode, ...args) => runAtBase(base, mode, ...args);
  const fullCiReport = () => runScript(FULL_CI, ["report", "--worktree", worktree]);
  return { worktree, base, run, runAtBase, write, commit, fullCiReport };
}

test("ISS-15838 pre-PR selects and witnesses only the changed test with its CI config", t => {
  const fixture = setup(t);
  fixture.write(SPEC, "verify('new');\n");
  const head = fixture.commit();
  const commands = changedTestLanes(fixture.worktree, fixture.base, head, PROVIDER_BINDING);
  assert.deepEqual(commands, [{ name: SPEC, command: `VITEST_SHARD= NODE_TEST_SHARD= AFFECTED_SCRIPT_SUITES= pnpm run test:ci ${SPEC}` }]);
  const checked = fixture.run("check");
  assert.equal(checked.status, 1, checked.stderr);
  assert.match(checked.stdout, /CHANGED-TESTS.*scripts\/ci\/report\.test\.ts/);
  assert.match(checked.stdout, /MISSING-LANE .*pnpm run test:ci scripts\/ci\/report\.test\.ts:/);
  assert.doesNotMatch(checked.stdout, /MISSING-LANE pnpm test:(ci|lint):/);
  const owed = fixture.fullCiReport();
  assert.match(owed.stdout, /UNRUN scripts\/ci\/report\.test\.ts:/,
    "the PR readiness report selects the same file instead of whole package or workflow lanes");
  assert.equal(owed.status, 0, owed.stderr);
  assert.match(owed.stderr, /^Warning \[CI_LANES_UNPROVEN\]: 1 CI lanes have no witnessed passing run: scripts\/ci\/report\.test\.ts/m);
  const run = fixture.run("run", "--head", head, "--command", commands[0].command);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fixture.run("check").status, 0);
  const proven = fixture.fullCiReport();
  assert.equal(proven.status, 0, proven.stderr);
  assert.doesNotMatch(proven.stdout, /^UNRUN /m);
  assert.doesNotMatch(proven.stderr, /CI_LANES_UNPROVEN/);
});

test("ISS-15838 play changes select their browser lane and Desktop tests use the CI node census", t => {
  const fixture = setup(t);
  fixture.write(STORY, STORY_TEXT.replace('"old"', '"new"'));
  const playHead = fixture.commit();
  const onlyPlay = fixture.run("check");
  assert.match(onlyPlay.stdout, /MISSING-LANE .*STORYBOOK_BROWSER_TESTS=1 pnpm --dir apps\/storybook exec vitest run stories\/row\.stories\.tsx:/);
  assert.doesNotMatch(onlyPlay.stdout, /MISSING-LANE pnpm test:(ci|lint):/);
  assert.equal(changedTestLanes(fixture.worktree, fixture.base, playHead, PROVIDER_BINDING).length, 1);
  fixture.write(DESKTOP, "verify('new');\n");
  const lanes = changedTestLanes(fixture.worktree, fixture.base, null, PROVIDER_BINDING);
  assert.deepEqual(lanes.map(lane => lane.name), [DESKTOP, STORY]);
  assert.match(lanes[0].command, /node-test-census\.mjs.*vitest\.node\.config\.ts.*test\/row\.test\.ts$/);
});

test("ISS-15838 production or render changes preserve whole lanes", t => {
  const fixture = setup(t);
  fixture.write(SPEC, "verify('new');\n");
  fixture.write(STORY, STORY_TEXT.replace("play:", "args: { label: 'changed' }, play:"));
  assert.equal(changedTestLanes(fixture.worktree, fixture.base, null, PROVIDER_BINDING), null);
  fixture.write(PRODUCTION, "export const data = 1;\n");
  const checked = fixture.run("check");
  assert.match(checked.stdout, /^MISSING-LANE pnpm test:ci:/m);
  assert.match(checked.stdout, /^MISSING-LANE pnpm test:lint:/m);
  assert.doesNotMatch(checked.stdout, /CHANGED-TESTS/);
});

test("a Desktop file outside the census warns in its witness while the collected file still runs", t => {
  const fixture = setup(t);
  const root = path.join(fixture.worktree, "apps/desktop");
  mkdirSync(path.join(root, "scripts"), { recursive: true });
  const selected = "apps/desktop/test/selected.test.ts";
  fixture.write(selected, "verify('old');\n");
  const baseline = fixture.commit();
  const tracer = JSON.parse(readFileSync(new URL("../../../../vibe-closedloop-provider/provider.json", import.meta.url), "utf8"))
    .data.recipes.changedTests.find(route => route.runner === "desktop-node").tracerPreloadModule;
  for (const [file, text] of Object.entries({
    "scripts/node-test-census.mjs": 'export const censusTestFiles = () => ({ nodeTest: [], vitest: ["test/selected.test.ts"] });',
    "scripts/hermetic-git-env.mjs": "export const hermeticGitEnv = () => process.env; export const DESKTOP_TEST_STRICT_ENV = {};",
    "scripts/node-test-lane-settings.mjs": "export const resolveLaneConcurrency = () => 1; export const resolveTestTimeoutMs = () => 1000;",
    ["node_modules/" + tracer]: "export const withoutTracerPreload = env => env;",
  })) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  // Only the two test files change relative to the baseline.
  const base = fixture.commit();
  assert.notEqual(base, baseline);
  fixture.write(DESKTOP, "verify('new');\n");
  fixture.write(selected, "verify('new');\n");
  const head = fixture.commit();
  const lanes = changedTestLanes(fixture.worktree, base, head, PROVIDER_BINDING);
  const bin = path.join(path.dirname(fixture.worktree), "replay-bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "pnpm"), `#!${process.execPath}
const argv = process.argv.slice(2);
if (argv[0] === "--dir") {
  const child = require("node:child_process").spawnSync(process.execPath, argv.slice(4), { cwd: argv[1], stdio: "inherit" });
  process.exit(child.status ?? 1);
}
console.log(JSON.stringify(argv));
`, { mode: 0o755 });
  const previous = process.env.PATH;
  process.env.PATH = bin + path.delimiter + previous;
  t.after(() => { process.env.PATH = previous; });
  const records = Object.fromEntries(lanes.map(lane => {
    const run = witnessedLaneRun({ worktree: fixture.worktree, command: lane.command }, sourceIdentity(fixture.worktree));
    assert.equal(run.status, 0);
    return [lane.name, JSON.parse(readFileSync(run.recorded.witness.path, "utf8"))];
  }));
  assert.deepEqual(records[DESKTOP].warnings, ["DESKTOP_TEST_NOT_COLLECTED: Desktop Node CI does not collect test/row.test.ts"]);
  assert.match(readFileSync(records[selected].log.path, "utf8"), /"vitest","run","--config","vitest.node.config.ts","test\/selected.test.ts"/);
});

test("pre-PR adds instruction readers from the test sources, plus guards for changed tests", t => {
  const fixture = setup(t);
  const doc = "plugins/sample/skills/start/instructions.md";
  const other = "plugins/sample/skills/start/unrelated.md";
  const python = "plugins/sample/tools/test_contract.py";
  const node = "plugins/sample/scripts/contract.test.mjs";
  const generic = "plugins/sample/scripts/generic.test.mjs";
  const scan = "plugins/sample/tools/test_vibe_generic_scan.py";
  const files = {
    [doc]: "old instruction\n", [other]: "unrelated instruction\n",
    [python]: 'from pathlib import Path\nsource = Path("instructions.md").read_text()\n',
    [node]: 'import {readFileSync} from "node:fs";\nconst source = readFileSync("instructions.md", "utf8");\n',
    [generic]: "export {};\n", [scan]: "def test_scan(): pass\n",
  };
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(path.join(fixture.worktree, path.dirname(file)), { recursive: true });
    fixture.write(file, body);
  }
  const base = fixture.commit();
  const check = () => fixture.runAtBase(base, "check").stdout;
  fixture.write(other, "changed unrelated\n");
  assert.doesNotMatch(check(), /MISSING-LANE (?:uv run pytest|node --test)/);
  fixture.write(doc, "changed instruction\n");
  let output = check();
  assert.match(output, /MISSING-LANE uv run pytest .\/plugins\/sample\/tools\/test_contract\.py:/);
  assert.match(output, /MISSING-LANE node --test .\/plugins\/sample\/scripts\/contract\.test\.mjs:/);
  assert.ok(output.includes(`SELECTED-TEST ${node} (reads path ${doc})`));
  assert.match(output, /^MISSING-LANE pnpm test:ci:/m);
  assert.doesNotMatch(output, /MISSING-LANE .*generic\.test\.mjs|MISSING-LANE .*test_vibe_generic_scan\.py/);
  fixture.write(node, "export {};\n");
  output = check();
  assert.match(output, /MISSING-LANE node --test .\/plugins\/sample\/scripts\/generic\.test\.mjs:/);
  assert.match(output, /MISSING-LANE uv run pytest .\/plugins\/sample\/tools\/test_vibe_generic_scan\.py:/);
});

test("the repository guard is selected when a script in its declared source tree changes", t => {
  const fixture = setup(t);
  const guard = "plugins/vibe/skills/vibe/scripts/git-inventory-guard.test.mjs";
  const implementation = "plugins/vibe/lib/handoff/scripts/changed-test-lanes.mjs";
  for (const [file, text] of [[guard, readFileSync(new URL("./git-inventory-guard.test.mjs", import.meta.url), "utf8")],
    [implementation, "export const changed = false;\n"]]) {
    mkdirSync(path.join(fixture.worktree, path.dirname(file)), { recursive: true });
    fixture.write(file, text);
  }
  const base = fixture.commit();
  fixture.write(implementation, "export const changed = true;\n");
  assert.ok(fileReaderTestLanes(fixture.worktree, base).some(lane => lane.name === guard));
  const head = fixture.commit();
  assert.ok(fileReaderTestLanes(fixture.worktree, base, head).some(lane => lane.name === guard));
});

test("reader discovery resolves agent helper calls and distinguishes skill files with the same name", t => {
  const fixture = setup(t);
  const fleet = "plugins/vibe/skills/fleet-orchestrator/SKILL.md";
  const handoff = "plugins/vibe/skills/handoff/SKILL.md";
  const agent = "plugins/vibe/agents/vibe-verify-worker.md";
  const ws8 = "plugins/vibe/tools/python/test_vibe_ws8_load_contract.py";
  const fleetReader = "plugins/vibe/tools/python/test_fleet_contract.py";
  const sources = {
    [fleet]: "fleet\n", [handoff]: "handoff\n", [agent]: "agent\n",
    [ws8]: readFileSync(new URL("../../../tools/python/test_vibe_ws8_load_contract.py", import.meta.url), "utf8"),
    [fleetReader]: 'import skill_split\nSKILL = PLUGIN_ROOT / "skills" / "fleet-orchestrator" / "SKILL.md"\ntext = skill_split.read(SKILL)\n',
  };
  for (const [file, text] of Object.entries(sources)) {
    mkdirSync(path.join(fixture.worktree, path.dirname(file)), { recursive: true });
    fixture.write(file, text);
  }
  const base = fixture.commit();
  const reads = () => fileReaderTestLanes(fixture.worktree, base).map(lane => lane.name);
  fixture.write(fleet, "changed fleet\n");
  assert.deepEqual(reads(), [fleetReader]);
  fixture.write(fleet, sources[fleet]);
  fixture.write(handoff, "changed handoff\n");
  assert.deepEqual(reads(), [ws8]);
  fixture.write(handoff, sources[handoff]);
  fixture.write(agent, "changed agent\n");
  assert.deepEqual(reads(), [ws8]);
});
