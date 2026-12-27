import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { prePrRequest } from "../../../lib/vibe/scripts/cloud-pre-pr-batch.mjs";
import { directPrTests, selectTargetedTests } from "./targeted-test-selection.mjs";

test("PR selection keeps direct importers, tests that reach a change through other modules, and says when it is cut short", () => {
  const sources = {
    "src/changed.ts": "export const value = 1;",
    "src/barrel.ts": "export * from './changed.js';",
    "test/direct.test.cjs": "require('../src/changed.js');",
    "test/indirect.test.ts": "import '../src/barrel.js';",
    "test/changed.test.ts": "export {};",
  };
  const input = {
    files: Object.keys(sources), changed: ["src/changed.ts", "test/changed.test.ts"],
    readMany: files => files.map(file => [file, sources[file]]),
  };
  assert.deepEqual(directPrTests(input).tests, [
    { test: "test/changed.test.ts", reasons: ["changed test"] },
    { test: "test/direct.test.cjs", reasons: ["imports src/changed.ts"] },
    { test: "test/indirect.test.ts", reasons: ["reaches src/changed.ts through src/barrel.ts"] },
  ]);
  assert.equal(directPrTests(input).warning, undefined);
  let now = 0;
  const timed = directPrTests({ ...input, timeout: 5, now: () => now,
    readMany: files => { now = 5; return input.readMany(files); } });
  assert.deepEqual(timed.tests, [{ test: "test/changed.test.ts", reasons: ["changed test"] }]);
  assert.match(timed.warning, /timed out after 5 ms.*incomplete/);
  // The direct importers are read first, so a limit reached while reading other modules keeps them.
  now = 0;
  const cut = directPrTests({ ...input, timeout: 5, now: () => now,
    readMany: files => { if (files.includes("src/barrel.ts")) now = 5; return input.readMany(files); } });
  assert.deepEqual(cut.tests.map(({ test }) => test), ["test/changed.test.ts", "test/direct.test.cjs"]);
  assert.match(cut.warning, /timed out after 5 ms.*incomplete/);
});

test("replays #522 by selecting the skill-contract test when the Vibe skill changes", () => {
  const changed = "plugins/vibe/skills/vibe/SKILL.md";
  const reader = "plugins/vibe/skills/cl-sweep/scripts/skill-contract.test.mjs";
  const source = readFileSync(new URL("../../cl-sweep/scripts/skill-contract.test.mjs", import.meta.url), "utf8");
  assert.deepEqual(selectTargetedTests({
    files: [changed, reader, "plugins/vibe/skills/cl-sweep/SKILL.md"], changed: [changed], read: () => source,
  }), [{ test: reader, reasons: [`reads path ${changed}`, "scans directory plugins/vibe/skills"] }]);
});

test("resolves a reader's directory before matching relative paths in its calls", () => {
  const changed = "plugins/vibe/agents/vibe-change-worker.md";
  const reader = "plugins/vibe/skills/cl-sweep/scripts/skill-contract.test.mjs";
  const source = readFileSync(new URL("../../cl-sweep/scripts/skill-contract.test.mjs", import.meta.url), "utf8");
  assert.deepEqual(selectTargetedTests({ files: [changed, reader], changed: [changed], read: () => source }),
    [{ test: reader, reasons: [`reads path ${changed}`] }]);
});

test("imports, relative and suffix reads, JSON, fixtures and generated files all carry their own reasons", () => {
  const changed = ["project/tool.mjs", "project/fixtures/data.json", "project/dist/runner.mjs", "project/docs/guide.md"];
  const files = [...changed, "project/direct.test.mjs", "project/test_paths.py", "project/deep.test.mjs", "other/guide.md", "other/extra.spec.ts"];
  const sources = {
    "project/direct.test.mjs": "import './tool.mjs'; readFileSync('./fixtures/data.json');",
    "project/test_paths.py": "Path('dist/runner.mjs').read_text()\nPath('project/docs/guide.md').read_text()\nPath('guide.md').read_text()",
    "other/extra.spec.ts": "readFileSync('other/guide.md'); readFileSync('project/fixtures/data.json.bak');",
  };
  assert.deepEqual(selectTargetedTests({
    files, changed, read: file => sources[file] ?? "", importers: { [changed[0]]: ["project/deep.test.mjs"] },
  }), [
    { test: "project/deep.test.mjs", reasons: ["imports project/tool.mjs"] },
    { test: "project/direct.test.mjs", reasons: ["imports project/tool.mjs", "reads path project/fixtures/data.json"] },
    { test: "project/test_paths.py", reasons: ["reads path project/dist/runner.mjs", "reads path project/docs/guide.md"] },
  ]);
});

test("selects actual loads and ignores paths used only as expected values or fixture names", () => {
  const doc = "plugins/sample/docs/release.md";
  const reader = "plugins/sample/tests/reader.test.mjs";
  const mention = "plugins/sample/tests/mention.test.mjs";
  const sources = {
    [reader]: "const file = path.resolve(root, 'docs', 'release.md');\nconst content = readFileSync(file, 'utf8');",
    [mention]: "writeFileSync(path.join(fixture, 'docs', 'release.md'), 'fixture');\n" +
      "assert.equal(readFileSync('unrelated.md', 'utf8'), 'docs/release.md');",
  };
  assert.deepEqual(selectTargetedTests({
    files: [doc, reader, mention], changed: [doc], read: file => sources[file],
  }), [{ test: reader, reasons: [`reads path ${doc}`] }]);
});

test("a ticket identifier added to a fleet test selects the guard that would reject it", () => {
  const directory = "plugins/vibe/skills/fleet-orchestrator";
  const changed = directory + "/scripts/fleet.test.mjs";
  const guard = directory + "/scripts/generic.test.mjs";
  const source = readFileSync(new URL("../../fleet-orchestrator/scripts/generic.test.mjs", import.meta.url), "utf8");
  const inputs = {
    files: [changed, guard],
    read: file => file === guard ? source : "test('XYZ-123 changes behavior', () => {});",
  };
  assert.deepEqual(selectTargetedTests({ ...inputs, changed: [changed] }), [
    { test: changed, reasons: ["changed test"] },
    { test: guard, reasons: [`scans directory ${directory}`] },
  ]);
  assert.deepEqual(selectTargetedTests({ ...inputs, changed: ["docs/unrelated.md"] }), []);
});

test("glob and Git directory guards report each matching scope only once", () => {
  const guard = "tools/guard.test.mjs";
  const changed = ["plugins/sample/src/a.mjs", "plugins/sample/src/b.mjs", "plugins/sample/src/a.txt", "docs/a.mjs"];
  const source = [
    "const owners = ['plugins/sample/src'];",
    "execFileSync('git', ['ls-files', '-z', '--', ...owners]);",
    "globSync('plugins/sample/**/*.mjs');",
  ].join("\n");
  assert.deepEqual(selectTargetedTests({ files: [guard, ...changed], changed, read: () => source }), [
    { test: guard, reasons: ["scans directory plugins/sample", "scans directory plugins/sample/src"] },
  ]);
  assert.deepEqual(selectTargetedTests({ files: [guard, ...changed], changed: ["docs/a.mjs"], read: () => source }), []);
});

test("a conventional generic guard follows changed tests in its own project", () => {
  const changed = "plugins/sample/scripts/example.test.mjs";
  const guard = "plugins/sample/scripts/generic.test.mjs";
  const unrelated = "plugins/other/scripts/generic.test.mjs";
  assert.deepEqual(selectTargetedTests({ files: [changed, guard, unrelated], changed: [changed], read: () => "export {};" }), [
    { test: changed, reasons: ["changed test"] },
    { test: guard, reasons: ["test guard for changed tests in plugins/sample"] },
  ]);
});


test("select-tests carries the fleet source guard into batch sourceReaders", t => {
  const worktree = mkdtempSync(join(tmpdir(), "source-readers-"));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const directory = "plugins/vibe/skills/fleet-orchestrator/scripts";
  const changed = directory + "/fleet.sh";
  const guard = directory + "/generic.test.mjs";
  const original = "fixture line\n";
  const git = (...args) => execFileSync("git", args, { cwd: worktree, encoding: "utf8" }).trim();
  git("init", "-q");
  mkdirSync(dirname(join(worktree, changed)), { recursive: true });
  writeFileSync(join(worktree, changed), original);
  writeFileSync(join(worktree, guard), readFileSync(new URL("../../fleet-orchestrator/scripts/generic.test.mjs", import.meta.url)));
  writeFileSync(join(worktree, "unrelated.md"), original);
  git("add", "--", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const cli = fileURLToPath(new URL("./pre-pr-lanes.mjs", import.meta.url));
  const select = () => JSON.parse(execFileSync(process.execPath, [cli, "select-tests", "--worktree", worktree, "--base", base],
    { encoding: "utf8" }));
  writeFileSync(join(worktree, changed), "updated\n");
  const selection = select();
  assert.deepEqual(selection.tests.map(({ test }) => test), [guard]);
  const tree = git("rev-parse", "HEAD^{tree}");
  const { plan } = prePrRequest({ commit: "a".repeat(40), batch: {
    tree, base: { release: "fixture", commit: base }, tests: selection.tests.map(({ test }) => test),
    sourceReaders: selection.sourceReaders,
  } }, { tree, tracked: new Set([guard]), baseExists: true });
  assert.deepEqual(plan.sourceReaders, [guard]);
  writeFileSync(join(worktree, changed), original);
  writeFileSync(join(worktree, "unrelated.md"), "updated\n");
  assert.deepEqual(select(), { changedFiles: ["unrelated.md"], tests: [], sourceReaders: [] });
});

test("ISS-16226 the pre-PR selection follows imports through other modules within a stated limit", () => {
  const sources = {
    "src/changed.mjs": "export const value = 1;",
    "src/middle.mjs": "import { value } from './changed.mjs';\nimport './outer.mjs';",
    "src/outer.mjs": "export { value } from './middle.mjs';",
    "test/deep.test.mjs": "import '../src/outer.mjs';",
    "test/direct.test.mjs": "import '../src/changed.mjs';\nimport '../src/outer.mjs';",
    "test/other.test.mjs": "import 'node:fs';",
  };
  const warnings = [];
  const input = { files: Object.keys(sources), changed: ["src/changed.mjs"], read: file => sources[file], warn: line => warnings.push(line) };
  assert.deepEqual(selectTargetedTests(input), [
    { test: "test/deep.test.mjs", reasons: ["reaches src/changed.mjs through src/outer.mjs"] },
    { test: "test/direct.test.mjs", reasons: ["imports src/changed.mjs"] },
  ]);
  assert.deepEqual(warnings, []);
  const commented = { ...sources, "test/other.test.mjs": "await import(\n  // load late\n  '../src/changed.mjs');" };
  assert.deepEqual(selectTargetedTests({ ...input, read: file => commented[file] }).at(-1),
    { test: "test/other.test.mjs", reasons: ["imports src/changed.mjs"] });
  assert.deepEqual(directPrTests({ ...input, readMany: files => files.map(file => [file, commented[file]]) }).tests.at(-1),
    { test: "test/other.test.mjs", reasons: ["imports src/changed.mjs"] });
  let now = 0;
  const cut = selectTargetedTests({ ...input, timeout: 5, now: () => now++ * 5 });
  assert.deepEqual(cut.map(({ test }) => test), ["test/direct.test.mjs"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /timed out after 5 ms.*incomplete/);
});

test("ISS-16226 select-tests reports the tests behind other modules beside the ones a batch runs", t => {
  const worktree = mkdtempSync(join(tmpdir(), "indirect-tests-"));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: worktree, encoding: "utf8" }).trim();
  const put = (file, text) => {
    mkdirSync(dirname(join(worktree, file)), { recursive: true });
    writeFileSync(join(worktree, file), text);
  };
  git("init", "-q");
  put("src/changed.mjs", "export const value = 1;\n");
  put("src/barrel.mjs", "export * from './changed.mjs';\n");
  put("test/direct.test.mjs", "import '../src/changed.mjs';\n");
  put("test/indirect.test.mjs", "import '../src/barrel.mjs';\n");
  git("add", "--", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base");
  put("src/changed.mjs", "export const value = 2;\n");
  const cli = fileURLToPath(new URL("./pre-pr-lanes.mjs", import.meta.url));
  const { tests, indirectTests, warning } = JSON.parse(execFileSync(process.execPath,
    [cli, "select-tests", "--worktree", worktree, "--base", git("rev-parse", "HEAD")], { encoding: "utf8" }));
  assert.deepEqual(tests, [{ test: "test/direct.test.mjs", reasons: ["imports src/changed.mjs"] }]);
  assert.deepEqual(indirectTests, [{ test: "test/indirect.test.mjs", reasons: ["reaches src/changed.mjs through src/barrel.mjs"] }]);
  assert.equal(warning, undefined);
});

test("ISS-16226 AC-62 a test that reads a changed workflow through an imported helper is selected", () => {
  const workflow = ".github/workflows/ci.yml";
  const sources = {
    [workflow]: "on: push\n",
    "scripts/harness.ts": "import { readFileSync } from 'node:fs';\nexport const WORKFLOWS = path.join(ROOT, '.github', 'workflows');\nexport const load = (file) => readFileSync(file, 'utf8');",
    "scripts/names.ts": "export const CI = 'ci.yml';",
    "scripts/repo-file.ts": "import { readFileSync } from 'node:fs';\nexport const readRepoFile = (file) => readFileSync(path.join(ROOT, file), 'utf8');",
    "scripts/named-path.test.ts": "import { readRepoFile } from './repo-file';\nconst CI = '.github/workflows/ci.yml';\nreadRepoFile(CI);",
    "scripts/lists-folder.test.ts": "import { readdirSync } from 'node:fs';\nimport { WORKFLOWS, load } from './harness';\nfor (const file of readdirSync(WORKFLOWS)) load(file);",
    "scripts/names-file.test.ts": "import { WORKFLOWS, load } from './harness';\nload(path.join(WORKFLOWS, 'ci.yml'));",
    "scripts/name-elsewhere.test.ts": "import { WORKFLOWS, load } from './harness';\nimport { CI } from './names';\nload(path.join(WORKFLOWS, CI));",
    "scripts/other-workflow.test.ts": "import { WORKFLOWS, load } from './harness';\nload(path.join(WORKFLOWS, 'deploy.yml'));",
    "scripts/unrelated.test.ts": "import { readRepoFile } from './repo-file';\nreadRepoFile('package.json');",
  };
  const files = Object.keys(sources);
  assert.deepEqual(selectTargetedTests({ files, changed: [workflow], read: file => sources[file] ?? "" }), [
    { test: "scripts/lists-folder.test.ts", reasons: [`reads path ${workflow} through scripts/harness.ts`] },
    { test: "scripts/name-elsewhere.test.ts", reasons: [`reaches ${workflow} through scripts/harness.ts`] },
    { test: "scripts/named-path.test.ts", reasons: [`reads path ${workflow}`] },
    { test: "scripts/names-file.test.ts", reasons: [`reads path ${workflow} through scripts/harness.ts`] },
  ]);
});

test("ISS-16226 AC-116: a test that declares a file or a scan is selected when a changed file is among them, before a pull request and at one", () => {
  const sources = {
    "test/docs.test.mjs": "// @vibe-test-reads docs/**/*.md\n// @vibe-test-reads tools/a/\n// @vibe-test-reads docs/b.json\n",
    "test/outside.test.py": "# @vibe-test-reads ../elsewhere/\n# @vibe-test-reads other/\n",
  };
  const files = [...Object.keys(sources), "docs/guide/a.md", "docs/a.mjs", "docs/b.json", "tools/a/x.ts", "tools/ab/x.ts"];
  const select = changed => {
    const early = selectTargetedTests({ files, changed, read: file => sources[file] ?? "" });
    assert.deepEqual(directPrTests({ files, changed, readMany: batch => batch.map(file => [file, sources[file] ?? ""]) }).tests, early);
    return early;
  };
  assert.deepEqual(select(["docs/guide/a.md"]), [{ test: "test/docs.test.mjs", reasons: ["scans directory docs"] }]);
  assert.deepEqual(select(["tools/a/x.ts"]), [{ test: "test/docs.test.mjs", reasons: ["scans directory tools/a"] }]);
  assert.deepEqual(select(["docs/b.json"]), [{ test: "test/docs.test.mjs", reasons: ["reads path docs/b.json"] }]);
  assert.deepEqual(select(["docs/a.mjs", "tools/ab/x.ts"]), []);
});

test("ISS-16226 AC-149 selects a test that scans a directory only through an imported helper", () => {
  const sources = {
    "tests/support/scanner.mjs": "export const list = () => readdirSync(new URL('../../docs/', import.meta.url));",
    "tests/folder.test.mjs": "import { list } from './support/scanner.mjs'; list();",
    "tests/unrelated.test.mjs": "// import { list } from './support/scanner.mjs';",
  };
  const read = file => sources[file] ?? "";
  for (const changed of [["docs/readme.md"], ["docs/sample.mjs"], ["other/readme.md"]]) {
    const input = { files: Object.keys(sources), changed };
    const beforePr = selectTargetedTests({ ...input, read });
    assert.deepEqual(directPrTests({ ...input, readMany: batch => batch.map(file => [file, read(file)]) }).tests, beforePr);
    assert.deepEqual(beforePr, changed[0].startsWith("docs/")
      ? [{ test: "tests/folder.test.mjs", reasons: ["scans directory docs through tests/support/scanner.mjs"] }]
      : []);
  }
});

test("a test whose source scans a folder is selected without a declaration, before a pull request and at one", () => {
  const sources = {
    "tests/test_all.py": "for path in ROOT.rglob('*'):\n    path.read_text()\n",
    "tests/test_docs.py": "for path in ROOT.rglob('*.md'):\n    path.read_text()\n",
    "tests/folder.test.mjs": "for (const file of readdirSync(new URL('./cases/', import.meta.url))) load(file);",
    "tests/none.test.mjs": "export {};",
  };
  const files = Object.keys(sources);
  const picked = (changed) => {
    const early = selectTargetedTests({ files, changed, read: file => sources[file] ?? "" });
    assert.deepEqual(directPrTests({ files, changed, readMany: batch => batch.map(file => [file, sources[file] ?? ""]) }).tests, early);
    return early.map(({ test: file }) => file);
  };
  assert.deepEqual(picked(["src/a.mjs"]), ["tests/test_all.py"]);
  assert.deepEqual(picked(["docs/a.md"]), ["tests/test_all.py", "tests/test_docs.py"]);
  assert.deepEqual(picked(["tests/cases/one.json"]), ["tests/folder.test.mjs", "tests/test_all.py"]);
});

test("ISS-16226 AC-116: this repository's scanning tests are selected for a change to one file each of them scans", () => {
  const root = fileURLToPath(new URL("../../../../../", import.meta.url));
  const vibe = "plugins/vibe/", fleet = `${vibe}skills/fleet-orchestrator/`, tools = "tools/";
  const [code, page, agent] = [`${vibe}lib/vibe/scripts/cloud-worker.mjs`, `${fleet}references/setup.md`, `${vibe}agents/vibe-change-worker.md`];
  const scanned = {
    [code]: ["lib/vibe/scripts/fetched-default", "shared/vibe-core-skew-static", "shared/vibe-core", "skills/codex-fleet-monitor/scripts/thread-sidebar",
      "skills/vibe/scripts/default-branch-source", "skills/vibe/scripts/displayless-electron", "skills/vibe/scripts/git-inventory-guard",
      "skills/vibe/scripts/review-class-guards", "skills/vibe/scripts/stdout-exit"].map(name => `${vibe}${name}.test.mjs`)
      .concat([`${vibe}tools/python/test_vibe_generic_scan.py`],
        ["vibe-workers/src/reader-ownership", "vibe-workers/src/session-launches", "vibe-workers/src/main-sync-portability", "vibe-workers/src/main-sync-remote-report", "vibe-closedloop-build/src/build",
          "vibe-closedloop-build/src/pr-body-instructions", "vibe-closedloop-build/src/references", "vibe-closedloop-build/src/tool-note"].map(name => `${tools}${name}.test.ts`)),
    [page]: ["lib/vibe/scripts/cloud-reference", "lib/vibe/scripts/provider", "lib/handoff/scripts/codex-qa-guide", "skills/cl-sweep/scripts/skill-contract",
      "skills/fleet-orchestrator/scripts/generic", "skills/fleet-orchestrator/scripts/skill-freshness-docs", "skills/fleet-orchestrator/scripts/storybook-release-contract",
      "skills/vibe/scripts/push-ready-contract", "skills/vibe/scripts/skill-split"].map(name => `${vibe}${name}.test.mjs`)
      .concat(["test_vibe_role_neutral_contract", "test_vibe_session_endings_contract"].map(name => `${vibe}tools/python/${name}.py`)),
    [agent]: [`${tools}vibe-workers/src/runtime-contract.test.ts`,
      ...["test_vibe_failure_mode_contract", "test_vibe_1074_lessons_contract"].map(name => `${vibe}tools/python/${name}.py`)],
    [`${vibe}.claude-plugin/plugin.json`]: [`${vibe}skills/fleetops/scripts/test_fleetops_monitor.py`,
      ...["catalog-names", "hook-registrations", "manifest-versions"].map(name => `${tools}plugin-manifests/src/${name}.test.ts`)],
    "plugins/vibe-core/hooks/hooks.json": [`${tools}plugin-manifests/src/vibe-core-bundle.test.ts`],
    [`${tools}vibe-workers/src/main-sync-remote-report.test.ts`]: [`${tools}vibe-workers/src/test-budget.test.ts`],
    [`${vibe}evals/checkers/manifest.json`]: ["eval-codex-arms", "phase3", "reply-checker", "upgrade-resume-eval", "upgrade-resume-premise", "vibe-change-scope"]
      .map(name => `${tools}vibe-bench/src/${name}.test.ts`),
    ".github/workflows/ci.yml": ["vibe-bench/src/phase4", "vibe-workers/src/session-launches"].map(name => `${tools}${name}.test.ts`),
    "plugins/closedloop-core/skills/guided-manual-qa/SKILL.md": [`${tools}guided-manual-qa/src/skill-contract.test.ts`],
    "plugins/closedloop-core/skills/erd-diagram/SKILL.md": [`${tools}erd-diagram/src/skill-contract.test.ts`],
  };
  for (const [changed, tests] of Object.entries(scanned)) {
    const read = file => readFileSync(join(root, file), "utf8");
    const input = { files: [changed, ...tests], changed: [changed] };
    for (const [when, selection] of [["before a pull request", selectTargetedTests({ ...input, read })],
      ["at a pull request", directPrTests({ ...input, readMany: batch => batch.map(file => [file, read(file)]) }).tests]]) {
      const picked = selection.map(({ test: file }) => file);
      assert.deepEqual(tests.filter(file => !picked.includes(file)), [], `${changed} selects every test that scans it ${when}`);
    }
  }
});
