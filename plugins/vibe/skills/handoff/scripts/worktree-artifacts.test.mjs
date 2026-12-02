// A writer refused writes under the git directory keeps the change log and decision table in the provider's folder of
// its worktree. These run the gates that read them against both places.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { localPlanPaths } from "../../vibe/scripts/local-plans.mjs";
import { git, makeHome, PROVIDER_BINDING, runNode, SYMPHONY_PATH_POLICY, makeCheckout, seedAlignedDecisionTable } from "../../vibe/scripts/test-fixtures.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { createGuardrailsGate } from "./guardrails-gate.mjs";
import { put } from "./diff-rules-test-fixture.mjs";
import { runDiffRules } from "./diff-rules.mjs";

const { decisionTableProblems } = await vibeCore("lib/handoff/scripts/decision-table-gate.mjs");
const { proofGateProblems, writeMutantInventory } = await vibeCore("lib/handoff/scripts/proof-receipts.mjs");
const { sourceIdentity } = await vibeCore("lib/vibe/scripts/tested-head.mjs");
const FOLDER = ".closedloop-ai";
const LOG = `${FOLDER}/vibe-changes.md`;
const SQL = "packages/database/prisma/migrations/20261201000000_fresh/migration.sql";
const SQL_TEST = "packages/database/__tests__/fresh.test.ts";
const RECORD = `Migration test: 20261201000000_fresh: ${SQL_TEST}\n`;
const TABLE = "# Session\n\n## Verification Findings\n\n- Checked callers.\n\n## Adversarial Review\n\n- Checked inputs.\n\n## Fixes Applied\n\n- None required.\n\n## Frozen Behavior\n\n- DT-1\n\n## Final Alignment Status\n\nAligned\n";

/** A committed checkout whose folder is ignored, as the repositories the provider serves ignore it. */
function repo(t, files = {}) {
  const { root, home, cleanup } = makeHome("vibe-worktree-artifacts-");
  t.after(cleanup);
  const checkout = path.join(root, "wt");
  git(root, ["init", "--quiet", "--initial-branch=main", checkout], home);
  put(checkout, { ".gitignore": `/${FOLDER}\n/linked\n`, ...files });
  git(checkout, ["add", "-A"], home);
  git(checkout, ["commit", "--quiet", "-m", "base"], home);
  const base = git(checkout, ["rev-parse", "HEAD"], home);
  const commit = (...paths) => {
    git(checkout, ["add", "-f", ...paths], home);
    git(checkout, ["commit", "--quiet", "-m", "session"], home);
  };
  return { checkout, home, base, commit, git: (...args) => git(checkout, args, home) };
}

/** Whether the migration rule read a log with its record. */
function recorded({ checkout, base }) {
  const rules = runDiffRules({ worktree: checkout, base, isFrozenStory: () => false, binding: PROVIDER_BINDING });
  return !rules.blocking.some(({ rule }) => rule === "migration-test");
}

function migration(t) {
  const fixture = repo(t);
  put(fixture.checkout, { [SQL]: "CREATE TABLE \"fresh\" (id int);\n", [SQL_TEST]: "test();\n" });
  fixture.commit("packages");
  return fixture;
}

test("the diff rules read the untracked change log in the worktree over the one in the git directory", (t) => {
  const fixture = migration(t);
  put(fixture.checkout, { ".git/vibe-changes.md": "No record.\n", [LOG]: RECORD });
  assert.equal(recorded(fixture), true);
});

test("with no worktree copy the diff rules read the git directory's change log", (t) => {
  const fixture = migration(t);
  assert.equal(recorded(fixture), false);
  put(fixture.checkout, { ".git/vibe-changes.md": RECORD });
  assert.equal(recorded(fixture), true);
});

/** Each way a worktree copy must not count: [name, place(fixture, file, text)]. */
const REFUSED = [
  ["tracked", (fixture, file, text) => { put(fixture.checkout, { [file]: text }); fixture.commit(file); }],
  ["staged and never committed", (fixture, file, text) => { put(fixture.checkout, { [file]: text }); fixture.git("add", "-f", file); }],
  ["committed and then dropped from the index", (fixture, file, text) => {
    put(fixture.checkout, { [file]: text });
    fixture.commit(file);
    fixture.git("rm", "--cached", "--quiet", file);
  }],
  ["tracked with other letter case", (fixture, file, text) => {
    put(fixture.checkout, { [file]: text });
    const blob = fixture.git("hash-object", "-w", file);
    fixture.git("update-index", "--add", "--cacheinfo", `100644,${blob},${file.replace(FOLDER, ".ClosedLoop-AI")}`);
  }],
  ["a symlink", (fixture, file, text) => {
    put(fixture.checkout, { [`linked/${path.basename(file)}`]: text });
    mkdirSync(path.dirname(path.join(fixture.checkout, file)), { recursive: true });
    symlinkSync(path.join(fixture.checkout, "linked", path.basename(file)), path.join(fixture.checkout, file));
  }],
  ["in a symlinked folder", (fixture, file, text) => {
    put(fixture.checkout, { [file]: text });
    mkdirSync(path.join(fixture.checkout, "linked"), { recursive: true });
    renameSync(path.join(fixture.checkout, FOLDER), path.join(fixture.checkout, "linked", "folder"));
    symlinkSync(path.join(fixture.checkout, "linked", "folder"), path.join(fixture.checkout, FOLDER));
  }],
  ["a directory", (fixture, file) => mkdirSync(path.join(fixture.checkout, file), { recursive: true })],
];

for (const [name, place] of REFUSED) {
  test(`a worktree change log that is ${name} is ignored`, (t) => {
    const fixture = migration(t);
    place(fixture, LOG, RECORD);
    assert.equal(recorded(fixture), false, "the copy's record does not count");
    put(fixture.checkout, { ".git/vibe-changes.md": RECORD });
    assert.equal(recorded(fixture), true, "the git directory's log is still read");
  });

  test(`a worktree decision table that is ${name} is ignored`, (t) => {
    const fixture = repo(t);
    const recordedTable = localPlanPaths(fixture.checkout, { binding: null }).decisionTable;
    place(fixture, `${FOLDER}/decision-tables/${path.basename(recordedTable)}`, TABLE);
    assert.deepEqual(decisionTableProblems(fixture.checkout), [`${path.basename(recordedTable)}: the session decision table is missing`]);
    mkdirSync(path.dirname(recordedTable), { recursive: true });
    writeFileSync(recordedTable, TABLE);
    assert.deepEqual(decisionTableProblems(fixture.checkout), []);
  });
}

const INVENTORY = "\n## Mutant Inventory\n\n| Test file | Case | Mutation | Outcome |\n| --- | --- | --- | --- |\n| `src/a.test.mjs` | adds | add subtracts | killed |\n";
const NO_INVENTORY = "the session decision table has no ## Mutant Inventory section for the mutation log's runs that still hold (proof-receipts.mjs inventory)";

/** Log one killed mutant on the current tree, so the gate requires the inventory that lists it. */
function logMutant(fixture) {
  put(fixture.checkout, { ".git/vibe-proof-receipt.json": JSON.stringify({ mutationLog: [{ path: "src/a.test.mjs", case: "adds",
    mutation: "add subtracts", outcome: "killed", restoredExit: 0, treeSha256: sourceIdentity(fixture.checkout).treeSha256 }] }) });
}

/** What the proof gate says about the mutant inventory of the table it reads. */
function inventoryProblems(fixture) {
  return proofGateProblems(fixture.checkout, { base: fixture.git("rev-parse", "HEAD") }).filter((problem) => /mutant inventory|Mutant Inventory/.test(problem));
}

for (const [name, place] of REFUSED) {
  test(`a worktree decision table that is ${name} holds no mutant inventory`, (t) => {
    const fixture = repo(t);
    const recordedTable = localPlanPaths(fixture.checkout, { binding: null }).decisionTable;
    place(fixture, `${FOLDER}/decision-tables/${path.basename(recordedTable)}`, `${TABLE}${INVENTORY}`);
    logMutant(fixture);
    assert.deepEqual(inventoryProblems(fixture), [NO_INVENTORY], "the copy's rows do not count");
    assert.equal(writeMutantInventory(fixture.checkout).table, recordedTable, "the inventory is written to the table the gate reads");
    assert.deepEqual(inventoryProblems(fixture), []);
  });
}

test("the mutant inventory is written to and checked in the untracked worktree table the decision-table gate reads", (t) => {
  const fixture = repo(t);
  const recordedTable = localPlanPaths(fixture.checkout, { binding: null }).decisionTable;
  const copy = `${FOLDER}/decision-tables/${path.basename(recordedTable)}`;
  mkdirSync(path.dirname(recordedTable), { recursive: true });
  writeFileSync(recordedTable, `${TABLE.replace("\nAligned", "\nNot aligned")}${INVENTORY}`);
  put(fixture.checkout, { [copy]: TABLE });
  logMutant(fixture);
  assert.deepEqual(decisionTableProblems(fixture.checkout), [], "ROOT the gate reads the worktree table");
  assert.deepEqual(inventoryProblems(fixture), [NO_INVENTORY], "the git directory's rows do not count");
  // With no session record the table is named after the checkout's own folder, whatever link names it.
  symlinkSync(fixture.checkout, path.join(path.dirname(fixture.checkout), "other"));
  writeMutantInventory(path.join(path.dirname(fixture.checkout), "other"));
  assert.match(readFileSync(path.join(fixture.checkout, copy), "utf8"), /\| `src\/a\.test\.mjs` \| adds \| add subtracts \| killed \|/);
  assert.deepEqual(inventoryProblems(fixture), []);
  assert.deepEqual(decisionTableProblems(fixture.checkout), []);
});

test("a bound session's worktree table that is a symlink holds no mutant inventory and is never written through", (t) => {
  const fixture = repo(t);
  put(fixture.checkout, { ".git/vibe-session.json": JSON.stringify({ status: "active", slug: "wt", provider: PROVIDER_BINDING }) });
  const { decisionTable, inWorktree } = localPlanPaths(fixture.checkout);
  assert.equal(inWorktree, true);
  put(fixture.checkout, { "linked/table.md": `${TABLE}${INVENTORY}` });
  mkdirSync(path.dirname(decisionTable), { recursive: true });
  symlinkSync(path.join(fixture.checkout, "linked/table.md"), decisionTable);
  logMutant(fixture);
  assert.deepEqual(inventoryProblems(fixture), [NO_INVENTORY]);
  assert.throws(() => writeMutantInventory(fixture.checkout), /not a contained regular file/);
  assert.equal(readFileSync(path.join(fixture.checkout, "linked/table.md"), "utf8"), `${TABLE}${INVENTORY}`);
  assert.equal(existsSync(decisionTable), true);
});

test("the decision-table gate reads the untracked table in the worktree over the one in the git directory", (t) => {
  const fixture = repo(t);
  const recordedTable = localPlanPaths(fixture.checkout, { binding: null }).decisionTable;
  mkdirSync(path.dirname(recordedTable), { recursive: true });
  writeFileSync(recordedTable, TABLE.replace("\nAligned", "\nNot aligned"));
  assert.notDeepEqual(decisionTableProblems(fixture.checkout), [], "with no copy the git directory's table is read");
  put(fixture.checkout, { [`${FOLDER}/decision-tables/${path.basename(recordedTable)}`]: TABLE });
  assert.deepEqual(decisionTableProblems(fixture.checkout), []);
});

test("the receipts stay in the git directory when the change log is the worktree copy", (t) => {
  const host = "apps/app/list-page.tsx";
  const proof = "apps/app/list-page.test.tsx";
  const fixture = repo(t, { [host]: "export const Page = () => null;\n", "apps/app/row.ts": "export const row = 1;\n",
    [proof]: "import { Page } from \"./list-page\";\ntest(\"t\", () => { render(Page); });\n" });
  put(fixture.checkout, { "apps/app/row.ts": "export const row = 2;\n",
    [LOG]: `Fix surface: list page: ${host} -> apps/app/row.ts via ${proof}#t\n`,
    [`${FOLDER}/vibe-pr-evidence.json`]: "{}" });
  const rules = () => runDiffRules({ worktree: fixture.checkout, base: fixture.base, isFrozenStory: () => false, binding: PROVIDER_BINDING });
  assert.ok(rules().blocking.some(({ rule }) => rule === "fix-surface-unreachable"), "the worktree log's claim is read");
  put(fixture.checkout, { ".git/vibe-pr-evidence.json": "not json" });
  assert.throws(rules, SyntaxError, "the git directory's evidence is the one read");
});

test("the guardrails gate reads its Debt lines from the log its diff rules read", (t) => {
  const story = "packages/app/list.stories.tsx";
  const lines = (count) => "export const row = 1;\n".repeat(count);
  const fixture = repo(t, { [story]: lines(920) });
  put(fixture.checkout, { [story]: lines(940), [LOG]: `Debt: size; added: ${story}; reused instead: none; reason: ticketed split\n` });
  const grew = () => createGuardrailsGate().gate({ worktree: fixture.checkout, base: fixture.base }).findings.some(({ message }) => message.startsWith("story grew"));
  assert.equal(grew(), false);
  rmSync(path.join(fixture.checkout, LOG));
  assert.equal(grew(), true);
});

test("the inventory cache key follows the worktree change log", (t) => {
  const fixture = makeHome("vibe-worktree-inventory-");
  t.after(fixture.cleanup);
  const checkout = path.join(fixture.home, "repo");
  makeCheckout({ root: fixture.root, home: fixture.home, checkout,
    files: { "apps/app/page.tsx": "export const page = 1;\n", "vibe-handoff-paths.json": SYMPHONY_PATH_POLICY } });
  const scripts = path.join(import.meta.dirname, "..", "..", "vibe", "scripts");
  const created = runNode(path.join(scripts, "vibe-sessions.mjs"), ["new", "--repo", checkout, "--slug", "copy", "--summary", "copy", "--mode", "seeded",
    "--operator-id", "user-operator", "--operator-email", "operator@example.com"], fixture.home);
  assert.equal(created.status, 0, created.stderr);
  const { worktree } = created.json.session;
  seedAlignedDecisionTable(worktree);
  const exclude = path.resolve(worktree, git(worktree, ["rev-parse", "--git-path", "info/exclude"], fixture.home));
  mkdirSync(path.dirname(exclude), { recursive: true });
  writeFileSync(exclude, `/${FOLDER}/\n`);
  writeFileSync(path.join(worktree, "apps/app/page.tsx"), "export const page = 2;\n");
  const cache = () => runNode(path.join(import.meta.dirname, "handoff-inventory.mjs"), ["--worktree", worktree], fixture.home).json.inventoryCache;
  put(worktree, { [LOG]: "- first\n" });
  assert.equal(cache(), "miss");
  assert.equal(cache(), "hit");
  put(worktree, { [LOG]: "- second\n" });
  assert.equal(cache(), "miss", "a changed worktree log is a different run");
});
