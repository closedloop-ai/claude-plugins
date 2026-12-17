import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\s+/g, " ");
const skill = () => read("../SKILL.md");
const agent = () => read("../../../agents/vibe-test-author.md");
const writer = () => read("../../../agents/vibe-change-worker.md");

test("AC-1: dispatches a separate proof author from the plan by default", () => {
  const build = skill().split("## 5. Build loop")[1].split("## 6. Deploy each change")[0];
  assert.match(build, /For backend, database, concurrency or transaction work, the writer returns `PLAN` with `data\.testAuthor` before source edits/);
  const dispatch = "Start `../../agents/vibe-test-author.md` by default, without a pull-request or `testsRequired` grant";
  assert.ok(build.includes(dispatch));
  assert.ok(build.indexOf(dispatch) < build.indexOf("The writer implements in dependency order"));
  assert.match(build, /Claude launcher mode `request`.*native Codex helper/);
  assert.match(build, /separate proof branch and worktree at the pre-build head and an exclusive allowlist of new test files/);
  assert.match(build, /Resume the same writer with the proof or record what could not run and continue/);
  assert.match(writer(), /return `PLAN` with `data\.testAuthor` containing the pre-build SHA, criteria, warnings, failure inventory and disjoint new test paths/);
});

test("AC-2: exercises production callers and real database behavior", () => {
  const brief = agent();
  assert.match(brief, /production entry points against a fresh disposable real database/);
  assert.match(brief, /Mock only external boundaries/);
  assert.match(brief, /Never mock the ORM, transactions, locks, or the module under test/);
  assert.match(brief, /transitive integration callers that reach changed locks or contracts/);
  assert.match(brief, /Edit only allowlisted new test files/);
});

test("AC-3: reports each test and proves a passing fix can fail", () => {
  const brief = agent();
  assert.match(brief, /each test as file, case, invariant, exact head SHA, command and pass\/fail/);
  assert.match(brief, /Preserve red evidence before fixes/);
  assert.match(brief, /For each passing test guarding a fix, record the isolated fix revert, assertion that fails, and pass after restore/);
  assert.match(brief, /report a missing or ineffective mutation as a gap/);
});

test("AC-5: independent proof replaces the default for ticket-branch test authoring", () => {
  const queue = read("../references/quality-loop.md").split("## One persistent writer and a serial queue")[1];
  assert.match(queue, /The test-author's proof stays on its separate branch until the writer integrates it there/);
  const change = writer();
  assert.match(change, /Use the test-author's red results to drive repairs and rerun its tests on the fix/);
  assert.match(change, /For uncovered modes: With test-authoring authorization, write each failure-mode integration test first/);
  assert.match(change, /Before building, apply `vibe-database-reviewer\.md`'s "Design assessment within the team pass"/);
});
