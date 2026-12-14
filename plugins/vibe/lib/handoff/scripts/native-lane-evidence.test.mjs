import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as evidence from "./native-lane-evidence.mjs";
import { unrunCiLanes } from "./full-ci-check.mjs";

const repository = "example/lane-fixture";
const issuer = { provider: "github", id: 37, login: "original-runner" };
const context = "local-ci/vibe-receipt-v1";
const encode = value => Buffer.from(JSON.stringify(value));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "vibe-native-receipt-"));
  const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "core.hooksPath=/dev/null",
    "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const original = path.join(root, "original");
  const checkout = path.join(root, "checkout");
  const bin = path.join(root, "bin");
  mkdirSync(original);
  mkdirSync(bin);
  git(original, "init", "-b", "main");
  git(original, "commit", "--allow-empty", "-m", "base");
  const base = git(original, "rev-parse", "HEAD");
  git(original, "switch", "-c", "feature");
  git(original, "commit", "--allow-empty", "-m", "feature");
  const head = git(original, "rev-parse", "HEAD");
  const tree = git(original, "rev-parse", "HEAD^{tree}");
  git(root, "clone", original, checkout);
  for (const worktree of [original, checkout]) {
    if (worktree === checkout) git(worktree, "remote", "set-url", "origin", `https://github.com/${repository}.git`);
    else git(worktree, "remote", "add", "origin", `https://github.com/${repository}.git`);
    git(worktree, "update-ref", "refs/remotes/origin/main", base);
    git(worktree, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  }
  const statuses = path.join(root, "statuses.json");
  const permission = path.join(root, "permission.json");
  writeFileSync(statuses, "[[]]");
  writeFileSync(path.join(bin, "gh"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (JSON.stringify(args) === JSON.stringify(["api","--paginate","--slurp",${JSON.stringify(`repos/${repository}/commits/${head}/statuses?per_page=100`)},"--hostname","github.com"])) {
  process.stdout.write(fs.readFileSync(${JSON.stringify(statuses)}));
} else if (JSON.stringify(args) === JSON.stringify(["api",${JSON.stringify(`repos/${repository}/collaborators/${issuer.login}/permission`)},"--hostname","github.com"])) {
  process.stdout.write(fs.readFileSync(${JSON.stringify(permission)}));
} else if (args[1] === "user") {
  process.stdout.write(${JSON.stringify(JSON.stringify({ ...issuer, type: "User" }))});
} else if (args[1] === "--method" && args[2] === "POST" && args[3] === ${JSON.stringify(`repos/${repository}/statuses/${head}`)}) {
  const fields = Object.fromEntries(args.filter((_, i) => args[i - 1] === "-f").map(field => field.split("=")));
  const status = { ...fields, creator: ${JSON.stringify(issuer)}, id: 42 };
  const file = ${JSON.stringify(statuses)};
  const [[...prior]] = JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file, JSON.stringify([[status, ...prior]]));
  process.stdout.write(JSON.stringify(status));
} else process.exitCode=1;
`, { mode: 0o755 });
  const previousPath = process.env.PATH;
  process.env.PATH = [bin, previousPath].join(path.delimiter);
  t.after(() => {
    process.env.PATH = previousPath;
    rmSync(root, { recursive: true, force: true });
  });
  const selection = { mode: "full", selectors: {}, specs: [], shard: null };
  const receipt = {
    schema: "vibe.lane-receipt/1", recipe: "native:test-lanes", repository, issuer,
    runId: "00000000-0000-4000-8000-000000000001",
    source: { head, tree, base, headAtEnd: head, cleanAtStart: true, cleanAtEnd: true },
    planned: [{ id: "package", surface: "package", packages: ["@app/shared"], script: "test", selection }],
    executed: [{ id: "package", mode: "executed", exitCode: 0, selection }],
  };
  function approve(value, { creator = issuer, access = "write" } = {}) {
    const bytes = encode(value);
    writeFileSync(statuses, JSON.stringify([[{ context, state: "success", description: `sha256:${digest(bytes)}`, creator }]]));
    writeFileSync(permission, JSON.stringify({ permission: access, user: issuer }));
    return bytes;
  }
  return { original, checkout, head, receipt, approve, permission, statuses };
}

test("publishes a verified exact workflow and grants the PR CI gate credit only while the status issuer can write", t => {
  const { checkout, head, receipt, permission, statuses } = fixture(t);
  const { tree, base } = receipt.source;
  const source = { kind: "github-workflow", path: ".github/workflows/ci.yml", commit: head, sha256: "a".repeat(64) };
  const declared = { path: source.path, source, lanes: [{ name: "test", command: "committed test recipe" }] };
  const result = { repository, commit: head, laneSource: { ...source, base }, passed: true,
    provenance: { host: "cloud-fixture", remote: "true", origin: `https://github.com/${repository}`, commit: head, gitTree: tree },
    lanes: [{ ...declared.lanes[0], passed: true, exitCode: 0 }] };
  assert.deepEqual(unrunCiLanes(checkout, head, { declared, exactCommit: true }), declared.lanes);
  writeFileSync(permission, JSON.stringify({ permission: "write", user: issuer }));
  for (const altered of [
    { ...result, laneSource: { ...result.laneSource, base: "c".repeat(40) } },
    { ...result, lanes: [{ ...result.lanes[0], command: "different recipe" }] },
    { ...result, lanes: [{ ...result.lanes[0], exitCode: 1 }] },
  ]) {
    assert.throws(() => evidence.publishWorkflowReceipt(checkout, head, declared, [altered]), /workflow/);
    assert.equal(readFileSync(statuses, "utf8"), "[[]]", "refuse before a status write");
  }
  const published = evidence.publishWorkflowReceipt(checkout, head, declared, [result]);
  assert.equal(published.statusId, 42);
  assert.equal(evidence.publishWorkflowReceipt(checkout, head, declared, [result]).statusId, 42);
  assert.equal(JSON.parse(readFileSync(statuses, "utf8"))[0].length, 1);
  assert.deepEqual(unrunCiLanes(checkout, head, { declared, exactCommit: true }), []);
  writeFileSync(permission, JSON.stringify({ permission: "read", user: issuer }));
  assert.deepEqual(unrunCiLanes(checkout, head, { declared, exactCommit: true }), declared.lanes);
});

test("ISS-15204 imports and rechecks one authenticated receipt from a separate clone without rewriting its bytes", t => {
  const { checkout, original, head, receipt, approve } = fixture(t);
  const bytes = approve(receipt);
  const directory = path.join(original, ".git", "vibe-lane-receipts");
  mkdirSync(directory);
  const file = `${digest(bytes)}.json`;
  writeFileSync(path.join(directory, file), bytes);
  assert.deepEqual(evidence.verifiedNativeReceipts(checkout, head), []);
  assert.deepEqual(evidence.verifiedNativeReceipts(original, head), [receipt]);
  assert.deepEqual(evidence.importNativeReceipt(checkout, head, readFileSync(path.join(directory, file))), receipt);
  assert.deepEqual(evidence.importNativeReceipt(checkout, head, bytes), receipt);
  assert.deepEqual(readdirSync(path.join(checkout, ".git", "vibe-lane-receipts")), [file]);
  assert.deepEqual(readFileSync(path.join(checkout, ".git", "vibe-lane-receipts", file)), bytes);
  assert.deepEqual(evidence.verifiedNativeReceipts(checkout, head), [receipt]);
  approve(receipt, { access: "read" });
  assert.deepEqual(evidence.verifiedNativeReceipts(checkout, head), []);
  assert.throws(() => evidence.importNativeReceipt(checkout, head, bytes), /issuer/);
});

test("ISS-15204 rejects substitutions of mode, selectors, shard, exit, issuer and source for authentic receipt bytes", t => {
  const { checkout, head, receipt, approve } = fixture(t);
  const bytes = approve(receipt);
  for (const [description, change] of [
    ["mode", copy => { copy.executed[0].mode = "replayed"; }],
    ["shard", copy => { copy.executed[0].selection.shard = { index: 1, total: 2 }; }],
    ["exit", copy => { copy.executed[0].exitCode = 1; }],
    ["issuer", copy => { copy.issuer.id += 1; }],
    ["source", copy => { copy.source.tree = "9".repeat(40); }],
  ]) {
    const altered = JSON.parse(bytes.toString());
    change(altered);
    assert.throws(() => evidence.importNativeReceipt(checkout, head, encode(altered)),
      description === "source" ? /differs from the clean committed repository, head, tree or base/ : /digest lacks a matching/, description);
  }
  const selected = JSON.parse(bytes.toString());
  for (const leg of [...selected.planned, ...selected.executed]) {
    leg.selection = { ...leg.selection, mode: "targeted", selectors: { SMOKE_TAG: "smoke-first" } };
  }
  approve(selected);
  selected.executed[0].selection.selectors.SMOKE_TAG = "smoke-second";
  assert.throws(() => evidence.importNativeReceipt(checkout, head, encode(selected)), /digest lacks a matching/);
  approve(receipt, { creator: { ...issuer, id: 38 } });
  assert.throws(() => evidence.importNativeReceipt(checkout, head, bytes), /issuer differs from the GitHub status creator/);
  for (const change of [{ cleanAtStart: false }, { cleanAtEnd: false }, { headAtEnd: "8".repeat(40) }, { base: "7".repeat(40) }]) {
    const altered = { ...receipt, source: { ...receipt.source, ...change } };
    assert.throws(() => evidence.importNativeReceipt(checkout, head, approve(altered)), /differs from the clean committed repository/);
  }
});

test("ISS-15204 authentic replayed or selected legs cannot witness a complete package suite", t => {
  const { checkout, head, receipt, approve } = fixture(t);
  const required = { packageName: "@app/shared", script: "test" };
  const baseline = JSON.parse(encode(receipt));
  const variants = [
    { ...baseline, executed: [] },
    { ...baseline, executed: [{ ...baseline.executed[0], mode: "replayed" }] },
    { ...baseline, executed: [{ ...baseline.executed[0], exitCode: 1 }] },
    { ...baseline, executed: [{ ...baseline.executed[0], selection: { ...baseline.executed[0].selection, mode: "targeted" } }] },
  ];
  for (const variant of variants) {
    const bytes = approve(variant);
    assert.equal(evidence.nativeReceiptCoversPackage(evidence.importNativeReceipt(checkout, head, bytes), required), false);
  }
  const singleShard = JSON.parse(encode(receipt));
  for (const leg of [...singleShard.planned, ...singleShard.executed]) leg.selection.shard = { index: 1, total: 2 };
  assert.equal(evidence.nativeReceiptCoversPackage(evidence.importNativeReceipt(checkout, head, approve(singleShard)), required), false);
  const bothShards = {
    ...singleShard,
    planned: [...singleShard.planned, { ...singleShard.planned[0], id: "second", selection: { mode: "full", selectors: {}, specs: [], shard: { index: 2, total: 2 } } }],
    executed: [...singleShard.executed, { ...singleShard.executed[0], id: "second", selection: { mode: "full", selectors: {}, specs: [], shard: { index: 2, total: 2 } } }],
  };
  assert.equal(evidence.nativeReceiptCoversPackage(evidence.importNativeReceipt(checkout, head, approve(bothShards)), required), true);
});
