import assert from "node:assert/strict";
import test from "node:test";
import { addedLineNumbers, changedTestCases, operatorCommands } from "./proof-parsers.mjs";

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
    "  expect(sample).toBeTruthy();", // 3
    "});", // 4
  ].join("\n");
  assert.deepEqual(changedTestCases("sample.test.mjs", source, [2, 3]), { cases: ["real case"], fileLevel: false });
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
