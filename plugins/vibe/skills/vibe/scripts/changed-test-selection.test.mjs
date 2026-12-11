import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { changedTestLanes } from "../../../lib/handoff/scripts/changed-test-lanes.mjs";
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
  const run = (mode, ...args) => runScript(DRIVER, [mode, "--worktree", worktree, "--base", base, "--report", report, ...args]);
  const fullCiReport = () => runScript(FULL_CI, ["report", "--worktree", worktree]);
  return { worktree, base, run, write, commit, fullCiReport };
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
  assert.match(fixture.fullCiReport().stdout, /UNRUN scripts\/ci\/report\.test\.ts:/,
    "the PR readiness report selects the same file instead of whole package or workflow lanes");
  const run = fixture.run("run", "--head", head, "--command", commands[0].command);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fixture.run("check").status, 0);
  assert.equal(fixture.fullCiReport().status, 0);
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
