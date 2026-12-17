import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { selectTargetedTests } from "./targeted-test-selection.mjs";

test("replays #522 by selecting the skill-contract test when the Vibe skill changes", () => {
  const changed = "plugins/vibe/skills/vibe/SKILL.md";
  const reader = "plugins/vibe/skills/cl-sweep/scripts/skill-contract.test.mjs";
  const source = readFileSync(new URL("../../cl-sweep/scripts/skill-contract.test.mjs", import.meta.url), "utf8");
  assert.deepEqual(selectTargetedTests({
    files: [changed, reader, "plugins/vibe/skills/cl-sweep/SKILL.md"], changed: [changed], read: () => source,
  }), [{ test: reader, reasons: [`reads path ${changed}`] }]);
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
