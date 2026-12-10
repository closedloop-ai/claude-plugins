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
  }, {
    "src/accounts.ts": "export const load = () => prisma.account.findMany({ select: { email: true } });",
    "src/handler.ts": "import { fetchRows as read } from '@/bridge';\nexport const run = () => read(100);",
    "src/old.ts": null,
    "prisma/schema.prisma": "model Account { id Int @id }",
    "vercel.json": '{"crons":[{"path":"/tick","schedule":"* * * * *"}]}',
  });
  assert.deepEqual(classifyDatabaseChange(input).changes.map(item => item.file), [
    "prisma/schema.prisma", "src/accounts.ts", "src/handler.ts", "src/old.ts", "vercel.json",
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
      ...identity,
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
