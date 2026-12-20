import assert from "node:assert/strict";
import test from "node:test";
import { addedLineNumbers, caseDependencies, caseFailed, caseText, changedTestCases, operatorCommands, parameterizedCase } from "./proof-parsers.mjs";

test("ISS-15864 associates colored and nested reporter failures with the named case", () => {
  const output = [
    "\x1b[31m×\x1b[39m outer > inner > rejects a missing worker 8ms",
    "\x1b[41m FAIL \x1b[49m src/harness.test.ts > outer > inner > rejects a missing worker",
    "  ● outer › inner › rejects a missing worker",
  ];
  for (const line of output) {
    assert.equal(caseFailed(line, "rejects a missing worker", "vitest run"), true, line);
    assert.equal(caseFailed(line, "keeps a healthy worker", "vitest run -t 'keeps a healthy worker'"), false, line);
  }
  assert.equal(caseFailed(" FAIL  src/harness.test.ts", "rejects a missing worker", "vitest run"), false);
});

test("AC-5 P-1 P-4 P-5 shell fences give one command per logical line, prompt stripped and continuations joined", () => {
  const body = [
    "## Post-deploy",
    "```bash",
    "# backfill the archive",
    "$ pnpm exec tsx scripts/attribution-backfill.ts \\",
    "    --archive-session abc",
    "",
    "psql -c 'select 1'",
    "```",
    "```sh",
    "just migrate",
    "```",
  ].join("\n");
  assert.deepEqual(operatorCommands(body), [
    "pnpm exec tsx scripts/attribution-backfill.ts --archive-session abc",
    "psql -c 'select 1'",
    "just migrate",
  ]);
});

test("AC-5 P-10 an untagged fence of pasted output is not a command", () => {
  const ticket = "The import failed with:\n```\nError: boom\n    at run (scripts/import.mjs:4:9)\n```\n";
  assert.deepEqual(operatorCommands(ticket), []);
});

test("AC-5 P-11 an untagged fence counts after a run line, or for its prompted lines", () => {
  assert.deepEqual(operatorCommands("Run:\n\n```\nnode scripts/recover.mjs --all\n```\n"), ["node scripts/recover.mjs --all"]);
  assert.deepEqual(operatorCommands("After deploy\n```\njust migrate\n```\n"), ["just migrate"]);
  assert.deepEqual(operatorCommands("Output:\n```\n$ just reindex\nreindexed 4 rows\n```\n"), ["just reindex"]);
});

test("AC-5 P-12 a run line's list item or paragraph carries its run word to code spans on the continuation lines", () => {
  const body = ["## Post-deploy", "- After deploy, run the attribution backfill once per environment:",
    "  `pnpm exec tsx scripts/attribution-backfill.ts --archive-session abc`", "- Check the `attribution count` panel.",
    "- [ ] Operator · run the archive replay against production after the deploy. From `apps/api`:",
    "  `pnpm exec tsx scripts/attribution-backfill.ts --org abc --archive-session def`",
    "  It prints one JSON line, `{ archivedCreateClaims, recovered }`. Nothing runs this replay automatically.", "",
    "Then run the reindex", "`node scripts/reindex.mjs --all` from the api host.", "", "`node scripts/other.mjs --all` is not introduced.", ""].join("\n");
  assert.deepEqual(operatorCommands(body), ["pnpm exec tsx scripts/attribution-backfill.ts --archive-session abc",
    "pnpm exec tsx scripts/attribution-backfill.ts --org abc --archive-session def", "node scripts/reindex.mjs --all"]);
});

test("AC-5 P-12 ADV-R3-2 a run line ending in a colon carries into its bullet items, its nested numbered items and past one blank line", () => {
  assert.deepEqual(operatorCommands("After deploy, run:\n- `pnpm exec tsx scripts/attribution-backfill.ts --org o --archive-session s`\n- `node scripts/reindex.mjs --all`\n"),
    ["pnpm exec tsx scripts/attribution-backfill.ts --org o --archive-session s", "node scripts/reindex.mjs --all"]);
  assert.deepEqual(operatorCommands("Then run this:\n\n`node scripts/x.mjs --all`\n"), ["node scripts/x.mjs --all"]);
  assert.deepEqual(operatorCommands("1. After deploy, run:\n   1. `node scripts/a.mjs --all`\n   2. `node scripts/b.mjs --all`\n2. Check the `audit log` view.\n"),
    ["node scripts/a.mjs --all", "node scripts/b.mjs --all"]);
});

test("AC-5 P-12 a colon run line's carry ends at a heading, a quote, a new top-level paragraph, a sibling item or a second blank line", () => {
  const ends = [
    "Run:\n## Notes\n- `git status --short`\n",
    "Run:\n> `git status --short`\n",
    "Run:\n- `node scripts/a.mjs --all`\n\nThe `git status --short` output is attached.\n",
    "- After deploy, run:\n  `node scripts/a.mjs --all`\n- Check the `git status --short` panel.\n",
    "Run this:\n\n\n`git status --short`\n",
  ];
  for (const body of ends) assert.ok(!operatorCommands(body).includes("git status --short"), body);
});

test("AC-5 P-13 an untagged output fence after a command fence does not inherit the run line", () => {
  const body = "Run:\n```bash\nnode scripts/recover.mjs --all\n```\n```\nrecovered 4 rows\nnode scripts/done.mjs is printed here\n```\n";
  assert.deepEqual(operatorCommands(body), ["node scripts/recover.mjs --all"]);
});

test("AC-5 P-2 other fence languages are not commands", () => {
  const body = "```json\n{\"run\": \"pnpm build\"}\n```\n```ts\nawait run(\"pnpm build\");\n```\n```diff\n+ pnpm build\n```\n";
  assert.deepEqual(operatorCommands(body), []);
});

test("AC-5 P-3 console fences keep only prompted lines", () => {
  const body = "```console\n$ node scripts/backfill.mjs --dry-run\nbackfilled 3 rows\n> continuing\n```\n";
  assert.deepEqual(operatorCommands(body), ["node scripts/backfill.mjs --dry-run"]);
});

test("AC-5 P-6 P-7 inline code is a command only on a run, execute or invoke line and only when it reads as a command", () => {
  const body = [
    "After deploy, run `pnpm exec tsx scripts/repair.ts --org acme` once.",
    "Execute `./scripts/rotate.sh` if keys leak.",
    "The change lives in `scripts/repair.ts` and the `--org` flag.",
    "Run the check in `plugins/vibe/lib/handoff/scripts/proof-receipts.mjs`.",
    "We ran `pnpm test` locally.",
  ].join("\n");
  assert.deepEqual(operatorCommands(body), ["pnpm exec tsx scripts/repair.ts --org acme", "./scripts/rotate.sh"]);
});

test("AC-5 P-8 P-9 placeholders stay literal and test-plan commands count like any other", () => {
  const body = "## Test plan\n```bash\nnode --test plugins/vibe/lib/handoff/scripts/proof-parsers.test.mjs\n```\n## Recovery\n```bash\nnode scripts/repair.mjs --session <id> ...\n```\n";
  assert.deepEqual(operatorCommands(body), [
    "node --test plugins/vibe/lib/handoff/scripts/proof-parsers.test.mjs",
    "node scripts/repair.mjs --session <id> ...",
  ]);
});

test("AC-6 T-1 T-2 a changed line belongs to the nearest it or test case, including modifiers and each tables, never a describe", () => {
  const source = [
    "import { add } from './add.mjs';", // 1
    "describe('math', () => {", // 2
    "  it('adds two numbers', () => {", // 3
    "    expect(add(1, 2)).toBe(3);", // 4
    "  });", // 5
    "  test.only(\"subtracts\", () => {", // 6
    "    expect(1 - 1).toBe(0);", // 7
    "  });", // 8
    "  it.each([[1, 1]])(`doubles %i`, (a, b) => {", // 9
    "    expect(a).toBe(b);", // 10
    "  });", // 11
    "});", // 12
  ].join("\n");
  assert.deepEqual(changedTestCases("math.test.ts", source, [4, 7, 10]), { cases: ["adds two numbers", "subtracts", "doubles %i"], fileLevel: false });
  assert.deepEqual(changedTestCases("math.test.ts", source, [2]), { cases: [], fileLevel: true });
});

test("AC-6 T-3 T-4 pytest cases at any indent; a line before any case is file-level", () => {
  const source = [
    "import pytest", // 1
    "", // 2
    "def test_gate_refuses():", // 3
    "    assert True", // 4
    "class TestRuns:", // 5
    "    async def test_matching_run(self):", // 6
    "        assert True", // 7
  ].join("\n");
  assert.deepEqual(changedTestCases("tools/python/test_gate.py", source, [1, 4, 7]),
    { cases: ["test_gate_refuses", "test_matching_run"], fileLevel: true });
});

test("AC-6 T-7 case-looking text inside a string is not a case header", () => {
  const source = [
    "test('real case', () => {", // 1
    "  const sample = \"it('phantom', () => {})\";", // 2
    "  const matches = matcher.test('sample input');", // 3
    "  expect(matches && sample).toBeTruthy();", // 4
    "});", // 5
  ].join("\n");
  assert.deepEqual(changedTestCases("sample.test.mjs", source, [2, 3, 4]), { cases: ["real case"], fileLevel: false });
});

test("AC-6 T-8 T-9 a helper after a case is file-level and a blank changed line belongs to nothing", () => {
  const source = [
    "test('first case', () => {", // 1
    "  assert.ok(fixture());", // 2
    "});", // 3
    "", // 4
    "function fixture() {", // 5
    "  return { flagKeys: { surfaces: [] } };", // 6
    "}", // 7
  ].join("\n");
  assert.deepEqual(changedTestCases("helper.test.mjs", source, [6]), { cases: [], fileLevel: true });
  assert.deepEqual(changedTestCases("helper.test.mjs", source, [4]), { cases: [], fileLevel: false });
  const python = "def test_one():\n    assert True\n\ndef helper():\n    return 1\n";
  assert.deepEqual(changedTestCases("test_mod.py", python, [5]), { cases: [], fileLevel: true });
});

test("AC-6 T-10 a deletion-only hunk inside a case marks that case; one between cases marks nothing", () => {
  const source = "test('keeps', () => {\n  assert.ok(1);\n  assert.ok(2);\n});\ntest('next', () => {});\n";
  assert.deepEqual(changedTestCases("del.test.mjs", source, [], [2]), { cases: ["keeps"], fileLevel: false });
  assert.deepEqual(changedTestCases("del.test.mjs", source, [], [4]), { cases: [], fileLevel: false });
});

test("AC-6 T-12 T-13 a regex literal's brackets never end or extend a case; division is not a regex", () => {
  const closing = ["test('a', () => {", "  assert.match(x, /\\)\\)/);", "  assert.equal(1, 1);", "});", "test('b', () => {", "  assert.equal(2, 2);", "});", ""].join("\n");
  assert.deepEqual(changedTestCases("x.test.mjs", closing, [3, 6]), { cases: ["a", "b"], fileLevel: false }, "a line after `/\\)\\)/` stays in its case");
  const opening = ["test('a', () => {", "  assert.match(x, /\\(|[)]/);", "});", "", "function helper() {", "  return 1;", "}", ""].join("\n");
  assert.deepEqual(changedTestCases("x.test.mjs", opening, [6]), { cases: [], fileLevel: true }, "a helper after `/\\(/` is file-level");
  const division = ["test('a', () => {", "  const y = f(4 / g(2), 1) / 3;", "  assert.equal(y, 2);", "});", "helper();", ""].join("\n");
  assert.deepEqual(changedTestCases("x.test.mjs", division, [3, 5]), { cases: ["a"], fileLevel: true });
});

test("AC-6 T-14 a template literal's nested template, quote or slash never ends or extends a case", () => {
  const nested = ["test('a', () => {", "  const want = `^${escape(`vibe's hooks (${name}) at /x`)}`;", "  assert.match(text, new RegExp(want));", "});",
    "test('b', () => {", "  assert.equal(2, 2);", "});", ""].join("\n");
  assert.deepEqual(changedTestCases("x.test.mjs", nested, [3, 6]), { cases: ["a", "b"], fileLevel: false });
  const helperAfter = ["test('a', () => {", "  const want = `^${escape(`vibe's hooks (${name}) at /x`)}`;", "  assert.match(text, new RegExp(want));", "});", "",
    "function escape(text) {", "  return text.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&');", "}", ""].join("\n");
  assert.deepEqual(changedTestCases("x.test.mjs", helperAfter, [7]), { cases: [], fileLevel: true }, "the helper after the case is file-level");
});

test("AC-6 the -U0 reader returns added lines and deletion points per file", () => {
  const diff = "diff --git a/x.test.mjs b/x.test.mjs\n--- a/x.test.mjs\n+++ b/x.test.mjs\n@@ -3,0 +4,2 @@\n+a\n+b\n@@ -9,2 +11,0 @@\n-c\n-d\n";
  assert.deepEqual(addedLineNumbers(diff).get("x.test.mjs"), { added: [4, 5], deleted: [11] });
});

/** A change to another case keeps what a case's proof depends on; a change to code outside every case never does. */
test("AC-6 a case's proof depends on its own text and its file's code outside other cases", () => {
  const file = "deps.test.tsx";
  const source = [
    "// @vitest-environment jsdom", // 0
    "import { expect, it, test } from 'vitest';", // 1
    "const pattern = /a/;", // 2
    "const matches = () => pattern.test('seed');", // 3
    "const fixture = `a b`;", // 4
    "function read() { return fixture; }", // 5
    "const shared = () => { expect(read()).toBe(1); };", // 6
    "describe('list', () => {", // 7
    "  beforeEach(() => reset());", // 8
    "  test('own', () => { expect(<b> x</b>).toBe(1); });", // 9
    "  test('other', async () => { expect(2).toBe(2); });", // 10
    "});", // 11
    "test('outer', async (t) => {", // 12
    "  const row = 1; const check = async () => { await t.test('checked', () => { load(1); }); };", // 13
    "  await t.test('inner', () => { expect(row).toBe(1); });", // 14
    "  await t.test('sibling', () => { expect(row).toBe(1); });", // 15
    "});", // 16
    "test('shares', shared);", // 17
    "it('last', () => {}); const after = 1;", // 18
    "cli.test('seed');", // 19
    "const run = () => cli.test('load', () => load(1));", // 20
    "/* v1 */ const version = 1;", // 21
    "async function helper(t) { await t.test('inner seed', () => { load(1); }); }", // 22
    "const prepare = () => { cli.test('seed', () => { load(1); }); };", // 23
    "beforeAll(() => { cli.test('hooked', () => { load(1); }); });", // 24
    "class Page { open() { cli.test('opened', () => { load(1); }); } }", // 25
    "class Setup { static { cli.test('static', () => { load(1); }); } }", // 26
    "const grouped = describe('used', () => { test('grouped', () => { load(1); }); });", // 27
    "describe.skipIf(slow).each([1])('a %s', () => { describe('b', () => { test('deep', () => { load(1); }); }); });", // 28
    "test.describe('c', () => { suite('d', () => { test('runner', () => { load(1); }); }); });", // 29
    "describe.each`a`('e', function () { test('tagged', () => { load(1); }); });", // 30
    "// note v1", // 31
    "test('noted', () => {});", // 32
    "// @vitest-environment happy-dom", // 33
    "test('dom', () => {});", // 34
    "/* @vitest-environment-options { \"url\": \"a\" } */", // 35
    "test('options', () => {});", // 36
    "// @jest-environment ./env-a.js", // 37
    "test('jest', () => {});", // 38
    "suite.before(() => { cli.test('a', () => { load(1); }); });", // 39
    "describe.beforeAll(() => { cli.test('b', () => { load(1); }); });", // 40
    "test.describe.beforeEach(() => { cli.test('c', () => { load(1); }); });", // 41
    "describe('then', () => {}).then(() => { cli.test('d', () => { load(1); }); });", // 42
    "describe.skipIf(() => { cli.test('e', () => { load(1); }); });", // 43
    "describe('f', prepare)(() => { cli.test('f', () => { load(1); }); });", // 44
    "describe.only.skip.todo.concurrent.sequential.shuffle('g', () => { test('g1', () => { load(1); }); });", // 45
    "test.describe.serial.parallel.fixme.expectFailure('h', () => { test('h1', () => { load(1); }); });", // 46
    "describe.runIf(slow).for([1])('i', () => { test('i1', () => { load(1); }); });", // 47
    "/* @module-tag slow/a */", // 48
    "test('tagged module', () => {});", // 49
    "describe.around(slow)('j', () => { cli.test('j1', () => { load(1); }); });", // 50
  ];
  const edit = (line, from, to) => source.map((text, index) => index === line ? text.replace(from, to) : text).join("\n");
  const deps = (text, name) => caseDependencies(file, text, name);
  const same = [
    ["another case's body", edit(10, "2).toBe(2", "3).toBe(3"), "own"],
    ["a case added with its comment and blank lines", edit(11, "});", "\n\n  // more\n  it.each([1])('new %s', (n) => { expect(n).toBe(1); });\n});"), "own"],
    ["another case removed", edit(10, source[10], ""), "own"],
    ["a nested case elsewhere", edit(14, "row).toBe(1", "row).toBe(2"), "own"],
    ["a case beside shared code on one line", edit(18, "() => {}", "() => { expect(1).toBe(1); }"), "own"],
    ["a sibling subtest", edit(15, "row).toBe(1", "row).toBe(2"), "inner"],
    ["a case in nested suites with factories", edit(28, "load(1)", "load(2)"), "own"],
    ["a case added in a nested suite", edit(28, "test('deep'", "test('added', () => { load(1); }); test('deep'"), "own"],
    ["a case in a runner's own suite", edit(29, "load(1)", "load(2)"), "own"],
    ["a case in a tagged suite's function expression", edit(30, "load(1)", "load(2)"), "own"],
    ["a case in a suite with modifiers", edit(45, "load(1)", "load(2)"), "own"],
    ["a case in a runner's suite with modifiers", edit(46, "load(1)", "load(2)"), "own"],
    ["a case in a suite from two factories", edit(47, "load(1)", "load(2)"), "own"],
    ["an ordinary comment above another case", edit(31, "v1", "v2"), "own"],
    ["reformatting between tokens", edit(2, "const pattern = /a/;", "const  pattern =\n  /a/;"), "own"],
  ];
  for (const [why, text, name] of same) assert.equal(deps(text, name), deps(source.join("\n"), name), why);
  const different = [
    ["its own body", edit(9, "toBe(1)", "toBe(2)"), "own"],
    ["rendered space in its JSX", edit(9, "<b> x", "<b>x"), "own"],
    ["the file's environment comment", edit(0, "jsdom", "node"), "own"],
    ["an import", edit(1, "expect, ", "expect, vi, "), "own"],
    ["a helper that returns a matcher's test", edit(3, "'seed'", "'other'"), "own"],
    ["space inside a template", edit(4, "a b", "a  b"), "own"],
    ["a line break that ends a return", edit(5, "return fixture", "return\nfixture"), "own"],
    ["a callback shared by cases", edit(6, "toBe(1)", "toBe(2)"), "own"],
    ["a hook in its block", edit(8, "reset()", "clear()"), "own"],
    ["shared code on a case's line", edit(18, "after = 1", "after = 2"), "own"],
    ["a setup call that only looks like a case", edit(19, "'seed'", "'other'"), "own"],
    ["a helper that returns a call with a callback", edit(20, "load(1)", "load(2)"), "own"],
    ["a helper's own subtest", edit(22, "load(1)", "load(2)"), "own"],
    ["a helper's call that looks like a case", edit(23, "load(1)", "load(2)"), "own"],
    ["a hook's call that looks like a case", edit(24, "load(1)", "load(2)"), "own"],
    ["a method's call that looks like a case", edit(25, "load(1)", "load(2)"), "own"],
    ["a static block's call that looks like a case", edit(26, "load(1)", "load(2)"), "own"],
    ["a suite whose value is used", edit(27, "load(1)", "load(2)"), "own"],
    ["a helper beside a subtest in their case", edit(13, "load(1)", "load(2)"), "inner"],
    ["a hook on suite", edit(39, "load(1)", "load(2)"), "own"],
    ["a hook on describe", edit(40, "load(1)", "load(2)"), "own"],
    ["a hook on a runner's suite", edit(41, "load(1)", "load(2)"), "own"],
    ["a method of what a suite returns", edit(42, "load(1)", "load(2)"), "own"],
    ["a factory's own argument", edit(43, "load(1)", "load(2)"), "own"],
    ["a call of what a suite returns", edit(44, "load(1)", "load(2)"), "own"],
    ["a call that is not a known factory", edit(50, "load(1)", "load(2)"), "own"],
    ["a module tag above another case", edit(48, "slow/a", "slow/b"), "own"],
    ["an environment directive above another case", edit(33, "happy-dom", "node"), "own"],
    ["an environment's options above another case", edit(35, "\"a\"", "\"b\""), "own"],
    ["a Jest environment above another case", edit(37, "env-a", "env-b"), "own"],
    ["a comment on shared code", edit(21, "v1", "v2"), "own"],
    ["a subtest's enclosing setup", edit(13, "row = 1", "row = 2"), "inner"],
    ["a subtest of its own", edit(14, "row).toBe(1", "row).toBe(2"), "outer"],
    ["another case of the same name", edit(10, "'other'", "'own'"), "own"],
  ];
  for (const [why, text, name] of different) assert.notEqual(deps(text, name), deps(source.join("\n"), name), why);
  const bare = (environment) => `// @vitest-environment ${environment}\ntest('first', () => {});\ntest('own', () => {});\n`;
  assert.notEqual(deps(bare("jsdom"), "own"), deps(bare("node"), "own"), "the header above another case");
  // Vitest reads a module tag only right after `//` or `*`, and an environment directive after anything.
  const lines = (...comment) => `test('first', () => {});\n${comment.join("\n")}\ntest('second', () => {});\ntest('own', () => {});\n`;
  for (const [why, from, to] of [
    ["a line comment", ["// note @module-tag a"], ["// @module-tag a"]],
    ["a block comment", ["/* note @module-tag a */"], ["/* @module-tag a */"]],
    ["a JSDoc line", ["/**", " * note @module-tag a", " */"], ["/**", " * @module-tag a", " */"]],
    ["a comment after a bare module tag", ["// note", "// @module-tag", "// note @module-tag a"], ["// note", "// @module-tag", "// @module-tag a"]],
    ["a comment after a bare environment directive", ["// @vitest-environment", "// note @module-tag a"], ["// @vitest-environment", "// @module-tag a"]],
  ]) assert.notEqual(deps(lines(...from), "own"), deps(lines(...to), "own"), `a module tag that became one in ${why}`);
  assert.notEqual(deps(lines("// note @module-tag a"), "own"), deps(lines("// note @module-tag b"), "own"), "a tag with no marker still counts");
  for (const name of ["vitest", "jest"]) {
    assert.equal(deps(lines(`// note @${name}-environment jsdom`), "own"), deps(lines(`// @${name}-environment jsdom`), "own"), name);
  }
  assert.equal(deps(source.join("\n"), "absent"), null);
  assert.equal(deps("test('own', () => {", "own"), null, "a file that cannot be parsed");
});

test("AC-6 every same-named case counts, and a Python file is taken whole", () => {
  const twice = (second) => `test('a', () => { one(); });\ntest('a', () => { ${second}(); });\n`;
  assert.notEqual(caseDependencies("x.test.mjs", twice("two"), "a"), caseDependencies("x.test.mjs", twice("three"), "a"));
  const python = (body) => `def test_client():\n    return ${body}\n\ndef test_own(test_client):\n    assert test_client\n`;
  assert.notEqual(caseDependencies("test_x.py", python(1), "test_own"), caseDependencies("test_x.py", python(2), "test_own"), "a fixture named like a case");
  assert.equal(caseDependencies("test_x.py", python(1), "test_absent"), null);
});

test("Vitest JSON supplies case status without falling back to a selecting command", () => {
  const output = JSON.stringify({ testResults: [{ name: "/checkout/src/example.test.ts", assertionResults: [
    { fullName: "example fails", status: "failed" },
    { fullName: "example passes", status: "passed" },
  ] }] });
  assert.equal(caseFailed(output, "example fails", "vitest run"), true);
  assert.equal(caseFailed(output, "example passes", "vitest run -t 'example passes'"), false);
  assert.equal(caseFailed("Error: exit code: 1", "example fails", "vitest run -t 'example fails'"), false);
});

test("a failure name that fills a placeholder title's rows is that case's failure", () => {
  for (const [title, reported] of [
    ["adds %s and %d", "adds 1 and 2"],
    ["adds %i to %j", 'adds 3 to {"a":1}'],
    ["renders $label at $size.px", "renders Save at 12"],
    ["scratch volume ${created ? 'kept' : 'removed'} at ${at}", "scratch volume kept at 18:49"],
    ["costs 100%% of %s", "costs 100% of the limit"],
  ]) {
    for (const line of [`× ${reported} 4ms`, ` FAIL  src/rows.test.ts > rows > ${reported}`, `  ● rows › ${reported}`, `✖ ${reported} (0.4ms)`, `not ok 2 - ${reported}`]) {
      assert.equal(caseFailed(line, title, "vitest run"), true, `${title} / ${line}`);
    }
  }
});

test("a filled name whose own text differs from the title stays unattributed", () => {
  for (const [title, reported] of [
    ["adds %s and %s", "subtracts 1 and 2"],
    ["adds %s and %s", "adds 1 or 2"],
    ["renders $label", "hides Save"],
    ["volume ${state} at start", "volume kept at the end"],
  ]) {
    assert.equal(caseFailed(`× ${reported} 4ms`, title, "vitest run"), false, `${title} / ${reported}`);
  }
  // A title made only of placeholders would match every failure, so it matches only itself.
  for (const title of ["%s", "$name", "${row.name}", "%s %s"]) {
    assert.equal(caseFailed("× any other case 4ms", title, "vitest run"), false, title);
    assert.equal(caseFailed(`× ${title} 4ms`, title, "vitest run"), true, title);
  }
});

test("an open placeholder at a title's start or end never takes a sibling case's own failure", () => {
  const siblings = ["renders %s", "%s is saved", "renders the header", "the draft is saved", "renders %s twice"];
  for (const [title, reported] of [["renders %s", "renders the header"], ["%s is saved", "the draft is saved"], ["renders %s", "renders a row twice"]]) {
    assert.equal(caseFailed(`× ${reported} 4ms`, title, "vitest run", siblings), false, `${title} / ${reported}`);
  }
  assert.equal(caseFailed("× renders the footer 4ms", "renders %s", "vitest run", siblings), true, "a filled row of its own still counts");
  assert.equal(caseFailed("× the form is saved 4ms", "%s is saved", "vitest run", siblings), true);
});

test("a plain title keeps exact attribution", () => {
  const title = "adds two numbers";
  assert.equal(caseFailed("× outer > adds two numbers 4ms", title, "vitest run"), true);
  for (const reported of ["adds two numbers twice", "adds 2 numbers", "subtracts two numbers"]) {
    assert.equal(caseFailed(`× ${reported} 4ms`, title, "vitest run"), false, reported);
  }
  assert.equal(parameterizedCase("x.test.mjs", `test('${title}', () => { add(1, 2); });\n`, title), false);
});

test("a case run once per row is parameterized: placeholders, an each factory, a loop, or one title shared by several cases", () => {
  const file = "rows.test.ts";
  const cases = {
    "test.each([[1, 2]])('adds %s and %s', (a, b) => {\n  expect(add(a, b)).toBe(3);\n});\n": "adds %s and %s",
    "it.each([[1], [2]])('adds a row', (n) => {\n  expect(n).toBeTruthy();\n});\n": "adds a row",
    "for (const [a, b] of rows) {\n  test('adds each row', () => {\n    expect(add(a, b)).toBe(3);\n  });\n}\n": "adds each row",
    "describe('rows', () => {\n  rows.forEach((row) => {\n    it('adds the row', () => {\n      expect(row).toBeTruthy();\n    });\n  });\n});\n": "adds the row",
    "describe.each([1, 2])('size %s', (size) => {\n  it('fits', () => {\n    expect(size).toBeTruthy();\n  });\n});\n": "fits",
    "test('same', () => { one(); });\ntest('same', () => { two(); });\n": "same",
  };
  for (const [source, name] of Object.entries(cases)) assert.equal(parameterizedCase(file, source, name), true, source);
  const plain = "describe('rows', () => {\n  const doubled = rows.map((row) => row * 2);\n  for (const row of rows) check(row);\n  it('adds once', () => {\n    expect(doubled).toBeTruthy();\n  });\n});\n";
  assert.equal(parameterizedCase(file, plain, "adds once"), false, "a loop beside the case, not around it");
  assert.equal(parameterizedCase(file, plain, "absent"), false);
});

test("a parameterized case's text and dependencies change only when its own rows or shared code change", () => {
  const file = "rows.test.ts";
  const source = (rows, sibling) => [
    "import { expect, test } from 'vitest';",
    `test.each(${rows})('adds %s and %s', (a, b, sum) => {`,
    "  expect(a + b).toBe(sum);",
    "});",
    `test('sibling', () => { expect(${sibling}).toBe(1); });`,
    "",
  ].join("\n");
  const base = source("[[1, 2, 3]]", 1);
  const name = "adds %s and %s";
  assert.ok(caseText(file, base, name));
  assert.equal(caseText(file, source("[[1, 2, 3]]", 2), name), caseText(file, base, name));
  assert.equal(caseDependencies(file, source("[[1, 2, 3]]", 2), name), caseDependencies(file, base, name), "a sibling's edit leaves the proof standing");
  assert.notEqual(caseText(file, source("[[1, 2, 3], [2, 2, 4]]", 1), name), caseText(file, base, name));
  assert.notEqual(caseDependencies(file, source("[[1, 2, 3], [2, 2, 4]]", 1), name), caseDependencies(file, base, name), "its own rows expire it");
});

test("quoted and escaped titles resolve by the runner's spelling", () => {
  const source = String.raw`test('the program\'s record \\files', () => {});
test("a writer's record", () => {});`;
  assert.match(caseText("checks.test.mjs", source, "the program's record \\files"), /program/);
  assert.match(caseText("checks.test.mjs", source, "a writer's record"), /writer/);
});

test("the Playwright list reporter attributes the named failure and excludes its sibling", () => {
  const output = "  ✘  1 [electron] › test/e2e/shelf.spec.ts:12:4 › shelf › saves a draft (2.5s)";
  assert.equal(caseFailed(output, "saves a draft", ""), true);
  assert.equal(caseFailed(output, "opens a draft", "playwright test --grep 'opens a draft'"), false);
  assert.equal(caseFailed("partial runner output", "saves a draft", "playwright test -g 'saves a draft'"), true);
});
