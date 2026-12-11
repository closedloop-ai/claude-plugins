import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
        elapsedMs: 42, explain: [{ Plan: { "Node Type": "Index Scan" } }],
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

test("one exact operator reply clears only the named same-head database rechecks", async t => {
  const { databaseFindingProblems, databasePublicationProblems } = await import("./database-publication.mjs");
  const { captureReviewReceipt } = await import("./review-receipts.mjs");
  const { committedSourceIdentity } = await import("../../vibe/scripts/tested-head.mjs");
  const input = history(t, { "src/read.ts": "export const limit = 1;" },
    { "src/read.ts": "export const accounts = () => client.account.findMany({ take: 2 });" });
  const worktree = input.git("rev-parse", "--show-toplevel").trim();
  const source = committedSourceIdentity(worktree, input.head);
  const gitDir = input.git("rev-parse", "--absolute-git-dir").trim();
  const resultFile = path.join(gitDir, "database-result.json");
  const tracePath = path.join(gitDir, "database-trace.jsonl");
  const role = "vibe-database-reviewer", sessionId = "database-review-fixture";
  const ids = ["first", "second", "unlisted"];
  writeFileSync(tracePath, JSON.stringify({ type: "result", session_id: sessionId }) + "\n");
  writeFileSync(resultFile, JSON.stringify({ runtime: "claude", agentName: role, status: "DONE", source, worktree, sessionId,
    requestId: "fixture-request", tracePath, graphToolAliases: [], data: { findings: ids.map(id => ({ id, blocking: true,
      evidence: `Missing private evidence for ${id}`, premises: [{ claim: "a measurement is missing",
        evidence: { kind: "command", command: "database check", result: "measurement missing" } }] })) } }));
  captureReviewReceipt({ worktree, resultFile, role, outFile: path.join(gitDir, "database-receipt.json") });
  const data = { ...evidence(input), dispositions: [{ kind: "accepted", ids: ["second", "first"], reason: "private evidence repaired" }] };
  const publication = databasePublicationProblems({ ...input, worktree, binding: null, read: () => data, policy: {} });
  const findings = [{ role, id: publication.reviewFinding, blocking: false }, ...ids.map(id => ({ role, id, blocking: false,
    recheckedCommit: input.head, evidence: `Rechecked the repaired ${id} measurement` }))];
  const prompt = databaseFindingProblems(worktree, { source, findings }, publication, { verifyReply: () => null });
  assert.ok(ids.every(id => prompt.some(problem => problem.includes(`blocking database finding ${id}`))));
  assert.match(prompt.join("\n"), /first — Rechecked the repaired first measurement/);
  assert.match(prompt.join("\n"), /second — Rechecked the repaired second measurement/);
  const reply = `Accept database findings ${input.head} [first, second] ${publication.reviewFinding}: private evidence repaired`;
  const cleared = databaseFindingProblems(worktree, { source, findings }, publication, { verifyReply: (_program, text) => text === reply });
  assert.equal(cleared.filter(problem => /blocking database finding/.test(problem)).length, 1);
  assert.match(cleared.join("\n"), /blocking database finding unlisted/);
  const unchecked = databaseFindingProblems(worktree, { source, findings: findings.filter(item => item.id !== "second") }, publication,
    { verifyReply: () => assert.fail("an unverified recheck cannot authorize a group") });
  assert.match(unchecked.join("\n"), /blocking database finding second/);
});

test("the database check reads private evidence and an exact operator reply before accepting a recorded cost exception", async t => {
  const { databasePublicationProblems, databaseEvidencePath, databaseFindingProblems } = await import("./database-publication.mjs");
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
  const { committedSourceIdentity } = await import("../../vibe/scripts/tested-head.mjs");
  const source = committedSourceIdentity(worktree, input.head);
  const findings = [{ id: publication.reviewFinding, role: "vibe-database-reviewer", blocking: false }];
  assert.deepEqual(databaseFindingProblems(worktree, { source, findings }, publication), []);
  const retimed = structuredClone(valid);
  retimed.cost.measurements[0].elapsedMs += 4;
  const changed = databasePublicationProblems({ ...options, read: () => retimed });
  const unresolved = databaseFindingProblems(worktree, { source,
    findings: [{ id: "slow-join", role: "vibe-database-reviewer", blocking: true }] }, changed);
  assert.match(unresolved.join("\n"), /current workload/);
  assert.match(unresolved.join("\n"), /slow-join.*verified fix commit/);
  const read = () => ({ workload: valid.workload });
  const bodyText = "Vibe gate override: #1: database cost: seed access is pending";
  const refused = databasePublicationProblems({ ...options, bodyText, read, verifyReply: () => null });
  assert.match(refused.problems.join("\n"), /account-read/);
  const verifyReply = (_program, text) => text ===
    `Approve database cost ${input.base} ${input.head} [account-read]: seed access is pending`;
  assert.deepEqual(databasePublicationProblems({ ...options, bodyText, read, verifyReply }).problems, []);
  assert.match(databasePublicationProblems({ ...options, program: "/fictional/programs/strict", bodyText, read, verifyReply }).problems.join("\n"), /required for this program/);
  assert.match(databasePublicationProblems({ ...options, bodyText, read: () => ({}), verifyReply }).problems.join("\n"), /workload manifest/);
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
  assert.equal(missing.status, 0, missing.stderr);
  const missingReport = JSON.parse(missing.stdout);
  assert.equal(missingReport.status, "blocking-review-findings");
  assert.ok(missingReport.findings.every(item => item.blocking && item.fixCommand.includes(input.head)));
  assert.match(missingReport.findings[0].evidence, /vibe-database-evidence/);

  const badRef = run("classify", "bad-ref");
  assert.equal(badRef.status, 1);
  assert.equal(JSON.parse(run("check", "bad-ref").stdout).status, "blocking-review-findings");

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
  assert.equal(JSON.parse(run("check").stdout).status, "clear");
  const review = JSON.parse(run("review").stdout);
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
