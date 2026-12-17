import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { evidenceFingerprint } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { MACHINE_OUTCOMES } from "../../../lib/vibe/scripts/cloud-outcome-artifact.mjs";
import { validationReceiptName } from "../../../lib/vibe/scripts/cloud-receipts.mjs";
import { githubRepository } from "../../../lib/vibe/scripts/github-remote.mjs";
import { committedSourceIdentity } from "../../../lib/vibe/scripts/tested-head.mjs";
import { bindProvider, git, isolatedVibeEnvironment, makeCheckout, makeHome, PROVIDER_REPO_REMOTE } from "./test-fixtures.mjs";

const command = "pnpm check:source-gates";
const gate = "../../handoff/scripts/guardrails-gate.mjs";
const preflight = "./pr-preflight.mjs";
const consumer = "apps/api/integration.test.mjs";
const dependency = "@fixture/mcp";
const violation = "no-undeclared-workspace-import";
const repository = githubRepository(PROVIDER_REPO_REMOTE);
const gateScript = [
  'import { readFileSync } from "node:fs";',
  'const read = file => readFileSync(file, "utf8");',
  'const dependency = JSON.parse(read("apps/mcp/package.json")).name;',
  'const declared = JSON.parse(read("apps/api/package.json")).dependencies;',
  'if (read("apps/api/integration.test.mjs").includes(dependency) && !Object.hasOwn(declared, dependency)) {',
  '  console.log("no-undeclared-workspace-import: apps/api/integration.test.mjs:1");',
  '  console.error("apps/api must declare " + dependency);',
  '  process.exitCode = 1;',
  '}',
].join("\n");

function fixture(t) {
  const { root, home, cleanup } = makeHome("vibe-source-evidence-");
  t.after(cleanup);
  const worktree = path.join(root, "checkout");
  makeCheckout({ root, home, checkout: worktree, files: {
    "package.json": JSON.stringify({ scripts: { "check:source-gates": "node source-check.mjs" } }),
    "source-check.mjs": gateScript,
    "apps/api/package.json": JSON.stringify({ name: "@fixture/api", dependencies: {} }),
    "apps/mcp/package.json": JSON.stringify({ name: dependency }),
    [consumer]: "export {};\n",
    ".gitignore": "node_modules/\n",
  } });
  const g = (...args) => git(worktree, args, home);
  const base = g("rev-parse", "HEAD");
  mkdirSync(path.join(worktree, "node_modules"));
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "pnpm"),
    '#!/bin/sh\nif [ "$1 $2 $3" = "exec biome check" ]; then exit 0; fi\n[ "$1" = check:source-gates ] || exit 99\nexec node source-check.mjs\n', { mode: 0o755 });
  const env = { ...isolatedVibeEnvironment(home), ...bindProvider(home),
    PATH: [bin, path.dirname(process.execPath), process.env.PATH].join(path.delimiter), LOCAL_HEAVY_BARRED: "0" };
  const run = (script, args, extraEnv = {}) => spawnSync(process.execPath,
    [fileURLToPath(new URL(script, import.meta.url)), "--worktree", worktree, "--base", base, ...args],
    { env: { ...env, ...extraEnv }, encoding: "utf8" });
  const commit = message => { g("add", "."); g("commit", "--quiet", "-m", message); return g("rev-parse", "HEAD"); };
  const check = () => {
    const execution = run(preflight, ["--title", "Report source gates"]);
    assert.equal(execution.status, 0, execution.stderr);
    return { ...JSON.parse(execution.stdout), stderr: execution.stderr };
  };
  return { worktree, g, run, commit, check };
}

test("handoff's documented command records an undeclared workspace import on the exact ready head", (t) => {
  const f = fixture(t);
  writeFileSync(path.join(f.worktree, consumer), 'import "@fixture/mcp/src/source.mjs";\n');
  const head = f.commit("add workspace import");
  const run = f.run(gate, []);
  assert.equal(run.status, 1, run.stderr);
  assert.ok(JSON.parse(run.stdout).checks_run.includes("source-gates"));
  const result = f.check();
  assert.equal(result.sourceGates.command, command);
  assert.deepEqual(result.sourceGates.source, committedSourceIdentity(f.worktree, head));
  assert.equal(result.sourceGates.exitCode, 1);
  assert.ok(result.sourceGates.failureLines.some(line => line.includes(violation)));
  assert.match(result.stderr, /no-undeclared-workspace-import: apps\/api\/integration\.test\.mjs:1/);
  assert.match(result.stderr, /apps\/api must declare @fixture\/mcp/);
  assert.match(result.stderr, /Fix the failures before opening and report the result in the PR test plan/);
});

test("preflight advises about missing or stale evidence and a dirty run cannot attest to a commit", (t) => {
  const f = fixture(t);
  const assertMissing = () => {
    const result = f.check();
    assert.equal(result.sourceGates, undefined);
    assert.match(result.stderr, /No source-gate result for head/);
  };
  assertMissing();
  writeFileSync(path.join(f.worktree, consumer), "export const fixtureReady = true;\n");
  const before = f.commit("change fixture without a workspace import");
  const run = f.run(gate, []);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(f.check().sourceGates.source.head, before);
  f.g("commit", "--quiet", "--allow-empty", "-m", "change commit but keep tree");
  assertMissing();
  writeFileSync(path.join(f.worktree, consumer), 'import "@fixture/mcp/src/source.mjs";\n');
  assert.equal(f.run(gate, []).status, 1);
  assertMissing();
});

test("preflight reads approved cloud evidence without running a local source gate", (t) => {
  const f = fixture(t);
  const head = f.g("rev-parse", "HEAD");
  const skipped = f.run(gate, [], { LOCAL_HEAVY_BARRED: "1" });
  assert.equal(skipped.status, 3, skipped.stderr);
  assert.match(skipped.stdout, /approved cloud pre-PR batch/);
  assert.equal(f.check().sourceGates, undefined);
  const file = path.join(f.worktree, ".git", validationReceiptName(head, "b".repeat(64)));
  const firstLine = "no-undeclared-workspace-import: earlier diagnostic outside the tail";
  const log = path.join(f.worktree, ".git", "retained-source-gates.log");
  writeFileSync(log, firstLine);
  const fingerprint = evidenceFingerprint(log);
  const lane = { name: "source-gates", command, exitCode: 1, passed: false, stderrTail: "another gate failed",
    streamAttachments: { stdout: { file: fingerprint.path, sha256: fingerprint.sha256 } } };
  const saved = {
    commit: head, requestDigest: "b".repeat(64), status: "completed", outcomeTransport: MACHINE_OUTCOMES,
    validationReport: { commit: head, repository, lanes: [lane], provenance: {
      commit: head, gitTree: "0".repeat(40), remote: "true", origin: PROVIDER_REPO_REMOTE, host: "cloud-fixture",
    } },
  };
  const save = () => writeFileSync(file, JSON.stringify(saved));
  save();
  assert.match(f.check().stderr, /No source-gate result for head/);
  saved.validationReport.provenance.gitTree = f.g("rev-parse", "HEAD^{tree}");
  save();
  const result = f.check();
  assert.equal(result.sourceGates.host, "cloud-fixture");
  assert.deepEqual(result.sourceGates.source, committedSourceIdentity(f.worktree, head));
  assert.deepEqual(result.sourceGates.failureLines, [firstLine, "another gate failed"]);
  assert.match(result.stderr, /earlier diagnostic outside the tail/);
});

test("the writer has the source-gate step even when using a route outside handoff", () => {
  const instructions = readFileSync(new URL("../../../agents/vibe-change-worker.md", import.meta.url), "utf8").replace(/\s+/g, " ");
  assert.match(instructions, /Before a ready push or any PR, run the declared source gates on the committed head/);
  assert.match(instructions, /If local runs are barred, add the exact command to the approved .cloud-worker\.mjs validate. batch/);
  assert.match(instructions, /Share failure lines with the orchestrator, fix failures before opening, and cite the result and head in the PR test plan/);
});
