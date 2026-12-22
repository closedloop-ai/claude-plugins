import { fixtureGateOverride } from "./gate-override-test-fixture.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { checkDatabaseChange, classifyDatabaseChange } from "./database-change-gate.mjs";

function history(t, initial, changes) {
  const cwd = mkdtempSync(path.join(tmpdir(), "vibe-db-gate-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  const commit = (files, message) => {
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(cwd, name);
      mkdirSync(path.dirname(file), { recursive: true });
      if (content === null) rmSync(file);
      else writeFileSync(file, content);
    }
    git("add", "-A");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", message);
    return git("rev-parse", "HEAD").trim();
  };
  git("init", "-q");
  return { git, base: commit(initial, "base"), head: commit(changes, "change") };
}

test("refuses invalid refs and failures to obtain the diff or source", t => {
  const input = history(t, { "index.ts": "export const count = 1;" }, { "index.ts": "export const count = 2;" });
  assert.throws(() => classifyDatabaseChange({ ...input, base: "missing-base" }), /base/i);
  assert.throws(() => classifyDatabaseChange({ ...input, head: "missing-head" }), /head/i);
  for (const verb of ["diff", "cat-file"]) {
    assert.throws(() => classifyDatabaseChange({ ...input, git: (...args) => {
      if (args[0] === verb) throw new Error("unreadable");
      return input.git(...args);
    } }), /unreadable/);
  }
  assert.equal(classifyDatabaseChange(input).changes.length, 0);
});

test("classifies ordinary Prisma selects, aliased wrappers, deleted SQL, schema and schedule changes", t => {
  const input = history(t, {
    "src/accounts.ts": "export const load = () => prisma.account.findMany({ select: { id: true } });",
    "src/bridge.ts": "export { load as fetchRows } from './accounts';",
    "src/handler.ts": "import { fetchRows as read } from '@/bridge';\nexport const run = () => read(5);",
    "src/old.ts": "export const result = Prisma.sql`SELECT id FROM users`;",
    "vercel.json": '{"crons":[{"path":"/tick","schedule":"*/5 * * * *"}]}',
    ".github/workflows/nightly.yml": "on:\n  schedule:\n    - cron: '0 3 * * *'\n",
  }, {
    "src/accounts.ts": "export const load = () => prisma.account.findMany({ select: { email: true } });",
    "src/handler.ts": "import { fetchRows as read } from '@/bridge';\nexport const run = () => read(100);",
    "src/old.ts": null,
    "prisma/schema.prisma": "model Account { id Int @id }",
    "vercel.json": '{"crons":[{"path":"/tick","schedule":"* * * * *"}]}',
    ".github/workflows/nightly.yml": "on:\n  schedule:\n    - cron: '0 4 * * *'\n",
  });
  assert.deepEqual(classifyDatabaseChange(input).changes.map(item => item.file), [
    ".github/workflows/nightly.yml", "prisma/schema.prisma", "src/accounts.ts", "src/handler.ts", "src/old.ts", "vercel.json",
  ]);
});

function evidence({ base, head }) {
  const identity = { base, head, seed: "production-shape-v1", run: "bench-123", flag: "query-switch" };
  return {
    workload: {
      base, head, databaseOwner: "DB owner",
      statements: [{ id: "account-read", file: "src/read.ts", benchmark: "large organization",
        callers: [{ id: "web", entryPoint: "src/route.ts:GET", kind: "hot", owner: "accounts team",
          executionsPerMinute: 5, rowsPerExecution: 85, concurrency: 3, evidence: "call graph and route registration" }],
      }],
    },
    cost: {
      ...identity, seedScale: "production", seedEvidence: "published seed manifest", runEvidence: "immutable benchmark log",
      measurements: ["base", "head"].flatMap(version => ["off", "on"].map(flagState => ({
        ...identity, version, flagState, statement: "account-read", benchmark: "large organization",
        elapsedMs: 42, warmMs: [100, 100, 100], uncachedMs: [200, 200, 200],
        explain: [{ Plan: { "Node Type": "Index Scan", "Shared Hit Blocks": 12, "Shared Read Blocks": 0 } }],
      }))),
    },
  };
}

test("requires complete workload and base/head by OFF/ON cost evidence for the selected head", t => {
  const input = history(t, { "src/read.ts": "export const limit = 1;" },
    { "src/read.ts": "export const accounts = () => client.account.findMany({ take: 2 });" });
  const valid = evidence(input);
  assert.deepEqual(checkDatabaseChange(input).problems, ["workload manifest is missing or does not match the selected base and head"]);
  assert.deepEqual(checkDatabaseChange({ ...input, ...valid }).problems, []);
  const unqualifiedSeed = structuredClone(valid);
  unqualifiedSeed.cost.seedScale = "fixture";
  assert.match(checkDatabaseChange({ ...input, ...unqualifiedSeed }).problems.join("\n"), /account-read.*head.*on/i);
  const staleCost = structuredClone(valid);
  staleCost.cost.measurements[3].head = input.base;
  assert.match(checkDatabaseChange({ ...input, ...staleCost }).problems.join("\n"), /account-read.*head.*on/i);
  const staleManifest = structuredClone(valid);
  staleManifest.workload.head = input.base;
  assert.match(checkDatabaseChange({ ...input, ...staleManifest }).problems.join("\n"), /workload manifest/);
  const missingCaller = structuredClone(valid);
  missingCaller.workload.statements[0].callers = [];
  assert.match(checkDatabaseChange({ ...input, ...missingCaller }).problems.join("\n"), /caller/);
  const incomplete = structuredClone(valid);
  incomplete.cost.measurements.pop();
  assert.match(checkDatabaseChange({ ...input, ...incomplete }).problems.join("\n"), /account-read.*head.*on/i);
});

const baseApplicability = "No changed direct SQL to compare. Existing delegated queries retain their text and production callers.";
const flagApplicability = "No production feature flag controls this statement. --scale is a local command argument.";

function offlineEvidence(t) {
  const input = history(t, { "README.md": "fixture" }, {
    "scripts/local-report.ts": "export const report = () => client.account.findMany({ take: 2 });",
  });
  const { workload, cost } = evidence(input);
  const statement = workload.statements[0];
  const [hotCaller] = statement.callers;
  Object.assign(statement, { file: "scripts/local-report.ts", baseApplicability, flagApplicability,
    callers: [{ ...hotCaller, id: "cli", entryPoint: "scripts/local-report.ts:main", kind: "offline", evidence: "manual CLI invocation" }] });
  return { input, workload, cost: { base: cost.base, head: cost.head, measurements: [], applicability: "Local reporting command" }, hotCaller };
}

test("reports offline base and flag cells as N/A with the statement's reasons", async t => {
  const { input, workload, cost } = offlineEvidence(t);
  const result = checkDatabaseChange({ ...input, workload, cost, requiredFlag: "query-switch" });
  assert.deepEqual(result.problems, []);
  assert.equal(result.costApplicability, cost.applicability);
  assert.deepEqual(result.notApplicable, ["base", "head"].flatMap(version => ["off", "on"].map(flagState => ({
    statement: "account-read", version, flagState, status: "N/A",
    reason: version === "base" ? baseApplicability : flagApplicability,
  }))));

  const { databasePublicationProblems } = await import("./database-publication.mjs");
  const worktree = input.git("rev-parse", "--show-toplevel").trim();
  const publication = databasePublicationProblems({ ...input, worktree, binding: null,
    read: () => ({ workload, cost }), policy: { flag: "query-switch" } });
  assert.deepEqual(publication.problems, []);
  assert.deepEqual(publication.notApplicable, result.notApplicable);
  assert.equal(publication.costApplicability, cost.applicability);
});

test("an offline caller alongside a hot caller still requires the full measurement matrix", t => {
  const { input, workload, cost, hotCaller } = offlineEvidence(t);
  workload.statements[0].callers.push(hotCaller);
  const result = checkDatabaseChange({ ...input, workload, cost });
  assert.equal(result.problems.length, 4);
  assert.deepEqual(result.notApplicable, []);
  assert.deepEqual(checkDatabaseChange({ ...input, workload, cost: evidence(input).cost }).problems, []);
});

test("an offline statement needs a non-empty reason on each omitted dimension, and submitted cells still need plans", t => {
  const { input, workload, cost } = offlineEvidence(t);
  for (const [field, version] of [["baseApplicability", "base"], ["flagApplicability", "head"]]) {
    const incomplete = structuredClone(workload);
    incomplete.statements[0][field] = " \t";
    const result = checkDatabaseChange({ ...input, workload: incomplete, cost });
    assert.equal(result.problems.length, 2);
    assert.ok(result.problems.every(problem => problem.includes(`${version} flag`) && problem.includes(field)));
  }
  assert.deepEqual(checkDatabaseChange({ ...input, workload }).problems, []);
  const invalid = { ...cost, measurements: [{ statement: "account-read", version: "head", flagState: "on" }] };
  assert.match(checkDatabaseChange({ ...input, workload, cost: invalid }).problems[0], /head flag on/i);
});

const PROBE = "SELECT EXISTS (SELECT 1 FROM attribution WHERE session_id = $1)";
const TIMEOUT = "SET LOCAL statement_timeout = '5s'";
const READ = "export const accounts = () => client.account.findMany({ take: 2 });";

function anchoredEvidence(t, { initial = {}, line = PROBE, sql = line, statement = {} } = {}) {
  const input = history(t, { "src/read.ts": READ, ...initial }, { "src/read.ts": `${READ}\nexport const probe = sql\`${line}\`;` });
  const data = evidence(input);
  Object.assign(data.workload.statements[0], { sql }, statement);
  return { input, ...data };
}

const without = (cost, drop) => ({ ...cost, measurements: cost.measurements.filter(cell => !drop(cell)) });

test("a statement absent from the base revision records its base cells as N/A, hot callers included", async t => {
  const reason = "The probe is new in this change; the base revision never runs it.";
  const { input, workload, cost } = anchoredEvidence(t, { statement: { baseApplicability: reason } });
  const headOnly = without(cost, cell => cell.version === "base");
  const result = checkDatabaseChange({ ...input, workload, cost: headOnly });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.notApplicable, ["off", "on"].map(flagState => ({ statement: "account-read", version: "base", flagState, status: "N/A", reason })));
  const { databasePublicationProblems } = await import("./database-publication.mjs");
  const worktree = input.git("rev-parse", "--show-toplevel").trim();
  const publication = databasePublicationProblems({ ...input, worktree, binding: null, read: () => ({ workload, cost: headOnly }), policy: {} });
  assert.deepEqual(publication.problems, []);
  assert.deepEqual(publication.notApplicable, result.notApplicable);
});

test("a hot statement present on base, or without a verifiable anchor, still needs both base cells", t => {
  const reason = "The probe is new in this change.";
  for (const [label, options] of [
    ["moved from another base file", { initial: { "src/old.ts": `export const probe = sql\`${PROBE}\`;` } }],
    ["already in the same file", { initial: { "src/read.ts": `${READ}\n// ${PROBE}` } }],
    ["anchor missing from the head file", { sql: "SELECT EXISTS (SELECT 1 FROM attribution WHERE org_id = $1)" }],
    ["multi-line anchor", { sql: `${PROBE}\n` }],
    ["no anchor", { sql: null }],
  ]) {
    const { input, workload, cost } = anchoredEvidence(t, { ...options, statement: { baseApplicability: reason } });
    const result = checkDatabaseChange({ ...input, workload, cost: without(cost, cell => cell.version === "base") });
    assert.equal(result.costProblems.length, 2, label);
    assert.ok(result.costProblems.every(problem => /base flag (?:off|on) EXPLAIN/.test(problem)), label);
    assert.deepEqual(result.notApplicable, [], label);
  }
  const { input, workload, cost } = anchoredEvidence(t, { statement: { baseApplicability: " " } });
  const blank = checkDatabaseChange({ ...input, workload, cost: without(cost, cell => cell.version === "base") });
  assert.equal(blank.costProblems.length, 2);
  assert.ok(blank.costProblems.every(problem => problem.includes("baseApplicability")));
});

test("a flag-gated statement records its flag-off cells as N/A; flag-on cells stay required", t => {
  const flagApplicability = "The probe runs only when the flag is on.";
  const initial = { "src/old.ts": `export const probe = sql\`${PROBE}\`;` };
  const { input, workload, cost } = anchoredEvidence(t, { initial, statement: { flagGated: true, flagApplicability } });
  const off = cell => cell.flagState === "off";
  const result = checkDatabaseChange({ ...input, workload, cost: without(cost, off) });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.notApplicable, ["base", "head"].map(version => ({ statement: "account-read", version, flagState: "off", status: "N/A", reason: flagApplicability })));
  for (const version of ["base", "head"]) {
    const on = checkDatabaseChange({ ...input, workload, cost: without(cost, cell => off(cell) || (cell.version === version && cell.flagState === "on")) });
    assert.deepEqual(on.costProblems, [`account-read: missing or stale ${version} flag on EXPLAIN and timing`]);
  }
  for (const statement of [{ flagGated: false }, { flagGated: "true" }, { flagApplicability: "\t" }]) {
    const changed = structuredClone(workload);
    Object.assign(changed.statements[0], statement);
    const missing = checkDatabaseChange({ ...input, workload: changed, cost: without(cost, off) });
    assert.equal(missing.costProblems.length, 2, JSON.stringify(statement));
    assert.ok(missing.costProblems.every(problem => /flag off EXPLAIN and timing/.test(problem)), JSON.stringify(statement));
    assert.deepEqual(missing.notApplicable, []);
  }
});

test("a new flag-gated statement takes the base reason for base cells and the flag reason for head flag off", t => {
  const baseApplicability = "New probe.";
  const flagApplicability = "Runs only with the flag on.";
  const { input, workload, cost } = anchoredEvidence(t, { statement: { baseApplicability, flagApplicability, flagGated: true } });
  const result = checkDatabaseChange({ ...input, workload, cost: without(cost, cell => cell.version === "base" || cell.flagState === "off") });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.notApplicable.map(({ version, flagState, reason }) => [version, flagState, reason]),
    [["base", "off", baseApplicability], ["base", "on", baseApplicability], ["head", "off", flagApplicability]]);
});

const unreachedReason = "Base never calls the probe; this change adds its only caller.";

function unreachedEvidence(t, route, statement = {}) {
  const initial = { "src/read.ts": `${READ}\n// ${PROBE}`, "src/route.ts": route };
  return anchoredEvidence(t, { initial, statement: { baseReachable: false, baseApplicability: unreachedReason, ...statement } });
}

test("a base statement no declared caller reaches at base records its base cells as N/A; head cells stay required", t => {
  const { input, workload, cost } = unreachedEvidence(t, "export const GET = () => null;");
  const base = cell => cell.version === "base";
  const result = checkDatabaseChange({ ...input, workload, cost: without(cost, base) });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.notApplicable, ["off", "on"].map(flagState => ({ statement: "account-read", version: "base", flagState, status: "N/A", reason: unreachedReason })));
  const head = checkDatabaseChange({ ...input, workload, cost: without(cost, cell => base(cell) || (cell.version === "head" && cell.flagState === "on")) });
  assert.deepEqual(head.costProblems, ["account-read: missing or stale head flag on EXPLAIN and timing"]);
});

test("base cells stay required when a declared caller reaches the statement at base, or without a reason or a traceable entry point", t => {
  const base = cell => cell.version === "base";
  for (const [label, route, statement, hint] of [
    ["caller reaches at base", "import { accounts } from './read'; export const GET = accounts;", {}, false],
    ["blank reason", "export const GET = () => null;", { baseApplicability: " " }, true],
    ["baseReachable not false", "export const GET = () => null;", { baseReachable: "false" }, false],
  ]) {
    const { input, workload, cost } = unreachedEvidence(t, route, statement);
    const result = checkDatabaseChange({ ...input, workload, cost: without(cost, base) });
    assert.equal(result.costProblems.length, 2, label);
    assert.ok(result.costProblems.every(problem => /base flag (?:off|on) EXPLAIN/.test(problem) && problem.includes("baseApplicability") === hint), label);
    assert.deepEqual(result.notApplicable, [], label);
  }
  const { input, workload, cost } = unreachedEvidence(t, "export const GET = () => null;");
  workload.statements[0].callers[0].entryPoint = "GET /api/accounts";
  assert.equal(checkDatabaseChange({ ...input, workload, cost: without(cost, base) }).costProblems.length, 2);
});

test("a flag-off-only statement records its flag-on cells as N/A; flag-off cells stay required", t => {
  const flagApplicability = "With the flag on the policy is decided first and the probe is skipped.";
  const initial = { "src/old.ts": `export const probe = sql\`${PROBE}\`;` };
  const { input, workload, cost } = anchoredEvidence(t, { initial, statement: { flagOffOnly: true, flagApplicability } });
  const on = cell => cell.flagState === "on";
  const result = checkDatabaseChange({ ...input, workload, cost: without(cost, on) });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.notApplicable, ["base", "head"].map(version => ({ statement: "account-read", version, flagState: "on", status: "N/A", reason: flagApplicability })));
  const off = checkDatabaseChange({ ...input, workload, cost: without(cost, cell => cell.flagState === "off") });
  assert.equal(off.costProblems.length, 2);
  assert.ok(off.costProblems.every(problem => /flag off EXPLAIN and timing$/.test(problem)));
  assert.deepEqual(off.notApplicable, []);
  const both = structuredClone(workload);
  both.statements[0].flagGated = true;
  assert.deepEqual(checkDatabaseChange({ ...input, workload: both, cost }).problems,
    ["account-read: workload manifest statement cannot set both flagGated and flagOffOnly"]);
});

test("a utility statement needs valid timing cells but no EXPLAIN plan", t => {
  const noPlan = cost => ({ ...cost, measurements: cost.measurements.map(({ explain, ...cell }) => cell) });
  const initial = { "src/old.ts": `export const timeout = sql\`${TIMEOUT}\`;` };
  for (const sql of [TIMEOUT, "RESET statement_timeout", "SHOW statement_timeout;"]) {
    const { input, workload, cost } = anchoredEvidence(t, { initial, line: sql });
    assert.deepEqual(checkDatabaseChange({ ...input, workload, cost: noPlan(cost) }).problems, [], sql);
  }
  const { input, workload, cost } = anchoredEvidence(t, { initial, line: TIMEOUT });
  const zero = noPlan(cost);
  zero.measurements[0].elapsedMs = 0;
  assert.deepEqual(checkDatabaseChange({ ...input, workload, cost: zero }).costProblems, ["account-read: missing or stale base flag off EXPLAIN and timing"]);
  const stale = noPlan(cost);
  stale.measurements[1].run = "another-run";
  assert.equal(checkDatabaseChange({ ...input, workload, cost: stale }).costProblems.length, 1);
  assert.equal(checkDatabaseChange({ ...input, workload, cost: without(cost, cell => cell.flagState === "on") }).costProblems.length, 2);
  for (const [label, options] of [
    ["select", { line: PROBE }],
    ["utility text missing from the head file", { line: PROBE, sql: TIMEOUT }],
    ["several statements", { line: `${TIMEOUT}; SELECT 1` }],
    ["no anchor", { line: TIMEOUT, sql: null }],
  ]) {
    const fixture = anchoredEvidence(t, { initial, ...options });
    assert.equal(checkDatabaseChange({ ...fixture.input, workload: fixture.workload, cost: noPlan(fixture.cost) }).costProblems.length, 4, label);
  }
});

test("a maintenance DDL statement needs timing and a recorded lockMode instead of an EXPLAIN plan", t => {
  const timed = (cost, lockMode) => ({ ...cost, measurements: cost.measurements.map(({ explain, ...cell }) => (lockMode === undefined ? cell : { ...cell, lockMode })) });
  const MAINTENANCE = [
    "CREATE STATISTICS attribution_session_stats (dependencies) ON session_id, payer_id FROM attribution",
    "ANALYZE attribution;",
  ];
  for (const line of MAINTENANCE) {
    const { input, workload, cost } = anchoredEvidence(t, { line });
    assert.deepEqual(checkDatabaseChange({ ...input, workload, cost: timed(cost, "ShareUpdateExclusiveLock") }).problems, [], line);
    const missing = checkDatabaseChange({ ...input, workload, cost: timed(cost) }).costProblems;
    assert.equal(missing.length, 4, line);
    assert.equal(missing[0], "account-read: missing or stale base flag off timing and lockMode");
  }
  const { input, workload, cost } = anchoredEvidence(t, { line: MAINTENANCE[0] });
  const blank = timed(cost, "ShareUpdateExclusiveLock");
  blank.measurements[3].lockMode = " ";
  assert.deepEqual(checkDatabaseChange({ ...input, workload, cost: blank }).costProblems, ["account-read: missing or stale head flag on timing and lockMode"]);
  const zero = timed(cost, "ShareUpdateExclusiveLock");
  zero.measurements[0].elapsedMs = 0;
  assert.equal(checkDatabaseChange({ ...input, workload, cost: zero }).costProblems.length, 1);
  for (const line of ["CREATE INDEX attribution_session_idx ON attribution (session_id)", "ALTER TABLE attribution ADD COLUMN note text", "ANALYZE attribution; SELECT 1"]) {
    const fixture = anchoredEvidence(t, { line });
    const problems = checkDatabaseChange({ ...fixture.input, workload: fixture.workload, cost: timed(fixture.cost, "ShareLock") }).costProblems;
    assert.equal(problems.length, 4, line);
    if (line.startsWith("ANALYZE")) {
      assert.equal(problems[0], "account-read: missing or stale base flag off EXPLAIN and timing", line);
    } else {
      assert.match(problems[0], /DDL evidence.*missing or invalid tableRewritten, writeBlockedMs/, line);
    }
  }
});

test("DDL accepts measured apply, locks, rewrites and write blocking without a plan", (t) => {
  for (const line of [
    "CREATE TABLE accounts (id integer)",
    "ALTER TABLE accounts ADD COLUMN name text DEFAULT ';'",
    "ALTER TABLE accounts ADD CONSTRAINT positive_id CHECK (id > 0)",
    "DROP TABLE accounts",
    "CREATE INDEX accounts_id ON accounts (id)",
    "CREATE UNIQUE INDEX CONCURRENTLY accounts_id ON accounts (id)",
    "DROP INDEX CONCURRENTLY accounts_id",
    "DROP INDEX accounts_id",
    "ALTER TYPE account_status ADD VALUE 'closed'",
  ]) {
    const { input, workload, cost } = anchoredEvidence(t, { line });
    const measurements = cost.measurements.map(({ explain: _plan, ...cell }) => ({
      ...cell, lockMode: "ShareLock", tableRewritten: false, writeBlockedMs: 0,
    }));
    const check = (rows = measurements) => checkDatabaseChange({ ...input, workload, cost: { ...cost, measurements: rows } });
    assert.deepEqual(check().problems, [], line);
    for (const [field, invalid] of [["lockMode", " "], ["tableRewritten", "false"], ["writeBlockedMs", undefined]]) {
      const incomplete = structuredClone(measurements);
      incomplete[3][field] = invalid;
      incomplete[3].explain = [{ Plan: { "Node Type": "Placeholder" } }];
      const result = check(incomplete);
      assert.equal(result.problems.length, 1, line);
      assert.match(result.problems[0], new RegExp(`head flag on DDL evidence.*missing or invalid ${field}`), line);
      assert.doesNotMatch(result.problems[0], /EXPLAIN/);
    }
  }
});

test("deploy-time migration evidence names the migration and runner and reports index write blocking", async (t) => {
  const { databaseEvidencePath, databasePublicationProblems } = await import("./database-publication.mjs");
  const migration = "db/migrations/add-index.sql";
  const sql = "CREATE INDEX accounts_id ON accounts (id);";
  const input = history(t, { "db/schema.prisma": "model Account { id Int @id }" },
    { [migration]: sql, "db/schema.prisma": "model Account { id Int @id @@index([id]) }" });
  const valid = evidence(input);
  const benchmark = valid.workload.statements[0].benchmark;
  const caller = { id: "deploy", kind: "migration", migration, runner: "db migrate deploy", owner: "database team",
    evidence: "deployment manifest and captured migration runner output" };
  const files = [migration, "db/schema.prisma"];
  valid.workload.statements = files.map((file, index) => ({
    id: `index-${index}`, file, sql, benchmark, callers: [{ ...caller }], baseApplicability: "The migration is new.",
  }));
  valid.cost.measurements = valid.workload.statements.flatMap(({ id }) =>
    valid.cost.measurements.filter(cell => cell.version === "head").map(({ explain: _plan, ...cell }) => ({
      ...cell, statement: id, lockMode: "ShareLock", tableRewritten: false, writeBlockedMs: 112,
    })));
  const check = () => databasePublicationProblems({ ...input, binding: null, program: "fixture", policy: {}, read: () => valid });
  const complete = check();
  assert.deepEqual(complete.problems, []);
  assert.equal(complete.notApplicable.length, 4);
  assert.deepEqual(complete.indexWriteBlocking, valid.cost.measurements.map(({ statement, version, flagState, writeBlockedMs }) =>
    ({ statement, version, flagState, writeBlockedMs })));
  valid.workload.statements[0].callers[0].runner = "";
  assert.match(check().problems.join("\n"), /committed SQL migration and its deploy runner/);
  valid.workload.statements[0].callers[0] = { ...caller, migration: "db/migrations/missing.sql" };
  assert.match(check().problems.join("\n"), /committed SQL migration/);
  valid.workload.statements[0].callers[0] = caller;
  valid.workload.statements[0].sql = "DROP INDEX accounts_id";
  assert.match(check().problems.join("\n"), /verbatim SQL line from the committed migration/);
  valid.workload.statements[0].sql = sql;
  delete valid.cost.measurements[0].writeBlockedMs;
  writeFileSync(databaseEvidencePath(input.git), JSON.stringify(valid));
  const worktree = input.git("rev-parse", "--show-toplevel").trim();
  const { fileURLToPath } = await import("node:url");
  const report = JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL("./database-publication.mjs", import.meta.url)),
    "check", "--worktree", worktree, "--base", input.base, "--head", input.head], { encoding: "utf8" }));
  assert.equal(report.status, "advisory-review-findings");
  assert.equal(report.indexWriteBlocking.length, 3);
  assert.equal(report.findings.length, 1);
  assert.equal(report.findings[0].blocking, false);
  assert.match(report.findings[0].evidence, /missing or invalid writeBlockedMs/);
  assert.match(report.findings[0].fix, /Measure apply time, lock mode, table rewrites and blocked writes/);
  assert.doesNotMatch(report.findings[0].fix, /EXPLAIN/);
});

test("a migration that changes data still requires a query plan", (t) => {
  const file = "db/migrations/backfill.sql";
  const sql = "UPDATE accounts SET active = true;";
  const input = history(t, { [file]: sql }, { [file]: sql + "\n" });
  const { workload, cost } = evidence(input);
  Object.assign(workload.statements[0], { file, sql, callers: [{
    id: "deploy", kind: "migration", migration: file, runner: "db migrate", owner: "DB team", evidence: "deployment log",
  }] });
  assert.deepEqual(checkDatabaseChange({ ...input, workload, cost }).problems, []);
  const { explain: _plan, ...cell } = cost.measurements[3];
  cost.measurements[3] = { ...cell, lockMode: "RowExclusiveLock", tableRewritten: false, writeBlockedMs: 0 };
  assert.deepEqual(checkDatabaseChange({ ...input, workload, cost }).costProblems,
    ["account-read: missing or stale head flag on EXPLAIN and timing"]);
});

test("schema, live paths and a changed schedule still need full measurements even when called offline", t => {
  const { workload, cost } = offlineEvidence(t);
  const sql = "export const report = () => client.account.findMany({ take: 2 });";
  for (const [file, before, after] of [
    ["db/schema.prisma", "model Account { id Int @id }", "model Account { id Int @id email String }"],
    ["src/route.ts", "export const old = 1;", sql],
    ["src/cron/daily.ts", "export const old = 1;", sql],
    ["src/jobs/invoices.ts", "export const old = 1;", sql],
    ["db/migrations/add-index.sql", "SELECT id FROM accounts", "SELECT email FROM accounts"],
    ["apps/desktop/src/sync.ts", "export const old = 1;", sql],
    ["vercel.json", '{"crons":[]}', '{"crons":[{"path":"/tick","schedule":"* * * * *"}]}'],
  ]) {
    const input = history(t, { [file]: before, "scripts/local-report.ts": `import '../${file}';` }, { [file]: after });
    Object.assign(workload, { base: input.base, head: input.head });
    workload.statements[0].file = file;
    const result = checkDatabaseChange({ ...input, workload, cost });
    assert.equal(result.costProblems.length, 4, `${file}: ${result.problems.join(", ")}`);
    assert.deepEqual(result.notApplicable, []);
  }
});

test("blocks a production entry point mislabeled as offline even with a complete cost receipt", t => {
  const { workload } = offlineEvidence(t);
  for (const [entry, source] of [
    ["src/http/route.ts", "import { report } from '../../scripts/local-report'; export const GET = report;"],
    ["apps/service/api.ts", "import { report } from '../../scripts/local-report'; export const serve = report;"],
    ["src/api.ts", "import { report } from '../scripts/local-report'; router.get('/report', report);"],
  ]) {
    const input = history(t, { [entry]: source }, {
      "scripts/local-report.ts": "export const report = () => client.account.findMany({ take: 2 });",
    });
    Object.assign(workload, { base: input.base, head: input.head });
    workload.statements[0].callers[0].entryPoint = `${entry}:entry`;
    const result = checkDatabaseChange({ ...input, workload, cost: evidence(input).cost });
    assert.match(result.problems.join("\n"), /records .* as offline, but it is a live entry point/);
    assert.deepEqual(result.notApplicable, []);
  }
});

test("a same-session database follow-up proves only the original role, head and evidence", async t => {
  const { claimReviewMember } = await import("./code-review-pass.mjs");
  const { evidenceFingerprint } = await import("./handoff-evidence.mjs");
  const { finalMarker, write: writeLedger } = await import("../../fleet-orchestrator/scripts/helpers.mjs");
  const { databaseEvidencePath, databasePublicationProblems } = await import("./database-publication.mjs");
  const { publicationReviewProblems } = await import("./review-receipts.mjs");
  const { followUpManagedReviewer, runManagedReviewTeam } = await import("./codex-review-runtime.mjs");
  const { reviewFixture } = await import("./codex-reviewer-test-support.mjs");
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const { input, client } = reviewFixture(t, { role: "vibe-database-reviewer" });
  const { worktree } = input;
  const git = (...args) => execFileSync("git", ["-C", worktree, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.org", ...args], { encoding: "utf8" }).trim();
  const base = git("rev-parse", "HEAD");
  mkdirSync(path.join(worktree, "src"));
  writeFileSync(path.join(worktree, "src/read.ts"), "export const accounts = () => client.account.findMany({ take: 2 });");
  git("add", ".");
  git("commit", "-qm", "query");
  const head = git("rev-parse", "HEAD");
  const file = databaseEvidencePath(git);
  const data = evidence({ base, head });
  const dispatched = [];
  const testTeam = { ...input, base };
  writeFileSync(file, JSON.stringify(data));
  const team = await runManagedReviewTeam(testTeam, {
    run: async member => { dispatched.push(member); return { report: "report" }; },
    accept: async member => ({ receipt: member.role + ".json" }),
  });
  const { reviewPassFor } = await import("./code-review-pass.mjs");
  const pass = reviewPassFor(worktree, team.pass);
  assert.equal(dispatched.length, 5);
  assert.equal(dispatched.filter(member => member.role === input.role).length, 1);
  assert.ok(dispatched.every(member => member.pass === team.pass));
  assert.equal(pass.roles.at(-1), input.role);
  await assert.rejects(runManagedReviewTeam(testTeam, { run: async () => assert.fail("no unapproved launch") }),
    /Do you explicitly approve code review pass 2/);
  // Seed completed turns; the follow-up writer and both publication checks are real.
  const ledger = {};
  const seedMember = (role, helperName, sessionId) => {
    claimReviewMember(worktree, pass.file, role, helperName);
    const directory = path.join(input.orchDir, `codex-review-${helperName}`);
    mkdirSync(directory);
    const report = path.join(directory, "report.json");
    const trace = path.join(directory, "final.txt");
    const runtime = path.join(directory, "runtime.json");
    const receipt = path.join(directory, "receipt.json");
    const completion = { sessionId, turnId: "original-turn", status: "completed" };
    const date = new Date(1_000).toISOString();
    const definition = fileURLToPath(new URL(`../../../agents/${role}.md`, import.meta.url));
    const owner = { worktree, name: helperName, kind: "reviewer", role, workerId: sessionId,
      source: pass.source, requiresFinal: true, finalToken: "test-token", startedAt: date, finalizedAt: date, acceptedAt: date,
      finalReportPath: report, loadedSkill: { runtime: "codex" }, agentDefinition: evidenceFingerprint(definition),
      capabilities: evidenceFingerprint(input.capabilities) };
    const findings = role === input.role ? [{ id: "slow-query", blocking: true }] : [];
    const result = { role, runtime: "codex", workerId: sessionId, source: pass.source, completion, observedToolCalls: [], findings };
    writeFileSync(trace, JSON.stringify(result) + "\n" + finalMarker(owner, completion) + "\n");
    writeFileSync(runtime, JSON.stringify({ ...completion, cwd: worktree, toolCalls: ["mcp__test_graph__code_symbols"] }));
    writeFileSync(report, JSON.stringify({ helper: owner.name, token: owner.finalToken, status: "FINAL",
      workerId: sessionId, completion, source: pass.source, deliverable: evidenceFingerprint(trace) }));
    owner.report = evidenceFingerprint(report);
    owner.runtimeEvidence = evidenceFingerprint(runtime);
    const record = { kind: "native-final", role, runtime: "codex", workerId: sessionId, helperName, orchDir: input.orchDir,
      worktree, source: pass.source, reviewPass: pass.file, result: owner.report, trace: evidenceFingerprint(trace),
      capabilities: owner.capabilities, sessionId, requestId: completion.turnId, findings, runtimeEvidence: owner.runtimeEvidence };
    writeFileSync(receipt, JSON.stringify(record));
    owner.reviewReceipt = evidenceFingerprint(receipt);
    ledger[helperName] = owner;
    writeLedger(input.orchDir, ledger);
    return { threadId: sessionId, receipt, record };
  };
  const original = seedMember(input.role, input.helper, "thread-1");
  const script = fileURLToPath(new URL("./database-publication.mjs", import.meta.url));
  const gate = (receipt, sha = head) => {
    const result = spawnSync(process.execPath, [script, "review", "--worktree", worktree,
      "--base", base, "--head", sha, "--receipt", receipt], { encoding: "utf8",
      env: { ...process.env, HOME: input.orchDir, CODEX_THREAD_ID: "", CLAUDE_CODE_SESSION_ID: "" } });
    const report = JSON.parse(result.stdout);
    assert.equal(result.status, report.refusals?.length ? 1 : 0, result.stderr);
    return report;
  };
  assert.equal(gate(original.receipt).status, "clear", "the reviewer’s advisory defect does not block");
  assert.match(publicationReviewProblems(worktree, [original.record], pass.source, { base }).join(),
    /Review pass 1 .*vibe-guardrails-reviewer: no usable receipt/, "the database role alone is insufficient for PR publication");
  const receipts = [original.record, ...pass.roles.filter(role => role !== input.role)
    .map((role, index) => seedMember(role, role, `member-${index}`).record)];
  assert.deepEqual(publicationReviewProblems(worktree, receipts, pass.source, { base }), []);
  let notify;
  const followClient = { ...client, onNotification(handler) { notify = handler; return () => {}; },
    async request(method, params) {
      if (method === "thread/resume") return { thread: { id: original.threadId, cwd: worktree, status: { type: "idle" } } };
      if (method !== "turn/start") return client.request(method, params);
      const turn = { id: "follow-up", status: "completed" };
      notify("item/completed", { threadId: original.threadId, turnId: turn.id,
        item: { type: "agentMessage", phase: "final_answer", text: "Same evidence reviewed." } });
      notify("turn/completed", { threadId: original.threadId, turn });
      return { turn };
    } };
  const ask = { ...input, threadId: original.threadId, base, approval: "1",
    admissionDependencies: { verifyReply: () => ({ chat: "operator", text: "1", timestamp: new Date().toISOString() }) } };
  await assert.rejects(followUpManagedReviewer({ ...ask, approval: undefined }, async () => followClient),
    /Do you explicitly approve same-session reviewer follow-up/);
  const follow = await followUpManagedReviewer(ask, async () => followClient);
  const followReport = gate(follow.record);
  assert.equal(followReport.status, "clear", JSON.stringify(followReport.findings));
  const saved = JSON.parse(readFileSync(follow.record, "utf8"));
  assert.equal(saved.role, input.role);
  assert.equal(saved.source.head, head);
  assert.equal(saved.sessionId, original.threadId);
  assert.equal(saved.databaseEvidence, databasePublicationProblems({ worktree, base, head }).reviewFinding);
  for (const changed of [{ role: "vibe-verify-worker" }, { source: { ...saved.source, head: base } },
    { databaseEvidence: "different-measurement" }, { sessionId: "another-session" },
    { kind: undefined, role: undefined, source: undefined, sessionId: undefined }]) {
    const wrong = path.join(input.orchDir, "wrong-follow-up.json");
    writeFileSync(wrong, JSON.stringify({ ...saved, ...changed }));
    assert.equal(gate(wrong).status, "blocking-review-findings");
  }
  data.cost.measurements[0].elapsedMs += 1;
  writeFileSync(file, JSON.stringify(data));
  assert.match(gate(follow.record).findings[0].evidence, /head or database evidence/);
  writeFileSync(path.join(worktree, "src/read.ts"), "export const accounts = () => client.account.findMany({ take: 1 });");
  git("commit", "-qam", "Fix an advisory finding on the same branch");
  const { sourceIdentity } = await import("../../vibe/scripts/tested-head.mjs");
  const currentSource = sourceIdentity(worktree);
  assert.deepEqual(publicationReviewProblems(worktree, receipts, currentSource, { base }), []);
  const again = { ...ask, approval: "Go ahead.",
    admissionDependencies: { verifyReply: () => ({ chat: "operator", text: "Go ahead.", timestamp: new Date().toISOString() }) } };
  const advisory = await followUpManagedReviewer(again, async () => followClient);
  const warnings = JSON.parse(readFileSync(advisory.record, "utf8")).warnings.join("\n");
  assert.match(warnings, /original role, session or reviewed head/);
  assert.match(warnings, /evidence differs from the original review/);
  assert.equal(gate(advisory.record, currentSource.head).status, "blocking-review-findings");
});

test("the database check reads private evidence and an exact operator reply before accepting a recorded cost exception", async t => {
  const { databasePublicationProblems, databaseEvidencePath } = await import("./database-publication.mjs");
  const input = history(t, { "src/read.ts": "export const limit = 1;" },
    { "src/read.ts": "export const accounts = () => client.account.findMany({ take: 2 });" });
  const gitDir = input.git("rev-parse", "--show-toplevel").trim();
  const worktree = gitDir;
  const valid = evidence(input);
  const options = { ...input, worktree, program: "/fictional/programs/normal", binding: null, policy: { flag: "query-switch", receiptRequiredPrograms: ["strict"] } };
  assert.match(databasePublicationProblems(options).problems.join("\n"), /vibe-database-evidence/);
  writeFileSync(databaseEvidencePath(input.git), JSON.stringify(valid));
  const publication = databasePublicationProblems(options);
  assert.deepEqual(publication.problems, []);
  const read = () => ({ workload: valid.workload });
  const bodyText = "Vibe gate override: #1: database cost: seed access is pending";
  const prefix = `Approve database cost ${input.base} ${input.head} [account-read]:`;
  const verifyReply = (_program, text) => text === prefix + " seed access is pending";
  assert.match(databasePublicationProblems({ ...options, bodyText, read, verifyReply }).problems.join("\n"), /account-read/);
  fixtureGateOverride(t, worktree, "database cost", "seed access is pending", { ticket: "#1", prefix });
  assert.match(databasePublicationProblems({ ...options, read, verifyReply: () => null }).problems.join("\n"), /account-read/);
  assert.deepEqual(databasePublicationProblems({ ...options, read, verifyReply }).problems, []);
  assert.match(databasePublicationProblems({ ...options, program: "/fictional/programs/strict", read, verifyReply }).problems.join("\n"), /required for this program/);
  assert.match(databasePublicationProblems({ ...options, read: () => ({}), verifyReply }).problems.join("\n"), /workload manifest/);
});

const COUNT = "SELECT count(*) FROM accounts WHERE active";

/** A production query that base also runs, with one measured cell field replaced per case. */
function timedEvidence(t, runs = {}, { flagState = "on", field = "warmMs", version = "head" } = {}) {
  const { input, workload, cost } = anchoredEvidence(t, { initial: { "src/old.ts": `export const count = sql\`${COUNT}\`;` }, line: COUNT });
  const cell = cost.measurements.find(item => item.version === version && item.flagState === flagState);
  Object.assign(cell, Array.isArray(runs) ? { [field]: runs } : runs);
  return { ...input, workload, cost };
}

const timed = (t, runs, options) => checkDatabaseChange(timedEvidence(t, runs, options));
const steady = value => [value, value, value];

test("a production query over 3% slower blocks with either flag setting, warm or uncached", t => {
  for (const [head, verdict, blocks] of [[100.5, "within-limit", false], [101, "reported", false], [102.9, "reported", false],
    [103, "reported", false], [103.1, "slower", true], [500, "slower", true]]) {
    const result = timed(t, steady(head));
    const compared = result.comparisons.find(item => item.flagState === "on");
    assert.equal(compared.warm.verdict, verdict, String(head));
    assert.ok(Math.abs(compared.warm.ratio - head / 100) < 1e-6, String(head));
    assert.equal(result.slowdownProblems.length, blocks ? 1 : 0, String(head));
    assert.equal(result.problems.length, verdict === "within-limit" ? 0 : 1, String(head));
    assert.equal(Boolean(result.advisories?.includes(result.problems[0])), verdict === "reported", String(head));
  }
  for (const flagState of ["off", "on"]) {
    for (const [field, base] of [["warmMs", 100], ["uncachedMs", 200]]) {
      const { slowdownProblems } = timed(t, steady(base * 5), { flagState, field });
      assert.equal(slowdownProblems.length, 1, `${flagState} ${field}`);
      assert.match(slowdownProblems[0], new RegExp(`^account-read: flag ${flagState} ${field === "warmMs" ? "warm" : "uncached"} .*5\\.000x the base`));
    }
  }
});

test("a changed production query without base or head timing blocks", t => {
  for (const version of ["base", "head"]) {
    const input = timedEvidence(t);
    const result = checkDatabaseChange({ ...input, cost: without(input.cost, cell => cell.version === version) });
    assert.deepEqual(result.costProblems, ["off", "on"].map(state => `account-read: missing or stale ${version} flag ${state} EXPLAIN and timing`));
    assert.deepEqual(result.comparisons, []);
  }
});

test("a difference inside the spread is unresolved, and a median over the limit still blocks", t => {
  for (const [runs, verdict, blocks] of [[[99, 101, 104], "unresolved", false], [[100, 100, 101], "unresolved", false],
    [[95, 104, 112], "unresolved", true], [[90, 95, 100], "unresolved", false], [[80, 80, 81], "within-limit", false]]) {
    const result = timed(t, runs);
    const { warm } = result.comparisons.find(item => item.flagState === "on");
    assert.equal(warm.verdict, verdict, String(runs));
    assert.equal(result.slowdownProblems.length, blocks ? 1 : 0, String(runs));
    assert.equal(result.problems.length, verdict === "unresolved" ? 1 : 0, "an unresolved difference is never a pass");
    if (verdict === "unresolved") assert.match(result.problems[0], /unresolved/);
  }
  const [compared] = timed(t, [99, 101, 104], { flagState: "off" }).comparisons;
  assert.deepEqual(compared, { statement: "account-read", flagState: "off",
    warm: { baseMs: 100, headMs: 101, ratio: 1.01, spread: 0.05, verdict: "unresolved" },
    uncached: { baseMs: 200, headMs: 200, ratio: 1, spread: 0, verdict: "within-limit" },
    buffers: { base: { hit: 12, read: 0 }, head: { hit: 12, read: 0 } } });
});

test("older evidence and zero times name what is missing and never pass", t => {
  const input = timedEvidence(t);
  for (const cell of input.cost.measurements) {
    delete cell.warmMs;
    delete cell.uncachedMs;
    cell.explain = [{ Plan: { "Node Type": "Index Scan" } }];
  }
  const old = checkDatabaseChange(input);
  assert.equal(old.costProblems.length, 4);
  assert.ok(old.costProblems.every(problem => /missing or invalid warmMs.*uncachedMs.*explain buffers/.test(problem)), old.costProblems[0]);
  for (const [version, runs] of [["base", [0, 0, 0]], ["head", [0, 1, 1]], ["head", [100, 100]]]) {
    const { costProblems } = timed(t, runs, { version });
    assert.equal(costProblems.length, 1, String(runs));
    assert.match(costProblems[0], new RegExp(`${version} flag on .*warmMs`));
  }
  assert.equal(timed(t, { warmMs: steady(0.02) }, { version: "base" }).slowdownProblems.length, 1, "a near-zero base gets no exemption");
});

test("only a brand new query omits its base timing, and it still needs a head timing", t => {
  const template = (...lines) => `export const read = ids => sql\`\n  ${lines.join("\n  ")}\n\`;\n`;
  const count = template("SELECT count(*) FROM accounts", "WHERE active");
  const run = (before, after, sql, extra = {}) => {
    const input = history(t, { "src/read.ts": before, ...extra.before }, { "src/read.ts": after, ...extra.after });
    const data = evidence(input);
    Object.assign(data.workload.statements[0], { sql, baseApplicability: "New query." });
    for (const file of Object.keys(extra.after ?? {})) data.workload.statements.push({ ...data.workload.statements[0], id: file, file, sql: null,
      callers: [{ ...data.workload.statements[0].callers[0] }] });
    data.cost.measurements = data.workload.statements.flatMap(({ id }) => data.cost.measurements.map(cell => ({ ...cell, statement: id })))
      .filter(cell => cell.statement !== "account-read" || cell.version === "head");
    return { ...input, ...data };
  };
  const base = `${READ}\n`;
  for (const [label, before, after, sql] of [
    ["quoted SQL", base, `${base}export const probe = sql\`${PROBE}\`;\n`, PROBE],
    ["comment first", base, base + template("-- active accounts", COUNT), COUNT],
    ["model call", base, `${base}export const total = () => client.account.count();\n`, "client.account.count()"],
    ["import replaced", 'import { Prisma } from "@prisma/client";\n', `export const probe = sql\`${PROBE}\`;\n`, PROBE],
  ]) {
    const input = run(before, after, sql);
    const added = checkDatabaseChange(input);
    assert.deepEqual(added.problems, [], label);
    assert.deepEqual(added.comparisons[1].warm, { baseMs: null, headMs: 100, ratio: null, spread: 0, verdict: "no-base" }, label);
    assert.equal(checkDatabaseChange({ ...input, cost: { ...input.cost, measurements: [] } }).costProblems.length, 2, label);
  }
  for (const [label, before, after, sql] of [
    ["replaced text", `export const count = sql\`${COUNT}\`;\n`, `export const count = sql\`${COUNT} AND paid\`;\n`, `${COUNT} AND paid`],
    ["edited clause", count, count.replace("active", "active AND paid"), "WHERE active AND paid"],
    ...["AND NOT EXISTS (SELECT 1 FROM bans)", "AND id IN (${Prisma.join(ids)})", "AND public.is_member(id)"].map(clause =>
      ["added clause", count, template("SELECT count(*) FROM accounts", "WHERE active", clause), clause]),
    ["added builder call", "export const read = () => db.select()\n  .from(accounts);\n",
      "export const read = () => db.select()\n  .leftJoin(events, matches)\n  .from(accounts);\n", ".leftJoin(events, matches)"],
  ]) {
    const edited = checkDatabaseChange(run(before, after, sql));
    assert.equal(edited.costProblems.length, 2, `${label}: ${sql}`);
    assert.ok(edited.costProblems.every(problem => /edits or replaces a base query/.test(problem)), label);
  }
  const moved = checkDatabaseChange(run(base, `${base}export const probe = sql\`${PROBE}\`;\n`, PROBE,
    { before: { "src/old.ts": count }, after: { "src/old.ts": null } }));
  assert.equal(moved.problems.length, 1);
  assert.match(moved.advisories[0], /^account-read: recorded as a new query, but this change removes query code in src\/old\.ts/);
});

test("another statement's migration problem or a migration caller never hides a slow production query", t => {
  const input = timedEvidence(t, steady(500));
  const [statement] = input.workload.statements;
  const migration = { id: "deploy", kind: "migration", migration: "db/missing.sql", runner: "", owner: "DB team", evidence: "deployment log" };
  const mixed = structuredClone(input.workload);
  mixed.statements[0].callers.push(migration);
  const separate = { ...input.workload, statements: [statement, { ...statement, id: "deploy-only", callers: [migration] }] };
  for (const workload of [mixed, separate]) {
    assert.deepEqual(checkDatabaseChange({ ...input, workload }).slowdownProblems.map(problem => problem.split(" runs")[0]), ["account-read: flag on warm"]);
  }
});

test("an UPDATE anchored on its SET line keeps the production query limits", t => {
  const update = "export const close = sql`\n  UPDATE accounts\n  SET status = 'done'\n  WHERE active\n`;\n";
  const input = history(t, { "src/read.ts": update }, { "src/read.ts": `${update}export const limit = 1;\n` });
  const { workload, cost } = evidence(input);
  workload.statements[0].sql = "SET status = 'done'";
  cost.measurements[3].warmMs = steady(500);
  assert.equal(checkDatabaseChange({ ...input, workload, cost }).slowdownProblems.length, 1);
});

test("publication applies the same limits and accepts only an approval naming the slow query", async t => {
  const { databasePublicationProblems } = await import("./database-publication.mjs");
  const check = (evidenceInput, options = {}) => {
    const { workload, cost, ...input } = evidenceInput;
    return databasePublicationProblems({ ...input, worktree: input.git("rev-parse", "--show-toplevel").trim(), binding: null,
      program: "/fictional/programs/normal", policy: { receiptRequiredPrograms: ["strict"] }, read: () => ({ workload, cost }), ...options });
  };
  const near = check(timedEvidence(t, steady(102)));
  assert.deepEqual(near.problems, near.advisories);
  assert.equal(near.problems.length, 1);
  const slow = timedEvidence(t, steady(500));
  const worktree = slow.git("rev-parse", "--show-toplevel").trim();
  const blocked = check(slow);
  assert.match(blocked.problems.join("\n"), /5\.000x the base/);
  assert.match(blocked.problems.join("\n"), /Approve database slowdown .*\[account-read\]:/);
  assert.equal(blocked.advisories, undefined);
  const verifyReply = (_program, text) => text;
  for (const [gate, id, approved] of [["slowdown", "other-read", false], ["cost", "account-read", false], ["slowdown", "account-read", true]]) {
    fixtureGateOverride(t, worktree, `database ${gate}`, "the count must include archived rows",
      { prefix: `Approve database ${gate} ${slow.base} ${slow.head} [${id}]:` });
    for (const program of ["/fictional/programs/normal", "/fictional/programs/strict"]) {
      const result = check(slow, { program, verifyReply });
      assert.equal(result.problems.length === 0, approved, `${gate} ${id} ${program}`);
      assert.deepEqual(result.comparisons.map(item => item.approved), [undefined, approved ? true : undefined]);
    }
  }
  assert.notEqual(check(slow, { verifyReply: () => null }).problems.length, 0, "an unverified reply approves nothing");
});

/** What the publication check says about opening a pull request for `input`; `read` defaults to its evidence. */
async function refusalsFor({ workload, cost, ...input }, options = {}) {
  const { databasePublicationProblems } = await import("./database-publication.mjs");
  return databasePublicationProblems({ ...input, worktree: input.git("rev-parse", "--show-toplevel").trim(), binding: null,
    program: "/fictional/programs/normal", policy: { receiptRequiredPrograms: ["strict"] }, read: () => ({ workload, cost }), ...options });
}
const noEvidence = { read: () => { throw new Error("no evidence file"); } };

test("a changed query over the limit refuses the pull request until the operator's approval names it", async t => {
  const slow = timedEvidence(t, steady(500));
  const { refusals } = await refusalsFor(slow);
  assert.equal(refusals.length, 1);
  assert.match(refusals[0], /^src\/read\.ts:2 \(account-read\) .*5\.000x the base/);
  for (const remedy of [/Fix the query/, /Approve database slowdown [a-f0-9]{40} [a-f0-9]{40} \[account-read\]:/]) assert.match(refusals[0], remedy);
  const worktree = slow.git("rev-parse", "--show-toplevel").trim();
  const verifyReply = (_program, text) => text;
  for (const [id, count] of [["other-read", 1], ["account-read", 0]]) {
    fixtureGateOverride(t, worktree, "database slowdown", "the count must include archived rows",
      { prefix: `Approve database slowdown ${slow.base} ${slow.head} [${id}]:` });
    assert.equal((await refusalsFor(slow, { verifyReply })).refusals.length, count, id);
  }
  assert.equal((await refusalsFor(slow, { verifyReply: () => null })).refusals.length, 1, "an unverified reply clears nothing");
});

test("a changed query without its timing refuses the pull request, and unrelated evidence gaps never hide or cause that", async t => {
  const input = timedEvidence(t);
  assert.deepEqual((await refusalsFor(input)).refusals, []);
  for (const version of ["base", "head"]) {
    const { refusals } = await refusalsFor({ ...input, cost: without(input.cost, cell => cell.version === version) });
    assert.equal(refusals.length, 1, version);
    assert.match(refusals[0], new RegExp(`missing or stale ${version} flag off.*Measure it.*Approve database cost`));
  }
  const gap = { ...input.workload.statements[0], id: "other", file: "src/other.ts", sql: null, callers: [] };
  const workload = { ...input.workload, statements: [...input.workload.statements, gap] };
  const timed = await refusalsFor({ ...input, workload });
  assert.notEqual(timed.problems.length, 0);
  assert.deepEqual(timed.refusals, []);
  assert.equal((await refusalsFor({ ...input, workload, cost: undefined })).refusals.length, 1);
  const bookkeeping = structuredClone(input.workload);
  delete bookkeeping.statements[0].callers[0].concurrency;
  assert.deepEqual((await refusalsFor({ ...input, workload: bookkeeping })).refusals, []);
  const hidden = structuredClone(input.workload);
  Object.assign(hidden.statements[0], { baseApplicability, flagApplicability });
  Object.assign(hidden.statements[0].callers[0], { kind: "offline" });
  assert.equal((await refusalsFor({ ...input, workload: hidden, cost: { ...input.cost, measurements: [] } })).refusals.length, 1,
    "a live route recorded as offline still needs timing");
  const stale = { ...input, workload: { ...input.workload, head: input.base } };
  assert.match((await refusalsFor(stale)).refusals[0], /other commits/);
});

test("a changed query with no evidence file refuses the pull request, names the file and accepts a named approval", async t => {
  const input = history(t, { "src/read.ts": "export const limit = 1;" }, { "src/read.ts": `export const limit = 1;\n${READ}` });
  const { refusals } = await refusalsFor(input, noEvidence);
  assert.equal(refusals.length, 1);
  assert.match(refusals[0], /^src\/read\.ts:2 .*no evidence file.*Approve database cost .*\[src\/read\.ts:2\]:/);
  fixtureGateOverride(t, input.git("rev-parse", "--show-toplevel").trim(), "database cost", "the table holds ten rows",
    { prefix: `Approve database cost ${input.base} ${input.head} [src/read.ts:2]:` });
  assert.deepEqual((await refusalsFor(input, { ...noEvidence, verifyReply: (_program, text) => text })).refusals, []);
});

test("a no speed check needed approval clears an untimed query, also in a program that requires the receipt", async t => {
  const input = timedEvidence(t);
  const untimed = { ...input, cost: { ...input.cost, measurements: [] } };
  const strict = { program: "/fictional/programs/strict" };
  assert.match((await refusalsFor(untimed, strict)).refusals[0], /Approve database cost .*\[account-read\]:/);
  fixtureGateOverride(t, input.git("rev-parse", "--show-toplevel").trim(), "database cost", "No speed check needed, because the table holds ten rows",
    { prefix: `Approve database cost ${input.base} ${input.head} [account-read]:` });
  assert.deepEqual((await refusalsFor(untimed, { ...strict, verifyReply: (_program, text) => text })).refusals, []);
});

test("changes that add or edit no query are reported and never refuse the pull request", async t => {
  const query = "export const list = org => prisma.account.findMany({\n  where: { org },\n  take: 20,\n});\n";
  const sql = `export const count = sql\`\n  ${COUNT}\n\`;\n`;
  for (const [label, before, after] of [
    ["an importer of database code", { "src/list.ts": query, "src/route.ts": "import { list } from './list';\nexport const GET = () => list(1);" },
      { "src/route.ts": "import { list } from './list';\nexport const GET = async () => ({ rows: await list(1) });" }],
    ["other code beside a query", { "src/list.ts": query + sql }, { "src/list.ts": `${query}${sql}export const label = 'Select a plan from the list';\n` }],
    ["hashes, maps and API clients", { "src/list.ts": query },
      { "src/list.ts": `${query}export const key = v => createHash('sha256').update(v).digest('hex');\ncache.delete(key(1));\nclient.create({});\n` }],
    ["a raw string that is not SQL", { "src/list.ts": query }, { "src/list.ts": `${query}export const path = String.raw\`[\\w.]+\\/pull\`;\n` }],
    ["formatting", { "src/list.ts": query }, { "src/list.ts": query.replace("{\n  where: { org },\n  take: 20,\n}", "{ where: { org }, take: 20 }") }],
    ["a moved query", { "src/list.ts": query }, { "src/list.ts": null, "src/accounts/list.ts": query }],
    ["a removed query", { "src/list.ts": query + sql }, { "src/list.ts": query }],
    ["a comment and a type", { "src/list.ts": query }, { "src/list.ts": `// ${COUNT}\ntype Row = { id: string };\n${query}` }],
    ["a migration", { "src/list.ts": query }, { "prisma/migrations/1_add/migration.sql": "CREATE INDEX i ON accounts (org);\nUPDATE accounts SET active = true;\n" }],
    ["a schema and a schedule", { "vercel.json": "{}" }, { "prisma/schema.prisma": "model A { id Int @id }", "vercel.json": '{"crons":[{"path":"/t","schedule":"* * * * *"}]}' }],
    ["a session setting", { "src/list.ts": query }, { "src/list.ts": `${query}export const limit = tx => tx.$executeRaw\`${TIMEOUT}\`;\n` }],
  ]) {
    const result = await refusalsFor(history(t, before, after), noEvidence);
    assert.notEqual(result.changes.length, 0, `${label} is still classified`);
    assert.notEqual(result.problems.length, 0, `${label} is still reported`);
    assert.deepEqual(result.refusals, [], label);
  }
});

test("edits anywhere in a query are found", async t => {
  const orm = "const where = { active: true };\nexport const list = () => prisma.account.findMany({ where, take: 20 });\n";
  const raw = "export const read = ids => prisma.$queryRaw<Row[]>`\n  SELECT id FROM accounts\n  WHERE active\n    ${ids.length ? Prisma.sql`AND id IN (${ids})` : Prisma.empty}\n`;\n";
  const builder = "export const all = () => db.select()\n  .from(accounts)\n  .limit(5);\n";
  for (const [label, before, after, line] of [
    ["an argument", orm, orm.replace("20", "2000"), 2],
    ["a filter declared beside the call", orm, orm.replace("active: true", "active: false"), 2],
    ["the model", orm, orm.replace("prisma.account", "prisma.event"), 2],
    ["a SQL clause", raw, raw.replace("WHERE active", "WHERE active OR trial"), 1],
    ["a nested SQL fragment", raw, raw.replace("AND id IN", "AND parent IN"), 1],
    ["a builder call", builder, builder.replace(".limit(5)", ".leftJoin(events, matches)"), 1],
    ["plain SQL text", "", `\nexport const q = "${COUNT}";\n`, 2],
    ["lower-case SQL passed to a client", "", "export const q = () => client.query('select id from accounts');\n", 1],
  ]) {
    const { refusals } = await refusalsFor(history(t, { "src/read.ts": before }, { "src/read.ts": after }), noEvidence);
    assert.equal(refusals.length, 1, `${label}: ${refusals.join("; ")}`);
    assert.ok(refusals[0].startsWith(`src/read.ts:${line} `), `${label}: ${refusals[0]}`);
  }
  const python = await refusalsFor(history(t, { "jobs/read.py": "LIMIT = 1\n" }, { "jobs/read.py": `LIMIT = 1\nQUERY = """\n${COUNT}\n"""\n` }), noEvidence);
  assert.match(python.refusals[0], /^jobs\/read\.py:2 /);
});

test("explicit database review requires the specialist and detects a receipt from another commit", async t => {
  const { DATABASE_REVIEW_ROLE } = await import("./database-change-gate.mjs");
  const { reviewReceiptProblems, resolveReviewRole, REVIEW_ROLES } = await import("./review-receipts.mjs");
  const input = history(t, { "src/query.ts": "export const constant = 1;" }, { "src/query.ts": "export const constant = 2;" });
  const source = { head: input.head, diffSha256: "a".repeat(64), treeSha256: "b".repeat(64) };
  assert.equal(resolveReviewRole("database"), DATABASE_REVIEW_ROLE);
  assert.doesNotMatch(reviewReceiptProblems([], source).problems.join("\n"), /database/);
  assert.match(reviewReceiptProblems([], source, { roles: [DATABASE_REVIEW_ROLE] }).problems.join("\n"), /database-reviewer: need exactly one/);
  assert.equal(REVIEW_ROLES.length, 4);
  const stale = { role: DATABASE_REVIEW_ROLE, source: { ...source, head: input.base }, findings: [] };
  assert.match(reviewReceiptProblems([stale], source, { roles: [DATABASE_REVIEW_ROLE], reusableRoles: new Set([DATABASE_REVIEW_ROLE]) })
    .problems.join("\n"), /review source differs/);
});

test("the explicit handoff check reports blocking review findings with a concrete rerun command", async t => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const input = history(t, { "src/read.ts": "export const limit = 1;" },
    { "src/read.ts": "export const accounts = () => client.account.findMany({ take: 2 });" });
  const worktree = input.git("rev-parse", "--show-toplevel").trim();
  const script = fileURLToPath(new URL("./database-publication.mjs", import.meta.url));
  const env = { ...process.env, HOME: worktree, CODEX_THREAD_ID: "", CLAUDE_CODE_SESSION_ID: "" };
  const run = (action, base = input.base) => spawnSync(process.execPath,
    [script, action, "--worktree", worktree, "--base", base, "--head", input.head],
    { env, encoding: "utf8" });
  const missing = run("check");
  assert.equal(missing.status, 1, "a changed query with no timing refuses the pull request");
  const missingReport = JSON.parse(missing.stdout);
  assert.match(missingReport.refusals[0], /^src\/read\.ts:1 /);
  assert.ok(missing.stderr.includes(missingReport.refusals[0]));
  assert.equal(missingReport.status, "blocking-review-findings");
  assert.ok(missingReport.findings.every(item => item.blocking && item.fixCommand.includes(input.head)));
  assert.match(missingReport.findings[0].evidence, /vibe-database-evidence/);

  const badRef = run("classify", "bad-ref");
  assert.equal(badRef.status, 1);
  assert.equal(JSON.parse(run("check", "bad-ref").stdout).status, "blocking-review-findings");
  const unreadable = run("check", "bad-ref");
  assert.equal(unreadable.status, 0, "a check that cannot read the commits is reported");
  assert.equal(JSON.parse(unreadable.stdout).refusals, undefined);
  const crashed = spawnSync(process.execPath, [script, "check"], { env, encoding: "utf8" });
  assert.notEqual(crashed.status, 0);
  assert.equal(crashed.stdout, "", "a crash prints no refusals, so it never reads as one");

  const { databaseEvidencePath } = await import("./database-publication.mjs");
  const file = databaseEvidencePath(input.git);
  const good = evidence(input);
  const stale = structuredClone(good);
  stale.cost.measurements[3].head = input.base;
  writeFileSync(file, JSON.stringify(stale));
  assert.match(JSON.parse(run("check").stdout).findings[0].evidence, /account-read/);
  const incomplete = structuredClone(good);
  incomplete.workload.statements[0].callers = [];
  writeFileSync(file, JSON.stringify(incomplete));
  assert.match(JSON.parse(run("check").stdout).findings[0].evidence, /caller/);
  writeFileSync(file, JSON.stringify(good));
  const clear = run("check");
  assert.equal(clear.status, 0, clear.stderr);
  assert.equal(JSON.parse(clear.stdout).status, "clear");
  const unreviewed = run("review");
  assert.equal(unreviewed.status, 0, "a missing review receipt stays a report");
  const review = JSON.parse(unreviewed.stdout);
  assert.equal(review.status, "blocking-review-findings");
  assert.match(review.findings[0].evidence, /review receipt/);
  assert.ok(review.findings[0].fixCommand.includes("--receipt"));
});

const ATTRIBUTION_ACCEPT = "apps/api/app/agent-sessions/service/attribution/accept";

test("classifies the database workload in attribution publication (#10520, 01f6c8bd04)", t => {
  const changes = {
    "apps/api/app/agent-components/analytics-service.ts": 'export const events = () => prisma.$queryRaw`SELECT * FROM "AgentSession" WHERE "accepted" = true`;',
    "apps/api/app/agent-sessions/[id]/attribution/query.ts": "export const attribution = id => prisma.agentSession.findUnique({ where: { id } });",
    [ATTRIBUTION_ACCEPT + "/accept-service.ts"]: "export const accept = id => prisma.$transaction(tx => tx.agentSession.update({ where: { id }, data: { accepted: true } }));",
  };
  const input = history(t, { "README.md": "attribution fixture" }, changes);
  assert.deepEqual(classifyDatabaseChange(input).changes.map(item => item.file).sort(), Object.keys(changes).sort());
});

test("classifies the background attribution finish workload (#10540, 6a9c8d492c)", t => {
  const changes = {
    [ATTRIBUTION_ACCEPT + "/accept-service.ts"]: "export const findPending = id => prisma.attributionFinishJob.findFirst({ where: { id } });",
    [ATTRIBUTION_ACCEPT + "/finish-job.ts"]: "export const finish = id => prisma.attributionFinishJob.update({ where: { id }, data: { state: 'finished' } });",
    [ATTRIBUTION_ACCEPT + "/finish-job-claim.ts"]: 'export const claim = tx => tx.$queryRaw`SELECT id FROM "AttributionFinishJob" FOR UPDATE SKIP LOCKED`;',
    [ATTRIBUTION_ACCEPT + "/payer-lock.ts"]: "export const lock = (tx, payer) => tx.$executeRaw`SELECT pg_advisory_xact_lock(${payer})`;",
  };
  const input = history(t, { "README.md": "background attribution fixture" }, changes);
  assert.deepEqual(classifyDatabaseChange(input).changes.map(item => item.file).sort(), Object.keys(changes).sort());
});
