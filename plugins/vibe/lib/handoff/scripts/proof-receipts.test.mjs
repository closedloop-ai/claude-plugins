import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  acceptCannotReproduce, acceptFeature, classifyWork, proofGateProblems, proofTicketText, readProofReceipt, recordCannotReproduce, recordCommandRun,
  recordMutationProof, recordQuotedCommand, recordReproduction, refreshProofs, TEST_RUNNERS, writeMutantInventory,
} from "./proof-receipts.mjs";
import { boundReviewContext } from "./review-context.mjs";
import { changedTestCases } from "./proof-parsers.mjs";
import { reviewBrief } from "./review-context-test-support.mjs";
import { localPlanPaths, sessionDecisionTable } from "../../vibe/scripts/session-artifact-paths.mjs";
import { pullRequestChangeFacts } from "../../../skills/vibe/scripts/pr-preflight.mjs";
import { exportProofSession } from "../../vibe/scripts/session-record.mjs";
import { testIntegrityCandidates, testIntegrityProblems, valueProofStillHolds } from "../../../skills/handoff/scripts/test-integrity.mjs";

const TICKET = "## Bug report\nSteps to reproduce: open the Sessions list with two archived sessions; it shows none.\n";
const AUTHORING = { request: "r1-build", grant: "tests-required" };
const ADD_TEST = "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { add } from './add.mjs';\n\ntest('adds two numbers', () => {\n  assert.equal(add(1, 2), 3);\n});\n";

test("the usage header documents every available receipt action", () => {
  const script = new URL("./proof-receipts.mjs", import.meta.url);
  const usage = readFileSync(script, "utf8").split("\nimport ", 1)[0];
  const documented = [...new Set([...usage.matchAll(/^\/\/\s+proof-receipts\.mjs\s+([\w-]+)/gm)].map(match => match[1]))];
  const result = spawnSync(process.execPath, [fileURLToPath(script), "unknown", "--worktree", process.cwd()], { encoding: "utf8" });
  assert.equal(result.status, 1);
  const { error } = JSON.parse(result.stdout);
  const actions = /^unknown action unknown; use (.+)$/.exec(error)[1].split(", ");
  assert.deepEqual(documented.sort(), actions.sort());
});

/** A repository at the buggy parent with the fix and its new test uncommitted, as a writer leaves it. */
function fixture(t, { flagKeys = { surfaces: [] }, summary = "Sessions list shows archived sessions", liveTicket = "ISS-1" } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "vibe-proof-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktree = path.join(root, "wt");
  mkdirSync(path.join(worktree, "src"), { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "vibe/fix", worktree]);
  writeFileSync(path.join(worktree, "src", "add.mjs"), "export const add = (a, b) => a - b;\n");
  git("add", ".");
  git("-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "base");
  const parent = git("rev-parse", "HEAD");
  const gitDir = git("rev-parse", "--absolute-git-dir");
  writeFileSync(path.join(gitDir, "vibe-session.json"), JSON.stringify({ status: "active", baseCommit: parent, ...(liveTicket ? { liveTicket } : {}), summary, ...(flagKeys ? { flagKeys } : {}) }));
  writeFileSync(path.join(worktree, "src", "add.mjs"), "export const add = (a, b) => a + b;\n");
  writeFileSync(path.join(worktree, "src", "add.test.mjs"), ADD_TEST);
  const evidence = (name, text) => { const file = path.join(root, name); writeFileSync(file, text); return file; };
  const commit = () => {
    git("add", ".");
    git("-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-qm", "fix");
    return git("rev-parse", "HEAD");
  };
  return { root, worktree, gitDir, parent, git, evidence, commit };
}

function reproduce(f, overrides = {}) {
  return recordReproduction(f.worktree, {
    parent: f.parent, surface: "Sessions list", data: "seed derived from the reporter's two archived sessions",
    steps: "open the Sessions list with the seed loaded", parentEvidence: f.evidence("parent.txt", "Sessions list: 0 rows\n"),
    fixEvidence: f.evidence("fix.txt", "Sessions list: 2 rows\n"), ...overrides,
  });
}

function proveAddTest(f) {
  return recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "adds two numbers", target: "src/add.mjs",
    mutation: "add subtracts", find: "a + b", replace: "a - b", command: "node --test src/add.test.mjs", ...AUTHORING });
}

test("assertion receipts for the same case coexist with a legacy case receipt", (t) => {
  const f = fixture(t);
  const legacy = proveAddTest(f);
  const spec = { ...legacy, ...AUTHORING };
  const first = `value:${legacy.path}:6:1`;
  const second = `value:${legacy.path}:6:2`;
  recordMutationProof(f.worktree, { ...spec, candidate: first });
  recordMutationProof(f.worktree, { ...spec, candidate: second });
  recordMutationProof(f.worktree, { ...spec, candidate: first });
  assert.deepEqual(readProofReceipt(f.worktree).mutations.map(({ candidate }) => candidate), [undefined, second, first]);
});

/** The gate as handoff runs it, after the writer records the table's mutant inventory from the log (inventory: false keeps a hand-written table). */
const gate = (f, { inventory = true, ...options } = {}) => {
  if (inventory) writeMutantInventory(f.worktree);
  return proofGateProblems(f.worktree, { base: f.parent, ticketText: TICKET, bodyText: "", ...options });
};

function detachedFixture(t, { testSource = ADD_TEST, testCase = "adds two numbers", target = "src/add.mjs", files = {}, summary } = {}) {
  const f = fixture(t, { summary });
  writeFileSync(path.join(f.worktree, "src", "add.test.mjs"), testSource);
  for (const [file, source] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(f.worktree, file)), { recursive: true });
    writeFileSync(path.join(f.worktree, file), source, { mode: file.endsWith(".sh") ? 0o755 : 0o644 });
  }
  const sessionFile = path.join(f.gitDir, "vibe-session.json");
  writeFileSync(sessionFile, JSON.stringify({ ...JSON.parse(readFileSync(sessionFile)), slug: "fix" }));
  f.commit();
  const detached = path.join(f.root, "detached");
  f.git("worktree", "add", "--detach", detached, "HEAD");
  const binding = exportProofSession(f.worktree);
  const spec = { path: "src/add.test.mjs", case: testCase, target,
    mutation: "subtract instead", find: "a + b", replace: "a - b", command: "node --test src/add.test.mjs",
    grant: AUTHORING.grant, requestId: AUTHORING.request };
  const cli = (...args) => {
    const file = fileURLToPath(new URL("./proof-receipts.mjs", import.meta.url));
    const run = spawnSync(process.execPath, [file, ...args], { encoding: "utf8" });
    assert.ok(run.stdout, run.stderr);
    const json = JSON.parse(run.stdout);
    assert.equal(run.status, json.ok ? 0 : 1, run.stderr);
    return json;
  };
  const manifest = (cases = [spec]) => f.evidence("manifest.json", JSON.stringify({ cases, base: f.parent }));
  const out = path.join(f.root, "remote.json");
  const run = (cases = manifest(), identity = binding) => cli("mutation", "--worktree", detached,
    "--proof-session", JSON.stringify(identity), "--cases", cases, "--out", out);
  const load = () => JSON.parse(readFileSync(out, "utf8"));
  const importBatch = (cases = manifest()) => cli("import-mutation", "--worktree", f.worktree, "--cases", cases, "--from", out);
  return { ...f, binding, detached, spec, manifest, out, run, load, importBatch, cli };
}

/** The real Desktop runner through both calls; `pnpm`, the selected test and the Linux platform are local stand-ins. */
function desktopFixture(t, { pnpm = "[ \"$*\" = 'install --frozen-lockfile' ]", preload = "", observe = "", files, target } = {}) {
  const f = detachedFixture(t, { testSource: "test('adds two numbers', () => {});\n", files, target });
  const root = realpathSync(f.root);
  chmodSync(root, 0o755);
  const bin = path.join(root, "bin");
  mkdirSync(bin, { mode: 0o755 });
  const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  writeFileSync(path.join(bin, "pnpm"), `#!/bin/sh\n${pnpm}\n`, { mode: 0o755 });
  const simulator = path.join(root, "selection.mjs");
  writeFileSync(simulator, `
    import assert from "node:assert/strict";
    import { execFileSync } from "node:child_process";
    import { appendFileSync, readFileSync } from "node:fs";
    ${observe}
    const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
    assert.equal(git("rev-parse", "HEAD"), ${JSON.stringify(f.binding.head)});
    assert.match(process.cwd(), /vibe-lane-results-[a-zA-Z0-9]{6}\\/mutation\\/checkout$/);
    console.log("Running 1 test using 1 worker");
    if (readFileSync(${JSON.stringify(f.spec.target)}, "utf8").includes("a - b")) {
      console.log("not ok 1 - adds two numbers");
      process.exitCode = 1;
    } else console.log("  1 passed");
  `);
  const runner = fileURLToPath(new URL("../../vibe/scripts/cloud-mutation-proof.mjs", import.meta.url));
  const linux = "data:text/javascript," + encodeURIComponent(
    `${preload}\nObject.defineProperty(process, "platform", {value: "linux"})`);
  const request = Buffer.from(JSON.stringify({ binding: f.binding, manifest: JSON.parse(readFileSync(f.manifest(), "utf8")),
    desktop: `"${process.execPath}" "${simulator}"` })).toString("base64url");
  const parent = mkdtempSync(path.join(root, "vibe-lane-results-"));
  const phase = (name, environment = {}) => spawnSync(process.execPath, ["--import", linux, runner, request, name, parent], {
    cwd: f.detached, env: { ...process.env, CLAUDE_CODE_REMOTE: "true", PATH: bin + path.delimiter + process.env.PATH, ...environment },
    encoding: "utf8",
  });
  return { ...f, root, git, parent, phase };
}

test("the isolated Desktop phases produce one importable checkpoint", (t) => {
  const f = desktopFixture(t);
  const { git, parent, phase: run } = f;
  const mutant = run("mutant");
  assert.equal(mutant.status, 0, mutant.stderr);
  assert.equal(mutant.stdout, "");
  const scratch = path.join(parent, "mutation", "checkout");
  assert.equal(git(scratch, "rev-parse", "HEAD"), f.binding.head);
  assert.equal(git(scratch, "status", "--porcelain"), "");
  assert.equal(git(f.detached, "status", "--porcelain"), "");
  const restored = run("restored");
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(existsSync(scratch), false);
  const matched = /^VIBE_MUTATION_PROOF_BEGIN\n(.*)\nVIBE_MUTATION_PROOF_END$/m.exec(restored.stdout);
  assert.ok(matched, restored.stdout);
  const checkpoint = JSON.parse(matched[1]);
  assert.equal(checkpoint.mutationLog[0].outcome, "killed");
  assert.match(checkpoint.proofs[0].observedRestore, /1 passed/);
  writeFileSync(f.out, matched[1]);
  assert.deepEqual(f.importBatch(), { ok: true, result: { imported: 1 } });
});

/**
 * A root cloud host. This suite cannot change users, so each call keeps its requested user in `seen` and runs as this
 * one. Once the checkout is handed over, a Git call that does not ask for its owner sees another user's folder.
 * `inherited` is the environment of a child whose caller passes none.
 */
const rootHost = (seen, inherited = "process.env") => `
  import child from "node:child_process";
  import fs from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  const started = process.env;
  let handedOver = process.argv.includes("restored");
  process.getuid = process.getgid = () => 0;
  fs.lchownSync = () => { handedOver = true; };
  for (const name of ["spawnSync", "execFileSync"]) {
    const start = child[name];
    child[name] = (command, args, { uid, gid, ...options } = {}) => {
      const shell = command === "/bin/sh";
      const requested = args.includes("install") ? args.at(-5) : shell && args.length === 2 ? String(uid) : undefined;
      const git = command === "git" && handedOver ? args[args[0] === "-C" ? 2 : 0] : undefined;
      const written = shell && args.length === 4 ? args[3] : undefined;
      if (requested || git || written) fs.appendFileSync(${JSON.stringify(seen)}, JSON.stringify({ requested, git, written, uid }) + "\\n");
      const env = options.env ?? ${inherited};
      return start(command, args.map(value => value === "65534" ? "" : value),
        { ...options, env: git && uid === undefined ? { ...env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" } : env });
    };
  }
  syncBuiltinESMExports();`;

for (const asRoot of [false, true]) {
  test(`ISS-16226 AC-100: the isolated install and both Desktop test runs get the ${asRoot ? "root" : "non-root"} host's proxy and CA settings`, (t) => {
    const seen = path.join(mkdtempSync(path.join(realpathSync(tmpdir()), "vibe-network-")), "seen");
    t.after(() => rmSync(path.dirname(seen), { recursive: true, force: true }));
    const preload = asRoot ? rootHost(seen) : "";
    const report = `appendFileSync(${JSON.stringify(seen)}, JSON.stringify({ run: process.argv[2] ?? "test", env: process.env,
      ca: readFileSync(process.env.SSL_CERT_FILE, "utf8"), mode: (statSync(process.env.SSL_CERT_FILE).mode & 0o777).toString(8) }) + "\\n");`;
    const recorder = path.join(path.dirname(seen), "record.mjs");
    writeFileSync(recorder, `import { appendFileSync, readFileSync, statSync } from "node:fs";\n${report}\n`);
    const f = desktopFixture(t, { preload, observe: `import { statSync } from "node:fs";\n${report}`,
      pnpm: `[ "$1" = --version ] && echo 12.14.0\nexec "${process.execPath}" "${recorder}" "$1"`,
      files: { "package.json": JSON.stringify({ packageManager: "pnpm@12.14.0" }) } });
    const bundle = path.join(path.dirname(seen), "root-only.pem");
    writeFileSync(bundle, "fixture certificate", { mode: 0o600 });
    const network = { HTTPS_PROXY: "http://operator:hunter2@proxy.internal:3128", http_proxy: "http://operator:hunter2@plain.internal:3128",
      NO_PROXY: "localhost", SSL_CERT_FILE: bundle, NODE_USE_ENV_PROXY: "1", SAMPLE_TOKEN: "fixture-token" };
    for (const phase of ["mutant", "restored"]) {
      const result = f.phase(phase, network);
      assert.equal(result.status, 0, result.stderr);
    }
    const records = readFileSync(seen, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const commit = records.filter(({ run, env }) => env && run !== "--version");
    assert.deepEqual(commit.map(({ run }) => run), ["install", "test", "test"], "one install, the mutant and the restored run");
    const actorOwnsBundle = process.getuid() === 65534;
    for (const { run, env, ca, mode } of commit) {
      assert.deepEqual([env.HTTPS_PROXY, env.http_proxy, env.NO_PROXY, env.NODE_USE_ENV_PROXY],
        ["http://proxy.internal:3128", "http://plain.internal:3128", "localhost", "1"], run);
      assert.doesNotMatch(JSON.stringify(env), /hunter2|fixture-token/, "no credential reaches commit code");
      assert.equal(ca, "fixture certificate");
      if (asRoot && !actorOwnsBundle) {
        assert.match(env.SSL_CERT_FILE, /\/mutation\/ca-(?:mutant|restored)\/SSL_CERT_FILE$/);
        assert.equal(mode, "644", "the actor can read its copy");
      } else assert.equal(env.SSL_CERT_FILE, bundle);
    }
    if (!asRoot) return;
    const fetched = records.find(({ run, env }) => env && run === "--version");
    assert.equal(fetched.env.HTTPS_PROXY, network.HTTPS_PROXY, "root fetches the pinned pnpm with the host's own settings");
    assert.deepEqual(records.flatMap(({ requested }) => requested ?? []), ["65534", "65534", "65534"], "the install and both runs are the actor's");
    assert.equal(existsSync(path.join(f.parent, "mutation")), false, "the CA copies go with the proof's directory");
  });
}

const printedProof = (stdout) => /^VIBE_MUTATION_PROOF_BEGIN\n(.*)\nVIBE_MUTATION_PROOF_END$/m.exec(stdout)?.[1] ?? "";

// cse_01H58iae249himFXtm1cEzoJ stopped with "detected dubious ownership" at the first of these reads.
for (const [host, inherited, environment] of [
  ["whose Node ignores a replaced process.env, as 26.11 to 26.13 do", "started", {}],
  ["with a Git setting that resets the trusted folders", "process.env", { GIT_CONFIG_PARAMETERS: "'safe.directory='" }],
]) test(`ISS-16226 AC-101: both calls use the isolated checkout as its owner on a root host ${host}`, (t) => {
  const scratch = mkdtempSync(path.join(realpathSync(tmpdir()), "vibe-owner-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const seen = path.join(scratch, "seen");
  // GitHub's runners trust every folder in their system settings, so this account's settings reset that first.
  const settings = path.join(scratch, "gitconfig");
  writeFileSync(settings, "[safe]\n\tdirectory =\n");
  // A changed test helper as the target adds the reads of the session's own diff.
  const target = "src/fixtures/add.mjs";
  const f = desktopFixture(t, { preload: rootHost(seen, inherited), target, files: { [target]: "export const add = (a, b) => a + b;\n" } });
  for (const phase of ["mutant", "restored"]) {
    writeFileSync(seen, "");
    const result = f.phase(phase, { GIT_CONFIG_GLOBAL: settings, ...environment });
    assert.equal(result.status, 0, result.stderr);
    const calls = readFileSync(seen, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(({ git, written }) => git || written);
    assert.deepEqual([...new Set(calls.flatMap(({ git }) => git ?? []))].sort(), ["cat-file", "diff", "ls-files", "ls-tree", "merge-base", "rev-parse", "status"]);
    assert.equal(calls.filter(({ written }) => written?.endsWith("/checkout/" + target)).length, phase === "mutant" ? 2 : 0, "the mutant and the original");
    assert.deepEqual(calls.filter(({ uid }) => uid !== 65534), [], "nothing else uses the checkout as root");
    if (phase === "restored") writeFileSync(f.out, printedProof(result.stdout));
  }
  assert.deepEqual(f.importBatch(), { ok: true, result: { imported: 1 } });
});

test("ISS-16226 AC-101: a proof made on a host with a strict file mask still imports", (t) => {
  const f = desktopFixture(t, { preload: "process.umask(0o077);", files: { "run.sh": "#!/bin/sh\n" } });
  const mutant = f.phase("mutant");
  assert.equal(mutant.status, 0, mutant.stderr);
  const restored = f.phase("restored");
  assert.equal(restored.status, 0, restored.stderr);
  writeFileSync(f.out, printedProof(restored.stdout));
  assert.deepEqual(f.importBatch(), { ok: true, result: { imported: 1 } });
});

test("detached mutation checkpoints resume and the gate credits each imported run", (t) => {
  const f = detachedFixture(t);
  const first = f.run();
  assert.equal(first.ok, true, first.error);
  const cases = f.manifest([f.spec, { ...f.spec, mutation: "multiply instead", replace: "a * b" }]);
  const resumed = f.run(cases);
  assert.equal(resumed.ok, true, resumed.error);
  const artifact = f.load();
  assert.deepEqual(artifact.mutationLog.slice(0, 1), first.result.mutationLog);
  assert.deepEqual(artifact.mutationLog.map(({ outcome }) => outcome), ["killed", "killed"]);
  assert.deepEqual(f.importBatch(cases), { ok: true, result: { imported: 2 } });
  assert.deepEqual(f.importBatch(cases), { ok: true, result: { imported: 0 } });
  assert.deepEqual(readProofReceipt(f.worktree).mutationLog, artifact.mutationLog);
  assert.deepEqual(gate(f, { ticketText: "" }), []);
});

test("detached mutation refuses the wrong commit, tree, or dirty worktree and refuses a stale import", (t) => {
  const f = detachedFixture(t);
  assert.match(f.run(f.manifest(), { ...f.binding, head: f.parent }).error, /exact commit/);
  assert.match(f.run(f.manifest(), { ...f.binding, tree: "a".repeat(40) }).error, /exact tree/);
  const stray = path.join(f.detached, "stray");
  writeFileSync(stray, "uncommitted");
  assert.match(f.run().error, /changes outside/);
  rmSync(stray);
  const result = f.run();
  assert.equal(result.ok, true, result.error);
  writeFileSync(path.join(f.worktree, "new.txt"), "new head");
  f.commit();
  assert.match(f.importBatch().error, /stale mutation proof: lead commit differs/);
  assert.deepEqual(readProofReceipt(f.worktree).mutationLog, []);
});

test("detached mutation import verifies every entry against the lead manifest before writing", (t) => {
  const f = detachedFixture(t);
  const cases = f.manifest([f.spec, { ...f.spec, mutation: "multiply instead", replace: "a * b" }]);
  const result = f.run(cases);
  assert.equal(result.ok, true, result.error);
  const { sha256, ...body } = f.load();
  for (const [field, value] of Object.entries({ command: "true", targetSha256: "a".repeat(64), replaceSha256: "a".repeat(64) })) {
    const edited = structuredClone(body);
    edited.mutationLog[1][field] = value;
    writeFileSync(f.out, JSON.stringify({ ...edited, sha256: createHash("sha256").update(JSON.stringify(edited)).digest("hex") }));
    assert.match(f.importBatch(cases).error, new RegExp(`tampered mutation entry 2 .* ${field} differs`));
    assert.deepEqual(readProofReceipt(f.worktree).mutationLog, []);
  }
  const differentSession = { ...body, binding: { ...body.binding, sessionId: "another-lead" } };
  writeFileSync(f.out, JSON.stringify({ ...differentSession, sha256 }));
  assert.match(f.importBatch(cases).error, /binding mismatch: sessionId differs/);
});

test("AC-10 AC-1 a bug-fix session with no reproduction receipt is refused", (t) => {
  const f = fixture(t);
  classifyWork(f.worktree, { kind: "bug-fix", source: "ISS-1 is a bug report" });
  proveAddTest(f);
  assert.deepEqual(gate(f), ["bug fix: no reproduction receipt and no accepted cannot-reproduce reason for this head (proof-receipts.mjs repro)"]);
});

test("AC-10 AC-2 red-then-green on the named surface passes and records parent, fix, surface, data, steps and both runs", (t) => {
  const f = fixture(t);
  classifyWork(f.worktree, { kind: "bug-fix", source: "ISS-1 is a bug report" });
  reproduce(f);
  proveAddTest(f);
  assert.deepEqual(gate(f), []);
  const { reproduction } = readProofReceipt(f.worktree);
  assert.equal(reproduction.parent, f.parent);
  assert.equal(reproduction.fix.head, f.parent);
  assert.match(reproduction.fix.treeSha256, /^[a-f0-9]{64}$/);
  assert.equal(reproduction.surface, "Sessions list");
  assert.equal(reproduction.data, "seed derived from the reporter's two archived sessions");
  assert.equal(reproduction.steps, "open the Sessions list with the seed loaded");
  assert.match(reproduction.parentRun.evidence.sha256, /^[a-f0-9]{64}$/);
  assert.match(reproduction.fixRun.evidence.sha256, /^[a-f0-9]{64}$/);
});

test("AC-10 AC-2 a reproduction receipt for a different head is refused, and committing the same tree keeps it", (t) => {
  const f = fixture(t);
  classifyWork(f.worktree, { kind: "bug-fix", source: "ISS-1 is a bug report" });
  reproduce(f);
  proveAddTest(f);
  const head = f.commit();
  assert.deepEqual(gate(f), [], "ROOT committing the recorded tree keeps the receipt");
  assert.deepEqual(gate(f, { head }), [], "the committed tree has passing evidence");
  writeFileSync(path.join(f.worktree, "src", "add.mjs"), "export const add = (a, b) => b + a;\n");
  assert.ok(gate(f).includes("bug fix: the reproduction receipt covers a different head; reproduce again on this one"));
});

test("AC-1 a reproduction on a surface the report does not name is refused", (t) => {
  const f = fixture(t);
  classifyWork(f.worktree, { kind: "bug-fix", source: "ISS-1 is a bug report" });
  reproduce(f, { surface: "Settings page" });
  proveAddTest(f);
  assert.deepEqual(gate(f), ["bug fix: the reproduction surface \"Settings page\" is not named in the ticket"]);
});

test("AC-1 a feature ticket whose plan classifies the work as a bug fix is refused without a reproduction receipt", (t) => {
  const f = fixture(t, { summary: "Archived filter on the Sessions list" });
  const ticketText = "## Feature\nAdd an archived filter to the Sessions list.\n";
  proveAddTest(f);
  assert.deepEqual(gate(f, { ticketText }), [], "a feature ticket and summary with no plan classification need no reproduction");
  const { plans } = localPlanPaths(f.worktree);
  mkdirSync(plans, { recursive: true });
  writeFileSync(path.join(plans, "wt.md"), "# Implementation Plan: archived filter\n\n## Summary\n\n- **Kind:** bug fix\n");
  assert.deepEqual(gate(f, { ticketText }), ["bug fix: no reproduction receipt and no accepted cannot-reproduce reason for this head (proof-receipts.mjs repro)"]);
  reproduce(f);
  assert.deepEqual(gate(f, { ticketText }), []);
});

test("AC-1 the plan line the writer instructions name classifies the work, and its feature form does not", (t) => {
  const instructions = readFileSync(fileURLToPath(new URL("../../../agents/vibe-change-worker.md", import.meta.url)), "utf8");
  const named = /`classify` the work as the ticket or plan does and record it in the plan as `(Kind: bug fix)` or `(Kind: feature)`/.exec(instructions.replace(/\s+/g, " "));
  assert.ok(named, "vibe-change-worker.md names the plan's kind line in its classify sentence");
  const f = fixture(t, { summary: "Archived filter on the Sessions list" });
  const ticketText = "## Feature\nAdd an archived filter to the Sessions list.\n";
  proveAddTest(f);
  const { plans } = localPlanPaths(f.worktree);
  mkdirSync(plans, { recursive: true });
  writeFileSync(path.join(plans, "wt.md"), `# Implementation Plan: archived filter\n\n## Summary\n\n- ${named[2]}\n`);
  assert.deepEqual(gate(f, { ticketText }), [], "the feature line does not classify the work as a bug fix");
  writeFileSync(path.join(plans, "wt.md"), `# Implementation Plan: archived filter\n\n## Summary\n\n- ${named[1]}\n`);
  assert.deepEqual(gate(f, { ticketText }), ["bug fix: no reproduction receipt and no accepted cannot-reproduce reason for this head (proof-receipts.mjs repro)"]);
});

test("AC-10 AC-4 a surface named like a lane is reproduced on, at record time and at the gate; a test-file surface is still refused", (t) => {
  for (const surface of ["GitHub integration settings", "the status mutation toast", "e2e status page"]) {
    const f = fixture(t);
    classifyWork(f.worktree, { kind: "bug-fix", source: "ISS-1 is a bug report" });
    reproduce(f, { surface });
    proveAddTest(f);
    assert.deepEqual(gate(f, { ticketText: `## Bug report\nSteps to reproduce: open ${surface}; it shows none.\n` }), [], surface);
  }
  const f = fixture(t);
  assert.throws(() => reproduce(f, { surface: "src/add.test.mjs" }), /test lane result is never a reproduction/);
  classifyWork(f.worktree, { kind: "bug-fix", source: "ISS-1 is a bug report" });
  reproduce(f);
  proveAddTest(f);
  editReceipt(f, (receipt) => { receipt.reproduction.surface = "src/add.test.mjs"; });
  assert.ok(gate(f, { ticketText: `${TICKET}Seen in src/add.test.mjs.\n` }).some((problem) => problem.startsWith("bug fix: a test lane result is never a reproduction (src/add.test.mjs)")));
});

const CHAINED_ENV_SURFACE = "cd tools && CI=1 npm test";

/**
 * With no run command recorded: one surface per runner of the classifier's table, options and subcommands before the
 * test form, chains, env-prefixed forms and lane-name forms; a command ending a sentence, a `:suffix` script name, a
 * backticked or comma-ended command followed by more words; and a runner followed by a test word or run alone, then
 * product words (fail-closed: recording a run command is the way to use such a surface). `cargo nextest run` is a
 * test command only when the longest runner prefix wins.
 */
const TEST_FORM_SURFACES = [
  "pnpm test.", "vitest.", "yarn jest:ci", "npx jest.", "uv run pytest.", "dagger call e-2-e.", "`pnpm test` on CI", "pnpm test, then check",
  "Go test connection", "make test reports page", "jest settings", "Vitest settings", "pytest docs page",
  "pnpm test", "npm run test:e2e", "npx jest", "yarn test", "bun test", "vitest run", "playwright test", "jest", "mocha", "pytest tools",
  "python -m pytest tools", "python3 -m pytest", "uv run pytest", "make test", "cargo test", "go test ./...", "node --test src", "cypress run",
  "stryker run", "npx vitest run src/add.test.ts", "npx playwright test", "dagger call e-2-e", "turbo run test", "unittest discover", "python -m unittest",
  "cargo nextest run", "dagger call api-integration-tests", "node scripts/x.mjs --test", "npm t",
  "pnpm --filter web test:e2e", "pnpm -r test", "make -C tools test", "uv run --frozen pytest", "yarn workspace web test", "cd tools/x && npm test",
  "CI=1 pnpm test", "NODE_ENV=test DEBUG='pw api' npx playwright test", "env CI=1 pnpm test", CHAINED_ENV_SURFACE,
  "e2e", "mutation", "integration tests", "the unit and integration suites", "unit-tests", "integration_tests", "end-to-end tests",
];
/** Product surfaces that only contain a lane or runner word, or a runner with no test form. */
const PRODUCT_SURFACES = ["GitHub integration settings", "npm integration settings", "Unit conversion settings", "npm package page",
  "cypress dashboard", "go to settings", "cd app && npm start", "npm integration settings.", "GitHub integration settings, billing tab"];

test("AC-10 AC-4 the test-form classifier refuses each runner of its table, env-prefixed commands and lane-name forms with no run command, at record time and at the gate; product surfaces with a lane word pass", (t) => {
  const lane = (surface) => `bug fix: a test lane result is never a reproduction (${surface}); reproduce the reported behavior on the surface the report names`;
  const wrong = TEST_RUNNERS.filter(({ prefix }) => !TEST_FORM_SURFACES.some((surface) => surface === prefix || surface.startsWith(`${prefix} `)))
    .map(({ prefix }) => `no test row for runner ${prefix}`);
  const recorded = fixture(t);
  const checked = fixture(t);
  classifyWork(checked.worktree, { kind: "bug-fix", source: "ISS-1 is a bug report" });
  reproduce(checked);
  proveAddTest(checked);
  for (const surface of TEST_FORM_SURFACES) {
    try { reproduce(recorded, { surface }); wrong.push(`record accepts ${surface}`); }
    catch (error) { if (!/test lane result is never a reproduction/.test(error.message)) wrong.push(`record fails ${surface}: ${error.message}`); }
    editReceipt(checked, (receipt) => { receipt.reproduction.surface = surface; });
    if (!gate(checked, { ticketText: `${TICKET}Seen in ${surface}.\n` }).includes(lane(surface))) wrong.push(`gate accepts ${surface}`);
  }
  const product = fixture(t);
  classifyWork(product.worktree, { kind: "bug-fix", source: "ISS-1 is a bug report" });
  proveAddTest(product);
  for (const surface of PRODUCT_SURFACES) {
    try { reproduce(product, { surface }); } catch (error) { wrong.push(`record refuses ${surface}: ${error.message}`); continue; }
    const problems = gate(product, { ticketText: `## Bug report\nSteps to reproduce: open ${surface}; it shows none.\n` });
    if (problems.length) wrong.push(`gate refuses ${surface}: ${problems.join("; ")}`);
  }
  assert.deepEqual(wrong, []);
});

/**
 * Every surface the classifier's review rounds named, with its verdict when no run command is recorded: refused as a
 * test form, or accepted as a product surface. A test form counts only when it leads the surface.
 */
const SURFACE_VERDICTS = [
  ["unit-tests, then check", "refused"], ["unit tests, then check", "refused"],
  ["pnpm test.", "refused"], ["vitest.", "refused"], ["yarn jest:ci", "refused"], ["npx jest.", "refused"], ["uv run pytest.", "refused"],
  ["dagger call e-2-e.", "refused"], ["`pnpm test` on CI", "refused"], ["pnpm test, then check", "refused"],
  ["jest settings", "refused"], ["Go test connection", "refused"], ["make test reports page", "refused"], ["Vitest settings", "refused"],
  ["pytest docs page", "refused"],
  ["DEBUG=pw:api,pw:browser pnpm test", "refused"], ["pnpm --filter web,api test", "refused"],
  [CHAINED_ENV_SURFACE, "refused"], ["CI=1 `pnpm test`", "refused"], ['`X="a && b" npm test`', "refused"],
  ["Settings, make test payment", "accepted"], ["Billing, go test mode", "accepted"], ["Profile, Jest avatar", "accepted"],
  ["Integrations, Jest", "accepted"], ["Settings, Vitest", "accepted"], ["the `jest` config page", "accepted"], ["Open the `jest` panel", "accepted"],
  ["GitHub integration settings", "accepted"], ["npm integration settings", "accepted"],
];

test("AC-10 AC-4 the classifier fixture table: each named surface keeps its verdict with no run command, at record time and at the gate", (t) => {
  const lane = (surface) => `bug fix: a test lane result is never a reproduction (${surface}); reproduce the reported behavior on the surface the report names`;
  const wrong = [];
  const recorded = fixture(t);
  const checked = fixture(t);
  classifyWork(checked.worktree, { kind: "bug-fix", source: "ISS-1 is a bug report" });
  reproduce(checked);
  proveAddTest(checked);
  for (const [surface, verdict] of SURFACE_VERDICTS) {
    let recordRefused = false;
    try { reproduce(recorded, { surface }); }
    catch (error) {
      recordRefused = /test lane result is never a reproduction/.test(error.message);
      if (!recordRefused) wrong.push(`record fails ${surface}: ${error.message}`);
    }
    editReceipt(checked, (receipt) => { receipt.reproduction.surface = surface; });
    const problems = gate(checked, { ticketText: `## Bug report\nSteps to reproduce: open ${surface}; it shows none.\n` });
    if (verdict === "refused") {
      if (!recordRefused) wrong.push(`record accepts ${surface}`);
      if (!problems.includes(lane(surface))) wrong.push(`gate accepts ${surface}`);
    } else {
      if (recordRefused) wrong.push(`record refuses ${surface}`);
      if (problems.length) wrong.push(`gate refuses ${surface}: ${problems.join("; ")}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test("AC-10 AC-4 a whitespace-only run command counts as none, so a test-form surface is refused at record time and at the gate", (t) => {
  const lane = "bug fix: a test lane result is never a reproduction (pnpm test); reproduce the reported behavior on the surface the report names";
  const f = fixture(t);
  classifyWork(f.worktree, { kind: "bug-fix", source: "ISS-1 is a bug report" });
  assert.throws(() => reproduce(f, { surface: "pnpm test", parentCommand: "   ", fixCommand: "\t" }), /test lane result is never a reproduction \(pnpm test\)/);
  reproduce(f);
  proveAddTest(f);
  editReceipt(f, (receipt) => {
    receipt.reproduction.surface = "pnpm test";
    receipt.reproduction.parentRun.command = "   ";
    receipt.reproduction.fixRun.command = "\t";
  });
  assert.ok(gate(f, { ticketText: `${TICKET}Seen in pnpm test.\n` }).includes(lane));
});

test("AC-4 a unit, integration, mutation or e2e lane run is never a reproduction", (t) => {
  const f = fixture(t);
  const lanes = ["pnpm vitest run src/add.test.ts", "node --test src/add.test.mjs", "pnpm test:e2e", "uv run pytest tools", "npx playwright test",
    "dagger call api-integration-tests", "pnpm test:integration", "dagger call e-2-e", "npx stryker run", "just smoke-integration", "just smoke-e-2-e"];
  for (const command of lanes) {
    assert.throws(() => reproduce(f, { parentCommand: command, fixCommand: command }), /test lane result is never a reproduction/, command);
  }
  assert.throws(() => reproduce(f, { surface: "src/add.test.mjs" }), /test lane result is never a reproduction/);
  classifyWork(f.worktree, { kind: "bug-fix", source: "ISS-1 is a bug report" });
  reproduce(f);
  proveAddTest(f);
  for (const command of ["dagger call api-integration-tests", "dagger call e-2-e"]) {
    editReceipt(f, (receipt) => { receipt.reproduction.fixRun.command = command; });
    assert.ok(gate(f).some((problem) => problem.startsWith(`bug fix: a test lane result is never a reproduction (${command})`)), command);
  }
});

test("AC-4 recorded package and task runner test commands do not substitute for a reproduction", (t) => {
  const commands = ["dagger call test", "dagger call database-unit-tests", "dagger call test-desktop-node",
    "pnpm --filter api test", "turbo run test", "just mutation"];
  const recorded = fixture(t);
  const checked = fixture(t);
  classifyWork(checked.worktree, { kind: "bug-fix", source: "ISS-1 is a bug report" });
  reproduce(checked);
  proveAddTest(checked);
  const missed = [];
  for (const command of commands) {
    try { reproduce(recorded, { parentCommand: command, fixCommand: command }); missed.push(`record: ${command}`); }
    catch (error) { assert.match(error.message, /test lane result is never a reproduction/); }
    editReceipt(checked, (receipt) => { receipt.reproduction.fixRun.command = command; });
    if (!gate(checked).some((problem) => problem.includes(`test lane result is never a reproduction (${command})`))) missed.push(`gate: ${command}`);
  }
  assert.deepEqual(missed, []);
});

test("AC-5 a formatted run lead-in and its nested command fence require exact runs", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  const reindex = "node scripts/reindex.mjs --all";
  const backfill = "node scripts/backfill.mjs --all";
  const bodyText = ["**After deploy, run:**", "", `- \`${reindex}\``, "", "## Backfill", "Run:", "",
    "1. Backfill archived sessions:", "   ```", `   ${backfill}`, "   ```"].join("\n");
  assert.deepEqual(gate(f, { bodyText, ticketText: "" }), [reindex, backfill].map((command) =>
    `operator command \`${command}\` has no recorded run on this head (proof-receipts.mjs command --run <the exact text>)`));
});

test("AC-6 multiline fixture text belongs to the test that contains it", () => {
  const js = ["test('outer case', () => {", "  const fixture = `", "test('fixture sample', () => {});", "`;", "  assert.ok(fixture);", "});"].join("\n");
  const py = ["def test_outer():", '    fixture = """', "def test_fake():", "    assert False", '"""', "    assert fixture"].join("\n");
  assert.deepEqual([
    changedTestCases("fixture.test.mjs", js, [3]),
    changedTestCases("test_fixture.py", py, [3, 6]),
  ], [
    { cases: ["outer case"], fileLevel: false },
    { cases: ["test_outer"], fileLevel: false },
  ]);
});

test("AC-5 each sibling step under a formatted run lead-in requires its own receipt", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  const commands = ["node scripts/reindex.mjs --all", "node scripts/backfill.mjs --all"];
  const bodyText = ["**After deploy, run:**", "", "1. Reindex:", "   ```", `   ${commands[0]}`, "   ```",
    "2. Backfill:", "   ```", `   ${commands[1]}`, "   ```", "", "## Output", "```", "completed successfully", "```"].join("\n");
  assert.deepEqual(gate(f, { bodyText, ticketText: "" }), commands.map((command) =>
    `operator command \`${command}\` has no recorded run on this head (proof-receipts.mjs command --run <the exact text>)`));
});

test("AC-6 incomplete fixture headers and JSX apostrophes leave real test headers discoverable", () => {
  const fixture = ["const example = `", 'test("', "`;", 'test("real", () => {', "  assert.ok(example);", "});"].join("\n");
  const jsx = ["test('loads', () => {});", "const label = <span>You're ready</span>;", "test('saves', () => {",
    "  assert.ok(label);", "});"].join("\n");
  assert.deepEqual([
    changedTestCases("example.test.mjs", fixture, [5]),
    changedTestCases("example.test.tsx", jsx, [1, 4]),
  ], [
    { cases: ["real"], fileLevel: false },
    { cases: ["loads", "saves"], fileLevel: false },
  ]);
});

test("AC-6 multiline JSX attributes cannot add or hide real test cases", () => {
  const nested = ["test('renders', () => {", '  const view = <Help style={{display: "none"}} title="Example:',
    "test('phantom', () => {})", '  " />;', "  assert.ok(view);", "});"].join("\n");
  const between = ["test('loads', () => {});", 'const label = <span title="Example:',
    'Use the ` character" />;', "test('saves', () => {", "  assert.ok(label);", "});"].join("\n");
  const spread = between.replace("<span title=", "<span { ...props } title=");
  const generic = between.replace("<span title=", "<Help<Row<Array<string>>> title=");
  const comment = between.replace("<span title=", "<span /* presentation */ title=");
  assert.deepEqual([
    changedTestCases("example.test.tsx", nested, [3]),
    changedTestCases("example.test.tsx", between, [1, 5]),
    changedTestCases("example.test.tsx", spread, [1, 5]),
    changedTestCases("example.test.tsx", generic, [1, 5]),
    changedTestCases("example.test.tsx", comment, [1, 5]),
  ], [
    { cases: ["renders"], fileLevel: false },
    { cases: ["loads", "saves"], fileLevel: false },
    { cases: ["loads", "saves"], fileLevel: false },
    { cases: ["loads", "saves"], fileLevel: false },
    { cases: ["loads", "saves"], fileLevel: false },
  ]);
});

test("AC-6 AST case ownership includes multiline parameterized calls and ignores regex bodies", () => {
  const source = [
    'import * as runner from "vitest";',
    'describe("suite", () => {',
    "  runner.test.concurrent.each(",
    '    [["sample", /[(]/]]',
    "  )(",
    '    "pairs %s",',
    '    () => { assert.ok(matcher.test("ignored")); },',
    "  );",
    "  runner.it.skip /* reason */ ('later', () => {});",
    "  test(`label ${suffix}`, () => {});",
    "});",
  ].join("\n");
  assert.deepEqual(changedTestCases("suite.test.ts", source, [4, 7, 9, 10]),
    { cases: ["pairs %s", "later", "label ${suffix}"], fileLevel: false });
  const nested = [
    'await test("awaited", () => {});',
    'void test("voided", () => {});',
    'describe("suite", () => it("arrow", () => {}));',
    'rows.forEach(() => it("loop", () => {}));',
    'it.each`col`("tagged %s", () => {});',
    'const hasMatch = matcher.test("not a case");',
    'function replay() { return runner.test("returned", () => {}); }',
    'const register = () => runner.test("returned arrow", () => {});',
  ].join("\n");
  assert.deepEqual(changedTestCases("suite.test.ts", nested, [1, 2, 3, 4, 5, 6, 7, 8]),
    { cases: ["awaited", "voided", "arrow", "loop", "tagged %s", "returned", "returned arrow"], fileLevel: true });
  const commonJs = [
    'const runner = require("node:test");',
    'test("control", () => {});',
    'runner.test("commonjs test", () => {});',
    'runner.it("commonjs it", () => {});',
  ].join("\n");
  const subtest = [
    'import test from "node:test";',
    'test("parent", async (t) => {',
    '  await t.test("child", () => {',
    '    assert.ok(true);',
    "  });",
    "});",
  ].join("\n");
  const shadowed = [
    'import * as runner from "vitest";',
    'runner.test("real", () => {',
    "  const runner = /ok/;",
    '  expect(runner.test("ok")).toBe(true);',
    "});",
  ].join("\n");
  const separator = ["const fixture = 'a\u2028b';", "test('git line', () => {});"].join("\n");
  const siblings = "test('first', () => {}); it('second', () => {});";
  const computed = ["test('classifies ' + result + ' before reporting', () => {});",
    "it(`handles ${value ? `case ${value}` : 'empty'} outcome`, () => {});"].join("\n");
  const closingLine = "test('first', () => {\n  assert.ok(value); }); it('second', () => {});";
  const bound = [
    "class Suite extends Runner {",
    "  register() {",
    "    this.test('instance case', () => {});",
    "    super.it('inherited case', () => {});",
    "  }",
    "}",
  ].join("\n");
  assert.deepEqual([
    changedTestCases("suite.test.cjs", commonJs, [2, 3, 4]),
    changedTestCases("suite.test.mjs", subtest, [4]),
    changedTestCases("suite.test.ts", shadowed, [4]),
    changedTestCases("suite.test.mjs", separator, [2]),
    changedTestCases("suite.test.mjs", siblings, [1]),
    changedTestCases("suite.test.mjs", computed, [1, 2]),
    changedTestCases("suite.test.mjs", closingLine, [2]),
    changedTestCases("suite.test.mjs", bound, [3, 4]),
  ], [
    { cases: ["control", "commonjs test", "commonjs it"], fileLevel: false },
    { cases: ["child"], fileLevel: false },
    { cases: ["real"], fileLevel: false },
    { cases: ["git line"], fileLevel: false },
    { cases: ["first", "second"], fileLevel: false },
    { cases: ["classifies ", "handles ${value ? `case ${value}` : 'empty'} outcome"], fileLevel: false },
    { cases: ["first", "second"], fileLevel: false },
    { cases: ["instance case", "inherited case"], fileLevel: false },
  ]);
});

test("AC-6 a syntactically invalid test is reported as unreadable by the proof gate", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  writeFileSync(path.join(f.worktree, "src", "add.test.mjs"), "test('broken', () => {\n");
  assert.deepEqual(gate(f, { ticketText: "" }),
    ["test src/add.test.mjs is unreadable: JavaScript or TypeScript syntax could not be parsed"]);
  const malformedJsx = '<span /* presentation */ title /* label */ = /* value */ "Example:\nUse the ` character" />;';
  assert.equal(changedTestCases("example.test.tsx", malformedJsx, [1]), null);
});

test("AC-10 AC-3 AC-7 a cannot-reproduce reason passes only with an acceptance citing a rulings line that names the ticket", (t) => {
  const f = fixture(t);
  classifyWork(f.worktree, { kind: "bug-fix", source: "ISS-1 is a bug report" });
  proveAddTest(f);
  assert.throws(() => recordCannotReproduce(f.worktree, { missing: "time", reason: "no time" }), /missing must be data, service or platform/);
  recordCannotReproduce(f.worktree, { missing: "platform", reason: "the report is from Windows Desktop; no Windows host here" });
  assert.deepEqual(gate(f), ["bug fix: the cannot-reproduce reason (platform) has no acceptance from the operator or the fleet orchestrator (proof-receipts.mjs accept)"]);
  const rulings = f.evidence("rulings.md", "# rulings\n- Decision: ISS-1 accepted\n- Ruling (operator, chat 2026-11-25): ISS-2 is out of scope.\n"
    + "- Ruling (operator, chat 2026-11-25): ISS-1 cannot be reproduced here; accept the Windows reason.\n- Ruling (writer): ISS-1 accepted.\n");
  const accept = (ruling, by = "operator") => acceptCannotReproduce(f.worktree, { by, source: "the operator in the session, 2026-11-25", ruling });
  assert.throws(() => accept(`${rulings}:4`, "writer"), /not from the operator or the fleet orchestrator/);
  assert.throws(() => accept(undefined), /--ruling must be <absolute rulings file>:<line>/, "a self-written acceptance with no rulings citation is refused");
  assert.throws(() => accept(`${rulings}:2`), /is not a `- Ruling \(<who>\): <decision>` line/);
  assert.throws(() => accept(`${rulings}:5`), /is not a `- Ruling \(<who>\): <decision>` line/, "a ruling by an agent is no ruling");
  assert.throws(() => accept(`${rulings}:3`), /does not name ISS-1/);
  assert.throws(() => accept(`${rulings}:9`), /does not exist/);
  const decisions = f.evidence("orchestrator-decisions.md", "# Orchestrator decisions\n- Ruling 2026-11-25 (orchestrator message): \"ISS-1 cannot be reproduced on this host.\" ISS-1\n"
    + "- Ruling 2026-11-25 (operator message): \"ISS-1 accepted.\" ISS-1\n");
  assert.throws(() => accept(`${rulings}:4`, "fleet-orchestrator"), /the fleet-orchestrator acceptance must cite the program's orchestrator-decisions\.md, not rulings\.md/, "the source must match the file");
  assert.throws(() => accept(`${decisions}:2`), /the operator acceptance must cite the program's rulings\.md, not orchestrator-decisions\.md/);
  assert.throws(() => accept(`${decisions}:3`, "fleet-orchestrator"), /is not a `- Ruling \(<who>\): <decision>` line/, "an orchestrator decision names the orchestrator as its source");
  accept(`${decisions}:2`, "fleet-orchestrator");
  assert.deepEqual(gate(f), [], "an orchestrator decision line, dated before its source, accepts");
  accept(`${rulings}:4`);
  assert.deepEqual(gate(f), []);
  editReceipt(f, (receipt) => { delete receipt.cannotReproduce.accepted.ruling; });
  assert.deepEqual(gate(f), ["bug fix: the cannot-reproduce reason (platform): its acceptance cites no rulings line (--ruling <rulings file>:<line>)"]);
});

const ISS_14626 = "## Problem\nFixed missing creation attributions reported from a user's Codex session.\n";
const CLASSIFY = "the ticket or session summary reads as a bug report; record the work's kind (proof-receipts.mjs classify --kind bug-fix|feature --source <ticket type or plan line>)";

test("AC-1 a feature kind recorded over a bug-report signal needs an acceptance citing a ruling", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  assert.deepEqual(gate(f, { ticketText: ISS_14626 }), [CLASSIFY], "the motivating ticket's wording reads as a bug report");
  classifyWork(f.worktree, { kind: "feature", source: "typed FEATURE" });
  const unaccepted = "the work is recorded as a feature over the ticket's bug-report signal: it has no acceptance from the operator or the fleet orchestrator (proof-receipts.mjs accept --for feature)";
  assert.deepEqual(gate(f, { ticketText: ISS_14626 }), [unaccepted]);
  f.evidence("rulings.md", "# rulings\n");
  const decisions = f.evidence("orchestrator-decisions.md", "- Ruling 2026-11-25 (orchestrator message): \"ISS-1 is a feature; its bug words quote another ticket.\" ISS-1\n");
  acceptFeature(f.worktree, { by: "fleet-orchestrator", source: "orchestrator message 2026-11-25", ruling: `${decisions}:1` });
  assert.deepEqual(gate(f, { ticketText: ISS_14626 }), []);
  classifyWork(f.worktree, { kind: "feature", source: "reclassified" });
  assert.deepEqual(gate(f, { ticketText: ISS_14626 }), [unaccepted], "a new classification drops the acceptance");
});

test("AC-5 a ticket command quoted rather than given as an instruction passes only with an acceptance citing a ruling", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  const quoted = "node scripts/attribution-backfill.mjs --all";
  const ticketText = `## Problem\nThe earlier release shipped one recovery step: run \`${quoted}\` on each host.\n`;
  const noRun = (command) => `operator command \`${command}\` has no recorded run on this head (proof-receipts.mjs command --run <the exact text>)`;
  assert.deepEqual(gate(f, { ticketText }), [noRun(quoted)]);
  assert.throws(() => recordQuotedCommand(f.worktree, { command: quoted, by: "operator", source: "chat" }), /--ruling must be/);
  const decisions = f.evidence("orchestrator-decisions.md", "- Ruling 2026-11-25 (orchestrator message): \"The backfill command in ISS-1's Problem section is quoted, not an instruction.\" ISS-1\n");
  const record = () => recordQuotedCommand(f.worktree, { command: quoted, by: "fleet-orchestrator", source: "orchestrator message 2026-11-25", ruling: `${decisions}:1` });
  assert.throws(record, /is not in a program directory beside its rulings\.md/);
  f.evidence("rulings.md", "# rulings\n");
  record();
  assert.deepEqual(gate(f, { ticketText }), []);
  const bodyText = `## Post-deploy\nAfter deploy, run \`${quoted}\` once.\n`;
  assert.deepEqual(gate(f, { ticketText, bodyText }), [noRun(quoted)], "a ticket's quoted record does not cover the same command in the PR body");
  assert.equal(readProofReceipt(f.worktree).quoted[0].in, "ticket");
  const other = "node scripts/other.mjs --all";
  assert.deepEqual(gate(f, { ticketText: `${ticketText}Then run \`${other}\`.\n` }), [noRun(other)], "the record covers only its own command");
});

test("AC-10 a non-bug feature session is unaffected by criterion 1", (t) => {
  const feature = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(feature);
  assert.deepEqual(gate(feature, { ticketText: "## Summary\nAdd an archived filter to Sessions.\n" }), [], "an unclassified session with no bug signal");
  classifyWork(feature.worktree, { kind: "feature", source: "plan: new filter" });
  assert.deepEqual(gate(feature), ["the work is recorded as a feature over the ticket's bug-report signal: it has no acceptance from the operator or the fleet orchestrator (proof-receipts.mjs accept --for feature)"],
    "a recorded feature with bug words in its ticket needs an accepted record (team-lead ruling, 2026-11-25)");
});

test("AC-1 an unclassified session whose ticket reads as a bug report must record its kind", (t) => {
  const f = fixture(t);
  proveAddTest(f);
  assert.deepEqual(gate(f), ["the ticket or session summary reads as a bug report; record the work's kind (proof-receipts.mjs classify --kind bug-fix|feature --source <ticket type or plan line>)"]);
});

test("AC-10 AC-5 an operator command with no recorded run is refused, a differing run is refused and a matching run passes", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  const bodyText = "## Post-deploy\n```bash\nnode -e \"console.log('backfilled')\"\n```\n";
  assert.deepEqual(gate(f, { bodyText, ticketText: "" }), ["operator command `node -e \"console.log('backfilled')\"` has no recorded run on this head (proof-receipts.mjs command --run <the exact text>)"]);
  recordCommandRun(f.worktree, { command: "node -e \"console.log('backfilled' )\"" });
  assert.deepEqual(gate(f, { bodyText, ticketText: "" }), ["operator command `node -e \"console.log('backfilled')\"` has no recorded run on this head (proof-receipts.mjs command --run <the exact text>)"], "a run whose text differs never matches");
  const run = recordCommandRun(f.worktree, { command: "node -e \"console.log('backfilled')\"" });
  assert.equal(run.exitCode, 0);
  assert.match(run.output, /backfilled/);
  assert.deepEqual(gate(f, { bodyText, ticketText: "" }), []);
});

const TICKET_COMMAND = "node -e \"console.log('reindexed')\"";
const COMMAND_TICKET = `## Acceptance criteria\n- [ ] Sessions can be filtered by owner.\n\n## Rollout\nAfter deploy, reindex the sessions:\n\`\`\`bash\n${TICKET_COMMAND}\n\`\`\`\n`;
const NO_TICKET_RUN = `operator command \`${TICKET_COMMAND}\` has no recorded run on this head (proof-receipts.mjs command --run <the exact text>)`;

test("AC-5 a command the ticket tells a person to run with no recorded run is refused", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  assert.deepEqual(gate(f, { ticketText: COMMAND_TICKET }), [NO_TICKET_RUN]);
});

test("AC-5 a recorded run whose text differs from the ticket's command is refused", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  recordCommandRun(f.worktree, { command: "node -e \"console.log('reindexed' )\"" });
  assert.deepEqual(gate(f, { ticketText: COMMAND_TICKET }), [NO_TICKET_RUN]);
});

test("AC-5 a recorded run of the ticket's exact command passes", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  recordCommandRun(f.worktree, { command: TICKET_COMMAND });
  assert.deepEqual(gate(f, { ticketText: COMMAND_TICKET }), []);
});

test("AC-5 a recorded operator command that fails, or ran on another head, is refused", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  const bodyText = "Then run `node -e 'process.exit(3)'` once.\n";
  recordCommandRun(f.worktree, { command: "node -e 'process.exit(3)'" });
  assert.deepEqual(gate(f, { bodyText, ticketText: "" }), ["operator command `node -e 'process.exit(3)'` failed when run on this head (exit 3)"]);
  const other = "Then run `node -e 0` once.\n";
  recordCommandRun(f.worktree, { command: "node -e 0" });
  writeFileSync(path.join(f.worktree, "notes.txt"), "later edit\n");
  assert.ok(gate(f, { bodyText: other, ticketText: "" }).includes("operator command `node -e 0` has no recorded run on this head (proof-receipts.mjs command --run <the exact text>)"));
});

test("AC-10 AC-6 a new test without a mutation proof is refused, a proof for different code is refused and a recorded proof passes", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  assert.deepEqual(gate(f, { ticketText: "" }), ["test src/add.test.mjs case \"adds two numbers\" has no mutation proof (proof-receipts.mjs mutation)"]);
  const proof = proveAddTest(f);
  assert.equal(proof.mutation, "add subtracts");
  assert.notEqual(proof.mutatedExit, 0);
  assert.equal(proof.restoredPass, true);
  assert.equal(readFileSync(path.join(f.worktree, "src", "add.mjs"), "utf8"), "export const add = (a, b) => a + b;\n", "the mutation is restored");
  assert.deepEqual(gate(f, { ticketText: "" }), []);
  writeFileSync(path.join(f.worktree, "src", "add.mjs"), "// sums\nexport const add = (a, b) => a + b;\n");
  assert.deepEqual(gate(f, { ticketText: "" }), [EXPIRED("adds two numbers")]);
  refreshProofs(f.worktree);
  assert.deepEqual(gate(f, { ticketText: "" }), [], "refresh reruns the recorded mutation on the current code");
});

/** A branch that changes a test and a runbook, on a base that moved on: `baseEdit` writes the base's own later change. */
function diverged(t, baseEdit) {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  const write = (file, text) => writeFileSync(path.join(f.worktree, "src", file), text);
  const inherited = ADD_TEST.replace("adds two numbers", "existing test");
  const branch = { test: `${inherited}\ntest('branch test', () => {\n  assert.equal(add(2, 3), 5);\n});\n`, runbook: "Run `pnpm seed:branch` first.\n" };
  write("add.test.mjs", inherited);
  write("runbook.md", "Steps.\n");
  const common = f.commit();
  write("add.test.mjs", branch.test);
  write("runbook.md", branch.runbook);
  const head = f.commit();
  f.git("switch", "-qc", "advanced-base", common);
  baseEdit({ write, inherited, branch });
  const base = f.commit();
  f.git("switch", "-q", "vibe/fix");
  const branchOnly = ["operator command `pnpm seed:branch` has no recorded run on this head (proof-receipts.mjs command --run <the exact text>)",
    'test src/add.test.mjs case "branch test" has no mutation proof (proof-receipts.mjs mutation)'];
  return { f, write, common, head, base, branchOnly };
}

test("ISS-14881 AC-10 the proof gate reads only the branch's test and runbook changes when the base advanced", (t) => {
  const { f, head, base, branchOnly } = diverged(t, ({ write, inherited }) => {
    write("add.test.mjs", inherited.replace("add(1, 2), 3", "add(1, 4), 5"));
    write("runbook.md", "Run `pnpm seed:main` first.\n");
  });
  assert.deepEqual(gate(f, { base, head, ticketText: "" }), branchOnly, "the explicit head's ancestry");
  assert.deepEqual(gate(f, { base, ticketText: "" }), branchOnly, "the checkout head's ancestry");
});

test("ISS-14881 AC-10 a base that already holds the branch's bytes hides neither its test nor its runbook", (t) => {
  const { f, head, base, branchOnly } = diverged(t, ({ write, branch }) => {
    write("add.test.mjs", branch.test);
    write("runbook.md", branch.runbook);
    write("other.mjs", "export const other = 1;\n");
  });
  assert.deepEqual(gate(f, { base, head, ticketText: "" }), branchOnly, "the explicit head's ancestry");
  assert.deepEqual(gate(f, { base, ticketText: "" }), branchOnly, "the checkout head's ancestry");
});

test("ISS-14881 AC-10 a checkout behind its base still has its uncommitted test checked", (t) => {
  const { f, write, common, branchOnly } = diverged(t, ({ write: edit }) => edit("other.mjs", "export const other = 1;\n"));
  const ahead = f.git("rev-parse", "vibe/fix");
  f.git("switch", "-q", "--detach", common);
  write("add.test.mjs", f.git("show", `${ahead}:src/add.test.mjs`) + "\n");
  write("runbook.md", f.git("show", `${ahead}:src/runbook.md`) + "\n");
  assert.deepEqual(gate(f, { base: ahead, ticketText: "" }), branchOnly);
});

test("ISS-14881 AC-10 a verifier substitute is read from the branch's own lines when the base advanced", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  const common = f.commit();
  const card = path.join(f.worktree, "src", "card.test.mjs");
  writeFileSync(card, CARD_TEST);
  const head = f.commit();
  f.git("switch", "-qc", "advanced-base", common);
  writeFileSync(card, CARD_TEST);
  writeFileSync(path.join(f.worktree, "src", "other.mjs"), "export const other = 1;\n");
  const base = f.commit();
  f.git("switch", "-q", "vibe/fix");
  const layout = { candidate: "layout:src/card.test.mjs:5", path: "src/card.test.mjs", case: "renders one summary card", class: "layout", commit: head,
    restoredPass: true, mutation: "render two cards", command: "pnpm exec vitest run src/card.test.mjs", observedFailure: "expected length 1, got 2",
    baseline: "one card in the summary grid", layoutAssertion: "expect(cards).toHaveLength(1)" };
  for (const at of [undefined, head]) {
    assert.deepEqual(gate(f, { base, head: at, ticketText: "" }), ['test src/card.test.mjs case "renders one summary card" has no mutation proof (proof-receipts.mjs mutation)']);
    assert.deepEqual(gate(f, { base, head: at, ticketText: "", runs: { testIntegrityProofs: [layout] } }), []);
  }
  const pushed = (runs) => {
    writeFileSync(path.join(f.git("rev-parse", "--absolute-git-dir").trim(), "vibe-pr-evidence.json"), JSON.stringify(runs));
    return pullRequestChangeFacts(f.worktree, common, head).proofWarnings;
  };
  assert.match(pushed({}).join(), /"renders one summary card" has no mutation proof/, "ISS-16226 AC-4 the push report names the unproven test");
  assert.deepEqual(pushed({ testIntegrityProofs: [layout] }), [], "and accepts the verifier's proof");
});

test("AC-6 a mutation the test survives is not a proof", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  assert.throws(() => recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "adds two numbers", target: "src/add.mjs",
    mutation: "reorder operands", find: "a + b", replace: "b + a", command: "node --test src/add.test.mjs", ...AUTHORING }), /the test did not fail under the mutation/);
  assert.equal(readFileSync(path.join(f.worktree, "src", "add.mjs"), "utf8"), "export const add = (a, b) => a + b;\n");
  assert.throws(() => recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "adds two numbers", target: "src/add.test.mjs",
    mutation: "break the test", find: "3)", replace: "4)", command: "node --test src/add.test.mjs", ...AUTHORING }), /mutate the code under test, not the test/);
});

test("AC-6 a mutant is credited only to the case that failed, never to a passing sibling", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  writeFileSync(path.join(f.worktree, "src", "add.test.mjs"), `${ADD_TEST}\ntest('label is a string', () => {\n  assert.equal(typeof 'sum', 'string');\n});\n`);
  const sibling = { path: "src/add.test.mjs", case: "label is a string", target: "src/add.mjs", mutation: "add subtracts", find: "a + b", replace: "a - b", ...AUTHORING };
  assert.throws(() => recordMutationProof(f.worktree, { ...sibling, command: "node --test src/add.test.mjs" }), /the failing run does not name the case "label is a string"/);
  assert.deepEqual(readProofReceipt(f.worktree).mutationLog.map((run) => run.outcome), ["unattributed"]);
  assert.equal(recordMutationProof(f.worktree, { ...sibling, case: "adds two numbers", command: "node --test src/add.test.mjs" }).mutatedExit, 1);
});

// node:test has no each, so this one names its rows the way Vitest and Jest fill a placeholder title.
const EACH_TEST = "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { add } from './add.mjs';\n\n"
  + "test.each = (rows) => (title, fn) => { for (const row of rows) test(row.reduce((text, value) => text.replace('%s', String(value)), title), () => fn(...row)); };\n\n"
  + "test.each([[1, 2, 3], [2, 2, 4]])('adds %s and %s', (a, b, sum) => {\n  assert.equal(add(a, b), sum);\n});\n";
const ROWS_TEST = "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { add } from './add.mjs';\n\n"
  + "for (const [a, b, sum] of [[1, 2, 3], [2, 2, 4]]) {\n  test('adds each row', () => {\n    assert.equal(add(a, b), sum);\n  });\n}\n";
const EACH_MUTANT = { path: "src/add.test.mjs", case: "adds %s and %s", target: "src/add.mjs", mutation: "add subtracts", find: "a + b", replace: "a - b",
  command: "node --test src/add.test.mjs", ...AUTHORING };

test("a placeholder each case killed by a mutant is recorded as a proof of the whole parameterized case", (t) => {
  const f = fixture(t);
  writeFileSync(path.join(f.worktree, "src", "add.test.mjs"), EACH_TEST);
  const proof = recordMutationProof(f.worktree, EACH_MUTANT);
  assert.equal(proof.case, "adds %s and %s");
  assert.equal(proof.parameterized, true);
  assert.deepEqual(readProofReceipt(f.worktree).mutationLog.map(({ outcome, parameterized }) => ({ outcome, parameterized })), [{ outcome: "killed", parameterized: true }]);
});

test("a placeholder each case's detached proof is imported and credited", (t) => {
  const f = detachedFixture(t, { testSource: EACH_TEST, testCase: "adds %s and %s" });
  const ran = f.run();
  assert.equal(ran.ok, true, ran.error);
  assert.deepEqual(f.load().mutationLog.map(({ outcome }) => outcome), ["killed"]);
  assert.deepEqual(f.importBatch(), { ok: true, result: { imported: 1 } });
  assert.equal(readProofReceipt(f.worktree).mutations[0].parameterized, true);
  assert.deepEqual(gate(f, { ticketText: "" }), []);
});

test("rows that share one literal title are attributed to that case, and its proof covers the case as a whole", (t) => {
  const f = fixture(t);
  writeFileSync(path.join(f.worktree, "src", "add.test.mjs"), ROWS_TEST);
  const proof = recordMutationProof(f.worktree, { ...EACH_MUTANT, case: "adds each row" });
  assert.equal(proof.case, "adds each row");
  assert.equal(proof.parameterized, true);
});

test("a plain case's proof carries no parameterized mark", (t) => {
  const f = fixture(t);
  const proof = proveAddTest(f);
  assert.equal(Object.hasOwn(proof, "parameterized"), false);
  assert.equal(Object.hasOwn(readProofReceipt(f.worktree).mutationLog[0], "parameterized"), false);
});

test("a detached checkpoint written before proofs carried the parameterized mark still resumes", (t) => {
  const f = detachedFixture(t, { testSource: EACH_TEST, testCase: "adds %s and %s" });
  const first = f.run();
  assert.equal(first.ok, true, first.error);
  // An older release wrote the same entries without the mark, under its own checksum.
  const batch = f.load();
  Reflect.deleteProperty(batch, "sha256");
  for (const entry of [...batch.mutationLog, ...batch.proofs]) if (entry) Reflect.deleteProperty(entry, "parameterized");
  writeFileSync(f.out, JSON.stringify({ ...batch, sha256: createHash("sha256").update(JSON.stringify(batch)).digest("hex") }));
  const resumed = f.run(f.manifest([f.spec, { ...f.spec, mutation: "multiply instead", replace: "a * b" }]));
  assert.equal(resumed.ok, true, resumed.error);
  assert.deepEqual(f.load().mutationLog.map(({ outcome }) => outcome), ["killed", "killed"]);
});

test("ISS-15864 a changed test harness can supply its spec's mutation proof", (t) => {
  const f = fixture(t);
  const target = "src/__tests__/support/harness.mjs";
  mkdirSync(path.join(f.worktree, path.dirname(target)), { recursive: true });
  const harness = "export const add = (a, b) => a + b;\n";
  writeFileSync(path.join(f.worktree, target), harness);
  writeFileSync(path.join(f.worktree, "src/add.test.mjs"), ADD_TEST.replace("./add.mjs", "./__tests__/support/harness.mjs"));
  const mutant = { path: "src/add.test.mjs", case: "adds two numbers", target,
    mutation: "harness subtracts", find: "a + b", replace: "a - b", command: "node --test src/add.test.mjs", ...AUTHORING };
  for (const committed of [false, true]) {
    if (committed) f.commit();
    assert.equal(recordMutationProof(f.worktree, mutant).restoredPass, true);
    assert.equal(readFileSync(path.join(f.worktree, target), "utf8"), harness);
    assert.deepEqual(gate(f, { ticketText: "" }), []);
  }
});

test("ISS-15864 unchanged test support and changed snapshots remain ineligible targets", (t) => {
  const f = fixture(t);
  const support = "src/__tests__/support/harness.mjs";
  const snapshot = "src/__tests__/support/harness.snap";
  mkdirSync(path.join(f.worktree, path.dirname(support)), { recursive: true });
  writeFileSync(path.join(f.worktree, support), "export const add = (a, b) => a + b;\n");
  const baseCommit = f.commit();
  const sessionFile = path.join(f.gitDir, "vibe-session.json");
  writeFileSync(sessionFile, JSON.stringify({ ...JSON.parse(readFileSync(sessionFile, "utf8")), baseCommit }));
  writeFileSync(path.join(f.worktree, snapshot), "a + b\n");
  for (const target of [support, snapshot]) {
    assert.throws(() => recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "adds two numbers", target,
      mutation: "break support", find: "a + b", replace: "a - b", command: "node --test src/add.test.mjs", ...AUTHORING }),
    /mutate the code under test/);
  }
});

const CARD_TEST = "import { expect, test } from 'vitest';\nimport { screen } from '@testing-library/react';\ntest('renders one summary card', () => {\n  const cards = screen.queryAllByRole('article');\n  expect(cards).toHaveLength(1);\n});\n";

test("AC-6 a verifier layout proof stands in only for its recomputed candidate on the tested tree", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  writeFileSync(path.join(f.worktree, "src", "card.test.mjs"), CARD_TEST);
  proveAddTest(f);
  const head = f.commit();
  const layout = { candidate: "layout:src/card.test.mjs:5", path: "src/card.test.mjs", case: "renders one summary card", class: "layout", commit: head,
    restoredPass: true, mutation: "render two cards", command: "pnpm exec vitest run src/card.test.mjs", observedFailure: "expected length 1, got 2",
    baseline: "one card in the summary grid", layoutAssertion: "expect(cards).toHaveLength(1)" };
  const noCardProof = "test src/card.test.mjs case \"renders one summary card\" has no mutation proof (proof-receipts.mjs mutation)";
  assert.deepEqual(gate(f, { ticketText: "", runs: { testIntegrityProofs: [layout] } }), []);
  assert.deepEqual(gate(f, { ticketText: "", runs: { testIntegrityProofs: [{ ...layout, commit: f.parent }] } }), [noCardProof], "a proof for another tree does not stand in");
  assert.deepEqual(gate(f, { ticketText: "", runs: { testIntegrityProofs: [{ ...layout, baseline: "" }] } }), [noCardProof], "a proof the verifier's own check refuses does not stand in");
  writeFileSync(path.join(f.worktree, "src", "add.test.mjs"), ADD_TEST.replace("3);", "3, 'sum');"));
  const changed = f.commit();
  const onChanged = { ...layout, commit: changed };
  const ordinary = { ...onChanged, candidate: "absence:src/add.test.mjs:6", path: "src/add.test.mjs", case: "adds two numbers", class: "absence" };
  assert.deepEqual(gate(f, { ticketText: "", runs: { testIntegrityProofs: [onChanged, ordinary] } }),
    ["test src/add.test.mjs case \"adds two numbers\" changed since its mutation proof; record a new one (proof-receipts.mjs mutation)"], "an ordinary case is no integrity candidate, even on the tested tree");
});

test("AC-6 a verifier value proof never stands in for a mutation proof, and an unchanged import does not hide that the assertion is a plain value", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  const rows = "import { expect, test } from 'vitest';\nimport { cards } from './cards.mjs';\ntest('counts one summary card', () => {\n  expect(cards).toHaveLength(1);\n});\n";
  writeFileSync(path.join(f.worktree, "src", "cards.mjs"), "export const cards = ['summary card'];\n");
  const base = f.commit();
  writeFileSync(path.join(f.worktree, "src", "cards.test.mjs"), rows);
  const head = f.commit();
  const proof = { path: "src/cards.test.mjs", case: "counts one summary card", commit: head, restoredPass: true, mutation: "two cards",
    command: "pnpm exec vitest run src/cards.test.mjs", observedFailure: "expected length 1, got 2" };
  const value = { ...proof, candidate: "value:src/cards.test.mjs:4", class: "value" };
  const layout = { ...proof, candidate: "layout:src/cards.test.mjs:4", class: "layout", baseline: "one card", layoutAssertion: "expect(cards).toHaveLength(1)" };
  const read = (file) => readFileSync(path.join(f.worktree, file), "utf8");
  const files = [{ path: proof.path, status: "M", added: rows.split("\n").map((text, index) => ({ line: index + 1, text })) }];
  assert.deepEqual(testIntegrityProblems({ testIntegrityProofs: [value] }, files, read, head, f.gitDir), [], "ROOT the verifier's own check accepts the value proof");
  const refused = ["test src/cards.test.mjs case \"counts one summary card\" has no mutation proof (proof-receipts.mjs mutation)"];
  for (const testIntegrityProofs of [[value], [layout]]) for (const at of [undefined, head]) {
    assert.deepEqual(gate(f, { base, head: at, ticketText: "", runs: { testIntegrityProofs } }), refused, testIntegrityProofs[0].class);
  }
});

test("AC-10 AC-7 a missing flag-keys record is refused and an explicit none passes", (t) => {
  const missing = fixture(t, { flagKeys: null, summary: "Add a Sessions filter" });
  proveAddTest(missing);
  assert.deepEqual(gate(missing, { ticketText: "" }), ["flag keys: no keys to see the work are recorded (flag-keys.mjs record)"]);
  const none = fixture(t, { flagKeys: { surfaces: [] }, summary: "Add a Sessions filter" });
  proveAddTest(none);
  assert.deepEqual(gate(none, { ticketText: "" }), []);
});

test("AC-7 a review cannot start for a vibe session with no flag-keys record; an explicit none lets it start", (t) => {
  const f = fixture(t, { flagKeys: null, liveTicket: null });
  const brief = reviewBrief(f.root);
  assert.throws(() => boundReviewContext(brief, f.worktree), /record the session's flag keys before review starts \(flag-keys\.mjs record; an empty surfaces list records none\)/);
  const sessionFile = path.join(f.gitDir, "vibe-session.json");
  writeFileSync(sessionFile, JSON.stringify({ ...JSON.parse(readFileSync(sessionFile, "utf8")), flagKeys: { surfaces: [] } }));
  assert.equal(boundReviewContext(brief, f.worktree).ticket, "TASK-42");
});

test("AC-1 recording a reproduction or a cannot-reproduce reason marks the work a bug fix when no kind was recorded", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  recordCannotReproduce(f.worktree, { missing: "service", reason: "the reporter's billing provider has no local stub" });
  assert.equal(readProofReceipt(f.worktree).kind.value, "bug-fix");
  assert.deepEqual(gate(f, { ticketText: "" }), ["bug fix: the cannot-reproduce reason (service) has no acceptance from the operator or the fleet orchestrator (proof-receipts.mjs accept)"]);
});

test("AC-5 commands in a changed runbook and the PR body need recorded runs", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  mkdirSync(path.join(f.worktree, "docs"));
  writeFileSync(path.join(f.worktree, "docs", "recovery-runbook.md"), "## Recover\n```sh\nnode -e 'console.log(1)'\n```\n");
  writeFileSync(path.join(f.worktree, "docs", "guide.md"), "```sh\nnode -e 'console.log(2)'\n```\n");
  proveAddTest(f);
  assert.deepEqual(gate(f, { ticketText: "" }), ["operator command `node -e 'console.log(1)'` has no recorded run on this head (proof-receipts.mjs command --run <the exact text>)"]);
  recordCommandRun(f.worktree, { command: "node -e 'console.log(1)'" });
  assert.deepEqual(gate(f, { ticketText: "" }), []);
  const bodyText = "After deploy, run `node scripts/backfill.mjs --all` once.\n";
  assert.deepEqual(gate(f, { ticketText: "", bodyText }),
    ["operator command `node scripts/backfill.mjs --all` has no recorded run on this head (proof-receipts.mjs command --run <the exact text>)"]);
});

test("AC-1 AC-5 the gate refuses when the live ticket's body is not supplied, and reads each member ticket like the session's own", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  assert.deepEqual(gate(f, { ticketText: undefined }), ["the live ticket ISS-1's body was not supplied (--ticket <file>); its commands and bug-report signal cannot be checked"]);
  const ticket = f.evidence("ticket.md", "## Summary\nAdd an owner filter.\n");
  const check = (...members) => gate(f, { bodyText: "Adds the filter.", ticketText: proofTicketText(ticket, members) });
  assert.deepEqual(check(), []);
  assert.deepEqual(check(f.evidence("member.md", "## Rollout\n```bash\nnode -e 0\n```\n")),
    ["operator command `node -e 0` has no recorded run on this head (proof-receipts.mjs command --run <the exact text>)"]);
  assert.deepEqual(check(f.evidence("member-bug.md", ISS_14626)), [CLASSIFY]);
});

test("AC-10 the CLI check exits 1 with the problems and 0 once they are met", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), "proof-receipts.mjs");
  const ticket = f.evidence("ticket.md", "## Summary\nAdd a filter.\n");
  const check = () => spawnSync(process.execPath, [cli, "check", "--worktree", f.worktree, "--base", f.parent, "--ticket", ticket], { encoding: "utf8" });
  const refused = check();
  assert.equal(refused.status, 1);
  assert.deepEqual(JSON.parse(refused.stdout).result.problems, ["test src/add.test.mjs case \"adds two numbers\" has no mutation proof (proof-receipts.mjs mutation)"]);
  const recorded = spawnSync(process.execPath, [cli, "mutation", "--worktree", f.worktree, "--path", "src/add.test.mjs", "--case", "adds two numbers",
    "--target", "src/add.mjs", "--mutation", "add subtracts", "--find", "a + b", "--replace", "a - b", "--command", "node --test src/add.test.mjs",
    "--request", "r1-build", "--grant", "tests-required"], { encoding: "utf8" });
  assert.equal(recorded.status, 0, recorded.stdout);
  assert.equal(check().status, 1, "the table's mutant inventory is not written yet");
  assert.equal(spawnSync(process.execPath, [cli, "inventory", "--worktree", f.worktree], { encoding: "utf8" }).status, 0);
  assert.equal(check().status, 0);
});

test("AC-8 the writer and the verify worker say to reproduce first, prove each new test can fail and run operator commands as written", () => {
  const agents = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "agents");
  const writer = readFileSync(path.join(agents, "vibe-change-worker.md"), "utf8").replace(/\s+/g, " ");
  const verifier = readFileSync(path.join(agents, "vibe-verify-worker.md"), "utf8").replace(/\s+/g, " ");
  for (const phrase of ["Record proof as you build, not only at handoff", "build a bug's reproduction first, red before the fix, whenever the means exist",
    "prove each new test can fail as you write it", "run every operator-facing command as written", "proof-receipts.mjs", "`classify`"]) {
    assert.ok(writer.includes(phrase), phrase);
  }
  for (const phrase of ["confirm the reproduction was built first (red before the fix) whenever the means existed",
    "each new test was proved able to fail as it was written", "each operator-facing command ran as written",
    "proof-receipts.mjs check --worktree <wt> --base <sha> --body <file> --ticket <file> --runs <file>"]) {
    assert.ok(verifier.includes(phrase), phrase);
  }
});

const receiptFile = (f) => path.join(f.gitDir, "vibe-proof-receipt.json");
const editReceipt = (f, change) => { const receipt = JSON.parse(readFileSync(receiptFile(f), "utf8")); change(receipt); writeFileSync(receiptFile(f), JSON.stringify(receipt)); };

test("AC-6a every mutation run is logged with its outcome, a surviving mutant included", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  assert.throws(() => recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "adds two numbers", target: "src/add.mjs",
    mutation: "reorder operands", find: "a + b", replace: "b + a", command: "node --test src/add.test.mjs", ...AUTHORING }), /did not fail/);
  proveAddTest(f);
  assert.deepEqual(readProofReceipt(f.worktree).mutationLog.map((run) => [run.mutation, run.outcome]), [["reorder operands", "survived"], ["add subtracts", "killed"]]);
});

test("AC-6a a receipt inventory that does not match the mutation log is refused", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  editReceipt(f, (receipt) => { receipt.mutationLog = []; });
  assert.deepEqual(gate(f, { ticketText: "" }), ["test src/add.test.mjs case \"adds two numbers\": its proof (mutant \"add subtracts\") does not match the mutation log; record it again (proof-receipts.mjs mutation)"]);
});

test("AC-6a the decision table's mutant inventory must name the same mutants with the same outcomes as the log", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  assert.throws(() => recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "adds two numbers", target: "src/add.mjs",
    mutation: "reorder operands", find: "a + b", replace: "b + a", command: "node --test src/add.test.mjs", ...AUTHORING }), /did not fail/);
  proveAddTest(f);
  const table = localPlanPaths(f.worktree).decisionTable;
  mkdirSync(path.dirname(table), { recursive: true });
  const write = (rows) => writeFileSync(table, `# Table\n\n## Mutant Inventory\n\n| Test file | Case | Mutation | Outcome |\n|---|---|---|---|\n${rows.map((row) => `| ${row.join(" | ")} |`).join("\n")}\n\n## Checks\n`);
  const killed = ["src/add.test.mjs", "adds two numbers", "add subtracts", "killed"];
  const survived = ["src/add.test.mjs", "adds two numbers", "reorder operands", "survived"];
  write([killed, survived]);
  assert.deepEqual(gate(f, { ticketText: "", inventory: false }), [], "the same mutants with the same outcomes");
  write([killed, survived, ["src/add.test.mjs", "adds two numbers", "drop the return", "killed"]]);
  assert.deepEqual(gate(f, { ticketText: "", inventory: false }), ["the decision table's mutant inventory lists \"drop the return\" for src/add.test.mjs case \"adds two numbers\", for which the mutation log has no run that still holds"]);
  write([killed]);
  assert.deepEqual(gate(f, { ticketText: "", inventory: false }), ["the mutation log ran \"reorder operands\" for src/add.test.mjs case \"adds two numbers\" and the run still holds, but the decision table's mutant inventory does not list it"]);
  write([killed, [...survived.slice(0, 3), "killed"]]);
  assert.deepEqual(gate(f, { ticketText: "", inventory: false }), ["the decision table says \"reorder operands\" for src/add.test.mjs case \"adds two numbers\" was killed; the mutation log shows survived"]);
});

test("AC-6a a missing Mutant Inventory section is refused once the log has proofs; inventory records it from the log", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  const missing = "the session decision table has no ## Mutant Inventory section for the mutation log's runs that still hold (proof-receipts.mjs inventory)";
  assert.deepEqual(gate(f, { ticketText: "", inventory: false }), [missing]);
  writeMutantInventory(f.worktree);
  assert.match(readFileSync(localPlanPaths(f.worktree).decisionTable, "utf8"), /\| `src\/add\.test\.mjs` \| adds two numbers \| add subtracts \| killed \|/);
  assert.deepEqual(gate(f, { ticketText: "", inventory: false }), []);
});

test("AC-6b a test changed after its proof, as in a review-fix turn, needs a new proof; refresh will not re-bind it", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  writeFileSync(path.join(f.worktree, "src", "add.test.mjs"), ADD_TEST.replace("assert.equal(add(1, 2), 3);", "assert.equal(add(1, 2), 3);\n  assert.equal(add(2, 2), 4);"));
  const changed = "test src/add.test.mjs case \"adds two numbers\" changed since its mutation proof; record a new one (proof-receipts.mjs mutation)";
  assert.deepEqual(gate(f, { ticketText: "" }), [changed]);
  assert.deepEqual(refreshProofs(f.worktree).problems, ["src/add.test.mjs \"adds two numbers\": the case changed since its proof; record a new mutation proof"]);
  assert.deepEqual(gate(f, { ticketText: "" }), [changed]);
  proveAddTest(f);
  assert.deepEqual(gate(f, { ticketText: "" }), []);
});

test("AC-6b every mutation proof carries a test-authoring record: the turn and its grant", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  const bare = { path: "src/add.test.mjs", case: "adds two numbers", target: "src/add.mjs", mutation: "add subtracts", find: "a + b", replace: "a - b", command: "node --test src/add.test.mjs" };
  assert.throws(() => recordMutationProof(f.worktree, { ...bare, grant: "tests-required" }), /test-authoring record needs the turn/);
  assert.throws(() => recordMutationProof(f.worktree, { ...bare, request: "r2-fix", grant: "anything" }), /grant must be pull-request, tests-required or repair/);
  writeFileSync(path.join(f.gitDir, "vibe-writer.json"), JSON.stringify({ active: { id: "r2-fix" } }));
  assert.deepEqual(recordMutationProof(f.worktree, { ...bare, grant: "pull-request" }).authoring.requestId, "r2-fix", "the writer ledger's active turn");
  assert.deepEqual(gate(f, { ticketText: "" }), []);
  editReceipt(f, (receipt) => { delete receipt.mutations[0].authoring; });
  assert.deepEqual(gate(f, { ticketText: "" }), ["test src/add.test.mjs case \"adds two numbers\": its mutation proof has no test-authoring record (turn and grant)"]);
});

test("AC-6a refresh reruns every expired mutant, survivors and extra mutants of one case included, so the table inventory stays true", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  const mutant = (mutation, replace) => ({ path: "src/add.test.mjs", case: "adds two numbers", target: "src/add.mjs", mutation, find: "a + b", replace,
    command: "node --test src/add.test.mjs", ...AUTHORING });
  assert.throws(() => recordMutationProof(f.worktree, mutant("reorder operands", "b + a")), /did not fail/);
  recordMutationProof(f.worktree, mutant("return zero", "0"));
  proveAddTest(f);
  const table = localPlanPaths(f.worktree).decisionTable;
  mkdirSync(path.dirname(table), { recursive: true });
  writeFileSync(table, "## Mutant Inventory\n\n| Test file | Case | Mutation | Outcome |\n|---|---|---|---|\n"
    + "| src/add.test.mjs | adds two numbers | reorder operands | survived |\n| src/add.test.mjs | adds two numbers | return zero | killed |\n"
    + "| src/add.test.mjs | adds two numbers | add subtracts | killed |\n");
  writeFileSync(path.join(f.worktree, "src", "add.mjs"), "// sums\nexport const add = (a, b) => a + b;\n");
  assert.deepEqual(refreshProofs(f.worktree).problems, []);
  assert.equal(readProofReceipt(f.worktree).mutationLog.length, 6);
  assert.deepEqual(gate(f, { ticketText: "", inventory: false }), [], "the hand-written table still matches the refreshed log");
});

test("AC-6a refresh retires the proof of a renamed case, so the mutants of its tree leave the inventory", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  const twoCases = `${ADD_TEST}\ntest('adds zero', () => {\n  assert.equal(add(0, 0), 0);\n});\n`;
  writeFileSync(path.join(f.worktree, "src", "add.test.mjs"), twoCases);
  proveAddTest(f);
  recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "adds zero", target: "src/add.mjs", mutation: "add one", find: "a + b", replace: "a + b + 1",
    command: "node --test src/add.test.mjs", ...AUTHORING });
  writeFileSync(path.join(f.worktree, "src", "add.test.mjs"), twoCases.replace("adds two numbers", "sums two numbers"));
  recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "sums two numbers", target: "src/add.mjs", mutation: "return zero", find: "a + b", replace: "0",
    command: "node --test src/add.test.mjs", ...AUTHORING });
  const refreshed = refreshProofs(f.worktree);
  assert.deepEqual(refreshed.problems, []);
  assert.deepEqual(refreshed.mutations.map((proof) => proof.case).sort(), ["adds zero", "sums two numbers"], "the renamed case's old proof is retired");
  assert.deepEqual(gate(f, { ticketText: "" }), []);
});

test("AC-6b refresh drops the superseded mutants of a re-proved case while a sibling's proof keeps their tree", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  const twoCases = `${ADD_TEST}\ntest('adds zero', () => {\n  assert.equal(add(0, 0), 0);\n});\n`;
  writeFileSync(path.join(f.worktree, "src", "add.test.mjs"), twoCases);
  proveAddTest(f);
  recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "adds zero", target: "src/add.mjs", mutation: "add one", find: "a + b", replace: "a + b + 1",
    command: "node --test src/add.test.mjs", ...AUTHORING });
  writeFileSync(path.join(f.worktree, "src", "add.test.mjs"), twoCases.replace("assert.equal(add(1, 2), 3);", "assert.equal(add(1, 2), 3);\n  assert.equal(add(2, 2), 4);"));
  recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "adds two numbers", target: "src/add.mjs", mutation: "return zero", find: "a + b", replace: "0",
    command: "node --test src/add.test.mjs", ...AUTHORING });
  assert.deepEqual(refreshProofs(f.worktree).problems, []);
  assert.deepEqual(gate(f, { ticketText: "" }), []);
});

test("AC-6a refresh replays the mutants of the current proofs, not ones an earlier tree superseded", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  writeFileSync(path.join(f.worktree, "src", "label.mjs"), "export const label = () => \"sum\";\n");
  writeFileSync(path.join(f.worktree, "src", "add.test.mjs"), `${ADD_TEST.replace("import { add } from './add.mjs';", "import { add } from './add.mjs';\nimport { label } from './label.mjs';")}\ntest('labels the sum', () => {\n  assert.equal(label(), 'sum');\n});\n`);
  proveAddTest(f);
  recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "labels the sum", target: "src/label.mjs", mutation: "other label", find: "\"sum\"", replace: "\"total\"",
    command: "node --test src/add.test.mjs", ...AUTHORING });
  writeFileSync(path.join(f.worktree, "src", "add.mjs"), "export const add = (a, b) => b + a;\n");
  recordMutationProof(f.worktree, { path: "src/add.test.mjs", case: "adds two numbers", target: "src/add.mjs", mutation: "return zero", find: "b + a", replace: "0",
    command: "node --test src/add.test.mjs", ...AUTHORING });
  writeFileSync(path.join(f.worktree, "src", "add.mjs"), "// sums\nexport const add = (a, b) => b + a;\n");
  assert.deepEqual(refreshProofs(f.worktree).problems, []);
  assert.equal(readProofReceipt(f.worktree).mutationLog.length, 4, "only the mutant proved on the replaced code is rerun");
  assert.deepEqual(gate(f, { ticketText: "" }), []);
});

const TWO_CASES = `${ADD_TEST.replace("\ntest(", "\nconst zero = () => 0;\n\ntest(")}\ntest('adds zero', () => {\n  assert.equal(add(zero(), 0), 0);\n});\n`;
const EXPIRED = (name, target = "src/add.mjs") => `test src/add.test.mjs case "${name}": its mutation proof no longer holds: its test file's shared code or ${target} changed, `
  + "or it has no hashes of them (proof-receipts.mjs refresh)";
const CHANGED = (name) => `test src/add.test.mjs case "${name}" changed since its mutation proof; record a new one (proof-receipts.mjs mutation)`;
const UNLOGGED = "test src/add.test.mjs case \"adds two numbers\": its proof (mutant \"add subtracts\") does not match the mutation log; record it again (proof-receipts.mjs mutation)";
const write = (f, file, text) => writeFileSync(path.join(f.worktree, "src", file), text);
const mutant = (mutation, replace, extra = {}) => ({ path: "src/add.test.mjs", case: "adds two numbers", target: "src/add.mjs", mutation, find: "a + b", replace,
  command: "node --test src/add.test.mjs", ...AUTHORING, ...extra });
const proofProblems = (f, options = {}) => gate(f, { ticketText: "", ...options });
const runCount = (f) => readProofReceipt(f.worktree).mutationLog.length;

/** The two-case test file with each case proved against the same code. */
function provedPair(t) {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  write(f, "add.test.mjs", TWO_CASES);
  proveAddTest(f);
  recordMutationProof(f.worktree, mutant("add one", "a + b + 1", { case: "adds zero" }));
  return f;
}

test("AC-6 an unrelated edit keeps a proof, uncommitted, committed and at --head", (t) => {
  const f = provedPair(t);
  writeMutantInventory(f.worktree);
  writeFileSync(path.join(f.worktree, "CHANGELOG.md"), "a version bump\n");
  write(f, "other.mjs", "export const other = 1;\n");
  assert.deepEqual(proofProblems(f, { inventory: false }), []);
  const head = f.commit();
  assert.deepEqual(proofProblems(f, { inventory: false }), []);
  assert.deepEqual(proofProblems(f, { inventory: false, head }), []);
});

test("AC-6 another case edited, added or removed in the same file keeps a proof", (t) => {
  const f = provedPair(t);
  write(f, "add.test.mjs", `${TWO_CASES.replace("add(zero(), 0)", "add(0, zero())")}\n// A third case.\ntest('adds three', () => {\n  assert.equal(add(3, 0), 3);\n});\n`);
  assert.deepEqual(proofProblems(f), [CHANGED("adds zero"), "test src/add.test.mjs case \"adds three\" has no mutation proof (proof-receipts.mjs mutation)"]);
  write(f, "add.test.mjs", TWO_CASES.slice(0, TWO_CASES.indexOf("\ntest('adds zero'")));
  assert.deepEqual(proofProblems(f), []);
});

test("AC-6 an edited, deleted or missing target refuses the proof", (t) => {
  const f = provedPair(t);
  const both = [EXPIRED("adds two numbers"), EXPIRED("adds zero")];
  const target = readFileSync(path.join(f.worktree, "src", "add.mjs"), "utf8");
  write(f, "add.mjs", `// sums\n${target}`);
  assert.deepEqual(proofProblems(f), both);
  rmSync(path.join(f.worktree, "src", "add.mjs"));
  assert.deepEqual(proofProblems(f), both);
  const head = f.commit();
  assert.deepEqual(proofProblems(f, { head }), both, "deleted at the commit");
  write(f, "add.mjs", target);
  assert.deepEqual(proofProblems(f), [], "restored content holds again");
  assert.deepEqual(proofProblems(f, { head }).slice(0, 2), both, "the commit still has no target");
});

test("AC-6 an edited case or shared test code refuses the proof", (t) => {
  const f = provedPair(t);
  write(f, "add.test.mjs", TWO_CASES.replace("add(1, 2), 3", "add(1, 3), 4"));
  assert.deepEqual(proofProblems(f), [CHANGED("adds two numbers")]);
  const both = [EXPIRED("adds two numbers"), EXPIRED("adds zero")];
  for (const [why, source] of [
    ["an edited helper", TWO_CASES.replace("() => 0", "() => -0")],
    ["an added import", `import 'node:os';\n${TWO_CASES}`],
    ["an added hook", TWO_CASES.replace("\ntest('adds two", "\ntest.beforeEach(() => {});\ntest('adds two")],
  ]) {
    write(f, "add.test.mjs", source);
    assert.deepEqual(proofProblems(f), both, why);
  }
});

test("AC-6 a file-level change needs a proof that still holds for that file", (t) => {
  const f = provedPair(t);
  const base = f.commit();
  write(f, "add.test.mjs", TWO_CASES.replace("() => 0", "() => -0"));
  assert.deepEqual(proofProblems(f, { base }), ["test src/add.test.mjs changed outside any case and has no mutation proof that still holds with its test-authoring record (proof-receipts.mjs mutation)"]);
  refreshProofs(f.worktree);
  assert.deepEqual(proofProblems(f, { base }), []);
});

test("AC-6 a proof recorded without the hashes holds only on its own tree", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  editReceipt(f, (receipt) => { for (const entry of [...receipt.mutations, ...receipt.mutationLog]) { delete entry.testSha256; delete entry.targetSha256; } });
  assert.deepEqual(proofProblems(f), []);
  writeFileSync(path.join(f.worktree, "notes.txt"), "later edit\n");
  assert.deepEqual(proofProblems(f), [EXPIRED("adds two numbers")]);
  assert.deepEqual(refreshProofs(f.worktree).problems, []);
  assert.equal(runCount(f), 2);
  assert.deepEqual(proofProblems(f), []);
});

test("AC-6a refresh reruns only the expired mutants and, as before, every command", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  write(f, "label.mjs", "export const label = () => \"sum\";\n");
  write(f, "add.test.mjs", `${ADD_TEST.replace("import { add }", "import { label } from './label.mjs';\nimport { add }")}\ntest('labels the sum', () => {\n  assert.equal(label(), 'sum');\n});\n`);
  proveAddTest(f);
  recordMutationProof(f.worktree, mutant("other label", "\"total\"", { case: "labels the sum", target: "src/label.mjs", find: "\"sum\"" }));
  assert.throws(() => recordMutationProof(f.worktree, mutant("same label", "`sum`", { target: "src/label.mjs", find: "\"sum\"" })), /did not fail/);
  const ran = path.join(f.root, "ran.txt");
  recordCommandRun(f.worktree, { command: `echo ran >> ${ran}` });
  const commandRuns = () => readFileSync(ran, "utf8").trim().split("\n").length;
  writeFileSync(path.join(f.worktree, "notes.txt"), "later edit\n");
  assert.deepEqual(refreshProofs(f.worktree).problems, []);
  assert.deepEqual([runCount(f), commandRuns()], [3, 2], "nothing expired");
  write(f, "label.mjs", "// names\nexport const label = () => \"sum\";\n");
  assert.deepEqual(proofProblems(f), [EXPIRED("labels the sum", "src/label.mjs")]);
  assert.deepEqual(refreshProofs(f.worktree).problems, []);
  assert.deepEqual(readProofReceipt(f.worktree).mutationLog.slice(3).map((run) => [run.case, run.mutation, run.outcome]),
    [["labels the sum", "other label", "killed"], ["adds two numbers", "same label", "survived"]], "the other case's survivor on that file too");
  assert.equal(commandRuns(), 3);
  assert.deepEqual(proofProblems(f), []);
});

test("AC-6a a survivor stays in the inventory after an unrelated edit, and omitting it is refused", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  assert.throws(() => recordMutationProof(f.worktree, mutant("reorder operands", "b + a")), /did not fail/);
  proveAddTest(f);
  writeFileSync(path.join(f.worktree, "notes.txt"), "later edit\n");
  assert.deepEqual(writeMutantInventory(f.worktree).rows.map((row) => [row.mutation, row.outcome]), [["reorder operands", "survived"], ["add subtracts", "killed"]]);
  assert.deepEqual(proofProblems(f, { inventory: false }), []);
  const table = localPlanPaths(f.worktree).decisionTable;
  writeFileSync(table, readFileSync(table, "utf8").replace(/^.*reorder operands.*\n/m, ""));
  assert.deepEqual(proofProblems(f, { inventory: false }), ["the mutation log ran \"reorder operands\" for src/add.test.mjs case \"adds two numbers\" and the run still holds, but the decision table's mutant inventory does not list it"]);
});

test("AC-6a a later run of the same mutant supersedes the earlier one, so a proof it no longer kills is refused", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  // The unrelated file decides the outcome, as a changed dependency would; the test and its target are the same.
  writeFileSync(path.join(f.worktree, "notes.txt"), "later edit\n");
  assert.throws(() => recordMutationProof(f.worktree, mutant("add subtracts", "a - b", { command: "node --test src/add.test.mjs || test -f notes.txt" })), /did not fail/);
  assert.deepEqual(writeMutantInventory(f.worktree).rows.map((row) => row.outcome), ["survived"]);
  assert.deepEqual(proofProblems(f), [UNLOGGED]);
  const proof = readProofReceipt(f.worktree).mutations[0];
  assert.deepEqual(refreshProofs(f.worktree).problems, ["src/add.test.mjs \"adds two numbers\": mutant \"add subtracts\" is survived, so it proves nothing; record a new mutation proof"]);
  assert.deepEqual(readProofReceipt(f.worktree).mutations, [proof], "a survived rerun is never stored as the proof");
  assert.deepEqual(proofProblems(f), [UNLOGGED]);
  proveAddTest(f);
  assert.deepEqual(proofProblems(f), []);
});

test("AC-6 --head checks the commit's contents, whatever the worktree holds", (t) => {
  const f = provedPair(t);
  const head = f.commit();
  const both = [EXPIRED("adds two numbers"), EXPIRED("adds zero")];
  writeMutantInventory(f.worktree);
  for (const [file, text] of [["add.mjs", "export const add = (a, b) => b + a;\n"], ["add.test.mjs", TWO_CASES.replace("() => 0", "() => -0")]]) {
    const proved = readFileSync(path.join(f.worktree, "src", file), "utf8");
    write(f, file, text);
    assert.deepEqual(proofProblems(f, { head, inventory: false }), [], `the commit holds the proved ${file}`);
    const edited = f.commit();
    write(f, file, proved);
    assert.deepEqual(proofProblems(f, { head: edited, inventory: false }).slice(0, 2), both, `the commit holds the edited ${file}`);
  }
});

test("AC-6a a forged hash with no matching logged run is refused", (t) => {
  // Reindenting the case changes its text hash alone, so each comparison is the only one that can refuse its edit.
  for (const [field, file, text] of [["targetSha256", "add.mjs", "// sums\nexport const add = (a, b) => a + b;\n"],
    ["testSha256", "add.test.mjs", `import 'node:os';\n${ADD_TEST}`], ["caseSha256", "add.test.mjs", ADD_TEST.replace("  assert.equal(add", "    assert.equal(add")]]) {
    const f = fixture(t, { summary: "Add a Sessions filter" });
    proveAddTest(f);
    const saved = readProofReceipt(f.worktree).mutations[0];
    write(f, file, text);
    const now = proveAddTest(f);
    assert.deepEqual(["caseSha256", "testSha256", "targetSha256"].filter((hash) => now[hash] !== saved[hash]), [field], "ROOT the edit changes one hash");
    // The old run's proof claims the new content. The new run is logged and killed, so only the old run's own hash refuses it.
    const forged = { ...saved, [field]: now[field] };
    editReceipt(f, (receipt) => { receipt.mutations = [forged]; });
    assert.deepEqual(proofProblems(f), [UNLOGGED], field);
    editReceipt(f, (receipt) => { receipt.mutationLog = receipt.mutationLog.slice(0, 1); });
    assert.deepEqual(proofProblems(f), [UNLOGGED], `${field}, with no run on the new content`);
  }
});

test("AC-6 the target's hash is of its bytes before the mutation was applied", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  const bytes = Buffer.concat([Buffer.from("// "), Buffer.from([0xff]), Buffer.from("\nexport const add = (a, b) => a + b;\n")]);
  writeFileSync(path.join(f.worktree, "src", "add.mjs"), bytes);
  const proof = proveAddTest(f);
  assert.equal(proof.targetSha256, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(readProofReceipt(f.worktree).mutationLog[0].targetSha256, proof.targetSha256);
  assert.deepEqual(proofProblems(f), []);
});

const NOTES = (f) => path.join(f.worktree, "notes.txt");
const rowsOf = (f) => writeMutantInventory(f.worktree).rows.map((row) => [row.mutation, row.outcome]);
/** A proof entry the writer hand-wrote from a logged run, claiming the test passed once restored. */
const RERUN = (mutation) => `mutant "${mutation}" of src/add.test.mjs case "adds two numbers" did not pass once restored in its latest run; run it again (proof-receipts.mjs refresh)`;
/** A run whose restored test failed, logged as killed (an edited log). */
const asKilled = (index) => (receipt) => { receipt.mutationLog[index].outcome = "killed"; };
const proofFromRun = (run) => ({ ...run, restoredPass: true, source: { treeSha256: run.treeSha256 } });

test("AC-6a an always-red test's logged run is no proof, whatever the stored proof claims", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  write(f, "add.test.mjs", ADD_TEST.replace("add(1, 2), 3", "add(1, 2), 4"));
  assert.throws(() => proveAddTest(f), /does not pass once the mutation is restored/);
  editReceipt(f, asKilled(0));
  editReceipt(f, (receipt) => { receipt.mutations = [proofFromRun(receipt.mutationLog[0])]; });
  assert.deepEqual(proofProblems(f, { inventory: false }), [UNLOGGED, RERUN("add subtracts")]);
  editReceipt(f, (receipt) => { delete receipt.mutationLog[0].restoredExit; });
  assert.deepEqual(proofProblems(f, { inventory: false }), [UNLOGGED, RERUN("add subtracts")], "a run with no recorded restored exit");
});

test("AC-6a a proof from a run whose test failed unmutated is refused although a later run passed", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  const command = "node --test src/add.test.mjs && test ! -f notes.txt";
  writeFileSync(NOTES(f), "the unmutated run fails\n");
  assert.throws(() => recordMutationProof(f.worktree, mutant("add subtracts", "a - b", { command })), /does not pass once the mutation is restored/);
  rmSync(NOTES(f));
  recordMutationProof(f.worktree, mutant("add subtracts", "a - b", { command }));
  assert.deepEqual(proofProblems(f), []);
  editReceipt(f, asKilled(0));
  editReceipt(f, (receipt) => { receipt.mutations = [proofFromRun(receipt.mutationLog[0])]; });
  assert.deepEqual(proofProblems(f), [UNLOGGED]);
});

test("AC-6a a later run whose test fails unmutated supersedes the proof, and refresh reruns and reports it", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  const command = "node --test src/add.test.mjs && test ! -f notes.txt";
  recordMutationProof(f.worktree, mutant("add subtracts", "a - b", { command }));
  writeFileSync(NOTES(f), "the unmutated run fails\n");
  assert.throws(() => recordMutationProof(f.worktree, mutant("add subtracts", "a - b", { command })), /does not pass once the mutation is restored/);
  const refused = [UNLOGGED, RERUN("add subtracts")];
  assert.deepEqual(proofProblems(f, { inventory: false }), refused);
  editReceipt(f, asKilled(1));
  assert.deepEqual(proofProblems(f, { inventory: false }), refused, "logged as killed");
  assert.deepEqual(refreshProofs(f.worktree).problems, ["src/add.test.mjs \"adds two numbers\": mutant \"add subtracts\": the test does not pass once the mutation is restored (exit 1)"]);
  assert.equal(runCount(f), 3);
  assert.deepEqual(proofProblems(f, { inventory: false }), refused);
  rmSync(NOTES(f));
  assert.deepEqual(refreshProofs(f.worktree).problems, []);
  assert.deepEqual(proofProblems(f), []);
});

const SHARED_NAME = "two different mutants of src/add.test.mjs case \"adds two numbers\" are named \"change add\" in the mutation log; record one of them again under a new name (proof-receipts.mjs mutation)";

test("AC-6a two different mutants of one case that share a name are refused until one is run under a new name", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  assert.throws(() => recordMutationProof(f.worktree, mutant("change add", "b + a")), /did not fail/);
  recordMutationProof(f.worktree, mutant("change add", "a - b"));
  const table = localPlanPaths(f.worktree).decisionTable;
  mkdirSync(path.dirname(table), { recursive: true });
  const listed = "## Mutant Inventory\n\n| Test file | Case | Mutation | Outcome |\n|---|---|---|---|\n| src/add.test.mjs | adds two numbers | change add | killed |\n";
  writeFileSync(table, listed);
  assert.deepEqual(proofProblems(f, { inventory: false }), [SHARED_NAME], "the killed row cannot hide the survivor");
  assert.throws(() => writeMutantInventory(f.worktree), new RegExp(SHARED_NAME.replace(/[.()]/g, "\\$&")));
  assert.equal(readFileSync(table, "utf8"), listed, "no ambiguous row is written");
  assert.throws(() => recordMutationProof(f.worktree, mutant("reorder operands", "b + a")), /did not fail/);
  assert.deepEqual(proofProblems(f, { inventory: false }),
    ["the mutation log ran \"reorder operands\" for src/add.test.mjs case \"adds two numbers\" and the run still holds, but the decision table's mutant inventory does not list it"]);
  assert.deepEqual(rowsOf(f), [["reorder operands", "survived"], ["change add", "killed"]]);
  assert.deepEqual(proofProblems(f, { inventory: false }), []);
  writeFileSync(table, `${listed}| src/add.test.mjs | adds two numbers | reorder operands | survived |\n| src/add.test.mjs | adds two numbers | drop add | killed |\n`);
  assert.deepEqual(proofProblems(f, { inventory: false }),
    ["the decision table's mutant inventory lists \"drop add\" for src/add.test.mjs case \"adds two numbers\", for which the mutation log has no run that still holds"]);
});

test("AC-6a the same name in two cases is not shared, and a shared name that no longer holds is not refused", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  write(f, "add.test.mjs", TWO_CASES);
  proveAddTest(f);
  recordMutationProof(f.worktree, mutant("add subtracts", "a + b + 1", { case: "adds zero" }));
  assert.deepEqual(proofProblems(f), []);
  assert.throws(() => recordMutationProof(f.worktree, mutant("add subtracts", "b + a")), /did not fail/);
  write(f, "add.mjs", "// sums\nexport const add = (a, b) => a + b;\n");
  proveAddTest(f);
  recordMutationProof(f.worktree, mutant("add subtracts", "a + b + 1", { case: "adds zero" }));
  assert.deepEqual(proofProblems(f), []);
});

test("AC-6a a survivor run again under a new name is still a survivor", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  assert.throws(() => recordMutationProof(f.worktree, mutant("reorder operands", "b + a")), /did not fail/);
  proveAddTest(f);
  assert.throws(() => recordMutationProof(f.worktree, mutant("swap operands", "b + a")), /did not fail/);
  assert.deepEqual(rowsOf(f), [["swap operands", "survived"], ["add subtracts", "killed"]]);
  assert.deepEqual(proofProblems(f), []);
});

test("AC-6a the same edit killed under a new name supersedes the old survivor only while that later run holds", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  const target = readFileSync(path.join(f.worktree, "src", "add.mjs"), "utf8");
  const command = "node --test src/add.test.mjs || test -f notes.txt";
  writeFileSync(NOTES(f), "the failing run passes\n");
  assert.throws(() => recordMutationProof(f.worktree, mutant("add subtracts", "a - b", { command })), /did not fail/);
  rmSync(NOTES(f));
  write(f, "add.mjs", `// sums\n${target}`);
  recordMutationProof(f.worktree, mutant("subtract", "a - b", { command }));
  assert.deepEqual(rowsOf(f), [["subtract", "killed"]]);
  write(f, "add.mjs", target);
  assert.deepEqual(rowsOf(f), [["add subtracts", "survived"]], "the later run was on other code");
  recordMutationProof(f.worktree, mutant("subtract", "a - b", { command }));
  assert.deepEqual(rowsOf(f), [["subtract", "killed"]]);
  assert.deepEqual(proofProblems(f), []);
});

test("AC-6a when a proof's edit was rerun under another name, the later run's name is the row, and refresh stores the proof under it", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  const command = "node --test src/add.test.mjs || test -f notes.txt";
  recordMutationProof(f.worktree, mutant("add subtracts", "a - b", { command }));
  writeFileSync(NOTES(f), "the failing run passes\n");
  assert.throws(() => recordMutationProof(f.worktree, mutant("subtract", "a - b", { command })), /did not fail/);
  assert.deepEqual(rowsOf(f), [["subtract", "survived"]]);
  assert.deepEqual(proofProblems(f), [UNLOGGED], "the proof cannot outlive its edit's later survivor");
  rmSync(NOTES(f));
  assert.deepEqual(refreshProofs(f.worktree).problems, ["src/add.test.mjs \"adds two numbers\": mutant \"subtract\" was survived and is now killed"]);
  assert.equal(readProofReceipt(f.worktree).mutations[0].mutation, "add subtracts");
  assert.deepEqual(rowsOf(f), [["subtract", "killed"]]);
  assert.deepEqual(proofProblems(f), [], "the gate accepts the proof and the row under the later name");
  assert.deepEqual(refreshProofs(f.worktree).problems, []);
  assert.equal(runCount(f), 3, "and refresh agrees that nothing expired");
  write(f, "add.mjs", "// sums\nexport const add = (a, b) => a + b;\n");
  assert.deepEqual(refreshProofs(f.worktree).problems, []);
  assert.equal(runCount(f), 4, "one edit is rerun once");
  assert.equal(readProofReceipt(f.worktree).mutations[0].mutation, "subtract");
  assert.deepEqual(rowsOf(f), [["subtract", "killed"]]);
  assert.deepEqual(proofProblems(f), []);
});

test("AC-6b a proof for a file-level change needs its authoring record, and the logged run's must be the same", (t) => {
  const f = provedPair(t);
  const base = f.commit();
  write(f, "add.test.mjs", TWO_CASES.replace("() => 0", "() => -0"));
  refreshProofs(f.worktree);
  assert.deepEqual(proofProblems(f, { base }), []);
  const recorded = readFileSync(receiptFile(f), "utf8");
  const refused = ["test src/add.test.mjs changed outside any case and has no mutation proof that still holds with its test-authoring record (proof-receipts.mjs mutation)"];
  editReceipt(f, (receipt) => { for (const entry of [...receipt.mutations, ...receipt.mutationLog]) delete entry.authoring; });
  assert.deepEqual(proofProblems(f, { base }), refused, "no record on the proofs or their runs");
  writeFileSync(receiptFile(f), recorded);
  editReceipt(f, (receipt) => { for (const entry of receipt.mutations) entry.authoring.requestId = "r9-other"; });
  assert.deepEqual(proofProblems(f, { base }), refused, "a record the runs do not carry");
  assert.deepEqual(proofProblems(f).slice(0, 1), [UNLOGGED]);
});

test("AC-6 editing a subtest of a proved case expires that case's proof", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  const source = ADD_TEST.replace("test('adds two numbers', () => {", "test('adds two numbers', async (t) => {\n  await t.test('adds one', () => {\n    assert.equal(add(1, 0), 1);\n  });");
  write(f, "add.test.mjs", source);
  proveAddTest(f);
  assert.ok(!proofProblems(f).some((problem) => problem.includes("adds two numbers")));
  write(f, "add.test.mjs", source.replace("add(1, 0), 1", "add(1, 1), 2"));
  assert.ok(proofProblems(f).includes(CHANGED("adds two numbers")));
});

/** The case depends on a helper file that is neither its test file nor the mutated file. */
function dependentFixture(t) {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  write(f, "zero.mjs", "export const zero = 0;\n");
  write(f, "add.test.mjs", ADD_TEST.replace("import { add }", "import { zero } from './zero.mjs';\nimport { add }").replace("add(1, 2), 3", "add(1, 2), 3 + zero"));
  return f;
}
const breakDependency = (f) => write(f, "zero.mjs", "export const zero = 1;\n");
const repairDependency = (f) => write(f, "zero.mjs", "export const zero = 0;\n");

test("AC-6a a survivor rerun while its test fails unmutated never becomes killed; it is refused until rerun", (t) => {
  const f = dependentFixture(t);
  assert.throws(() => recordMutationProof(f.worktree, mutant("reorder operands", "b + a")), /did not fail/);
  proveAddTest(f);
  const rows = [["reorder operands", "survived"], ["add subtracts", "killed"]];
  assert.deepEqual(rowsOf(f), rows);
  breakDependency(f);
  assert.throws(() => recordMutationProof(f.worktree, mutant("reorder operands", "b + a")), /does not pass once the mutation is restored/);
  assert.equal(readProofReceipt(f.worktree).mutationLog.at(-1).outcome, "restore-failed");
  repairDependency(f);
  const table = readFileSync(localPlanPaths(f.worktree).decisionTable, "utf8");
  assert.deepEqual(proofProblems(f, { inventory: false }), [RERUN("reorder operands")]);
  assert.throws(() => writeMutantInventory(f.worktree), /did not pass once restored in its latest run/);
  assert.equal(readFileSync(localPlanPaths(f.worktree).decisionTable, "utf8"), table);
  const head = f.commit();
  assert.deepEqual(proofProblems(f, { inventory: false, head }), [RERUN("reorder operands")]);
  assert.deepEqual(refreshProofs(f.worktree).problems, []);
  assert.deepEqual(readProofReceipt(f.worktree).mutationLog.slice(3).map((run) => [run.mutation, run.outcome]), [["reorder operands", "survived"]], "only that mutant is rerun");
  assert.deepEqual(rowsOf(f), rows);
  assert.deepEqual(proofProblems(f), []);
  assert.deepEqual(proofProblems(f, { inventory: false, head }), []);
});

test("AC-6a refresh reruns a restore-failed mutant of a case with no proof, reports it while it fails, and leaves one that passed since alone", (t) => {
  const f = dependentFixture(t);
  breakDependency(f);
  assert.throws(() => proveAddTest(f), /does not pass once the mutation is restored/);
  assert.deepEqual(refreshProofs(f.worktree).problems, ["src/add.test.mjs \"adds two numbers\": mutant \"add subtracts\": the test does not pass once the mutation is restored (exit 1)"]);
  repairDependency(f);
  assert.deepEqual(refreshProofs(f.worktree).problems, []);
  assert.deepEqual(readProofReceipt(f.worktree).mutationLog.map((run) => run.outcome), ["restore-failed", "restore-failed", "killed"]);
  assert.deepEqual(readProofReceipt(f.worktree).mutations, [], "a rerun of an unproved case stores no proof");
  assert.deepEqual(rowsOf(f), [["add subtracts", "killed"]]);
  assert.deepEqual(refreshProofs(f.worktree).problems, []);
  assert.equal(runCount(f), 3);
});

test("AC-6a refresh compares a restore-failed mutant's rerun with its last outcome that counted", (t) => {
  const f = dependentFixture(t);
  const command = "node --test src/add.test.mjs || test -f notes.txt";
  proveAddTest(f);
  writeFileSync(NOTES(f), "the failing run passes\n");
  assert.throws(() => recordMutationProof(f.worktree, mutant("return zero", "0", { command })), /did not fail/);
  rmSync(NOTES(f));
  breakDependency(f);
  assert.throws(() => recordMutationProof(f.worktree, mutant("return zero", "0", { command })), /does not pass once the mutation is restored/);
  repairDependency(f);
  assert.deepEqual(refreshProofs(f.worktree).problems, ["src/add.test.mjs \"adds two numbers\": mutant \"return zero\" was survived and is now killed"]);
});

test("AC-6a a proof that carries another mutant's hashes is still judged as its own mutant", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  recordMutationProof(f.worktree, mutant("return zero", "0"));
  proveAddTest(f);
  const [other, own] = readProofReceipt(f.worktree).mutationLog;
  writeFileSync(NOTES(f), "the failing run passes\n");
  assert.throws(() => recordMutationProof(f.worktree, mutant("add subtracts", "a - b", { command: "node --test src/add.test.mjs || test -f notes.txt" })), /did not fail/);
  assert.deepEqual(proofProblems(f), [UNLOGGED]);
  editReceipt(f, (receipt) => { Object.assign(receipt.mutations[0], { findSha256: other.findSha256, replaceSha256: other.replaceSha256 }); });
  assert.notEqual(other.replaceSha256, own.replaceSha256, "ROOT two different mutants");
  assert.deepEqual(proofProblems(f), [UNLOGGED]);
});

test("AC-6a a logged run whose hashes are not of its own find and replace backs no proof", (t) => {
  for (const field of ["find", "replace"]) {
    const f = fixture(t, { summary: "Add a Sessions filter" });
    recordMutationProof(f.worktree, mutant("return zero", "0", { find: "a + b" }));
    const real = readProofReceipt(f.worktree).mutations[0];
    const edit = field === "find" ? { find: "(a, b) => a + b", replace: "0" } : { find: "a + b", replace: "a - b" };
    recordMutationProof(f.worktree, mutant("add subtracts", edit.replace, { find: edit.find, request: "r9-other" }));
    assert.deepEqual(proofProblems(f), []);
    // The second run claims the first one's edit, so the proof could take the first one's text with the second one's record.
    editReceipt(f, (receipt) => {
      Object.assign(receipt.mutations[0], { find: real.find, replace: real.replace });
      Object.assign(receipt.mutationLog[1], { [`${field}Sha256`]: receipt.mutationLog[0][`${field}Sha256`] });
    });
    assert.deepEqual(proofProblems(f), [UNLOGGED], field);
  }
});

test("AC-6a an old-format run without its edit's text is keyed by its recorded hashes", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  recordMutationProof(f.worktree, mutant("return zero", "0"));
  proveAddTest(f);
  editReceipt(f, (receipt) => { for (const run of receipt.mutationLog) { delete run.find; delete run.replace; } });
  assert.deepEqual(rowsOf(f), [["return zero", "killed"], ["add subtracts", "killed"]]);
  assert.deepEqual(proofProblems(f), []);
});

test("AC-6a a hand-edited proof whose find or replace is not text is refused, although its text form and its hash are of killed runs", (t) => {
  for (const [field, edit] of [["find", { find: "a + b;", replace: "a - b" }], ["replace", { find: "a + b", replace: "0" }]]) {
    const f = fixture(t, { summary: "Add a Sessions filter" });
    recordMutationProof(f.worktree, mutant("another edit", edit.replace, { find: edit.find }));
    proveAddTest(f);
    writeFileSync(NOTES(f), "the failing run passes\n");
    assert.throws(() => recordMutationProof(f.worktree, mutant("add subtracts", "a - b", { command: "node --test src/add.test.mjs || test -f notes.txt" })), /did not fail/);
    editReceipt(f, ({ mutations: [proof], mutationLog: [other] }) => {
      proof[`${field}Sha256`] = other[`${field}Sha256`];
      proof[field] = [proof[field]];
    });
    assert.deepEqual(proofProblems(f), [UNLOGGED], field);
  }
});

test("AC-6a a logged run backs a proof only with both texts or, in the old format, neither", (t) => {
  const f = fixture(t, { summary: "Add a Sessions filter" });
  proveAddTest(f);
  const { find, replace } = readProofReceipt(f.worktree).mutationLog[0];
  const logged = (texts) => editReceipt(f, ({ mutationLog: [run] }) => {
    delete run.find;
    delete run.replace;
    Object.assign(run, texts);
  });
  for (const texts of [{ find: [find], replace }, { find, replace: [replace] }, { find: null, replace: null }, { find }, { replace }]) {
    logged(texts);
    assert.deepEqual(proofProblems(f), [UNLOGGED], JSON.stringify(texts));
  }
  for (const texts of [{}, { find, replace }]) {
    logged(texts);
    assert.deepEqual(proofProblems(f), [], JSON.stringify(texts));
  }
});

test("a verified cloud revert credits only its attributed case at the exact head", async (t) => {
  const { recordCloudBatchProofs } = await import("./proof-receipts.mjs");
  const f = detachedFixture(t, { testSource: ADD_TEST + "\ntest('keeps another case distinct', () => {});\n" });
  classifyWork(f.worktree, { kind: "bug-fix", source: "fixture report" });
  const steps = [
    { kind: "test", file: f.spec.path, outcome: "pass" },
    { kind: "revert", file: f.spec.target, test: f.spec.path, case: f.spec.case, outcome: "expected-failure", attributed: true },
    { kind: "restoration", outcome: "pass" },
  ];
  const proofs = recordCloudBatchProofs(f.worktree, { commit: f.binding.head, tree: f.binding.tree, steps });
  assert.equal(proofs.length, 1);
  const problems = proofGateProblems(f.worktree, { base: f.parent, head: f.binding.head, ticketText: "" });
  assert.ok(!problems.some(problem => problem.includes('case "adds two numbers" has no mutation proof')));
  assert.ok(problems.some(problem => problem.includes('case "keeps another case distinct" has no mutation proof')));
});

test("proof worktree exports one bundle for raw value evidence and command runs", async (t) => {
  const { exportRunnerEvidence, importRunnerEvidence, recordValueProof } = await import("./proof-receipts.mjs");
  const f = detachedFixture(t);
  const value = recordValueProof(f.detached, f.binding, { ...f.spec, request: f.spec.requestId, candidate: "value:src/add.test.mjs:6" });
  const command = "node --version";
  recordCommandRun(f.detached, { command });
  const bundle = exportRunnerEvidence(f.detached, f.binding);
  assert.throws(() => importRunnerEvidence(f.worktree, { ...bundle, binding: { ...f.binding, head: "a".repeat(40) } }), /binding mismatch/);
  assert.throws(() => importRunnerEvidence(f.worktree, { ...bundle, binding: { ...f.binding, tree: "b".repeat(40) } }), /binding mismatch/);
  assert.deepEqual(importRunnerEvidence(f.worktree, bundle), { commands: 1, values: 1 });
  const raw = JSON.parse(readFileSync(path.join(f.gitDir, value.rawReceipt), "utf8"));
  assert.equal(raw.mutationExit, 1);
  assert.equal(raw.restoredExit, 0);
  assert.equal(readProofReceipt(f.worktree).commands[0].command, command);
});

test("the proof CLI records, exports and imports raw value evidence", (t) => {
  const f = detachedFixture(t);
  const runner = ["--worktree", f.detached, "--proof-session", JSON.stringify(f.binding)];
  const { spec } = f;
  const value = f.cli("value", ...runner, "--candidate", "value:src/add.test.mjs:6", "--path", spec.path, "--case", spec.case,
    "--target", spec.target, "--find", spec.find, "--replace", spec.replace, "--command", spec.command,
    "--request", spec.requestId, "--grant", spec.grant);
  assert.equal(value.ok, true, value.error);
  const exported = f.cli("export-evidence", ...runner, "--out", f.out);
  assert.equal(exported.ok, true, exported.error);
  assert.deepEqual(exported.result, { commands: 0, values: 1 });
  const imported = f.cli("import-evidence", "--worktree", f.worktree, "--from", f.out);
  assert.equal(imported.ok, true, imported.error);
  assert.deepEqual(imported.result, { commands: 0, values: 1 });
  const raw = JSON.parse(readFileSync(path.join(f.gitDir, value.result.rawReceipt), "utf8"));
  assert.deepEqual([raw.mutationExit, raw.restoredExit], [1, 0]);
});

test("value evidence stays current after unrelated edits but expires when an imported dependency changes", async (t) => {
  const f = fixture(t);
  const target = "src/add.mjs", testFile = "src/add.test.mjs";
  writeFileSync(path.join(f.worktree, "src/value.mjs"), "export const value = 0;\n");
  writeFileSync(path.join(f.worktree, target), "import { value } from './value.mjs';\nexport const add = (a, b) => a + b + value;\n");
  const previous = f.commit();
  writeFileSync(path.join(f.worktree, "src/nearby.test.mjs"), "export {};\n");
  assert.equal(valueProofStillHolds(f.worktree, previous, f.commit(), testFile, target), true);
  writeFileSync(path.join(f.worktree, "src/value.mjs"), "export const value = 1;\n");
  assert.equal(valueProofStillHolds(f.worktree, previous, f.commit(), testFile, target), false);
});

async function importedValueFixture(t) {
  const { exportRunnerEvidence, importRunnerEvidence, recordValueProof } = await import("./proof-receipts.mjs");
  const title = "returns no missing shelf";
  const testSource = [
    "import { expect, test } from 'vitest';",
    "import { add } from './add.mjs';",
    `test(${JSON.stringify(title)}, () => {`,
    "  expect(add(1, 2) === 3 ? null : 'unexpected').toBeNull();",
    "});",
    "",
  ].join("\n");
  const f = detachedFixture(t, { testSource, testCase: title, summary: "Verify shelf arithmetic",
    files: { "src/report.mjs": `import { add } from "./add.mjs";
const passed = add(1, 2) === 3;
console.log(JSON.stringify({ testResults: [{ name: "src/add.test.mjs",
  assertionResults: [{ title: ${JSON.stringify(title)}, fullName: ${JSON.stringify(title)}, status: passed ? "passed" : "failed" }] }] }));
process.exitCode = passed ? 0 : 1;
` } });
  const read = file => {
    try { return readFileSync(path.join(f.worktree, file), "utf8"); }
    catch { return null; }
  };
  const files = [{ path: f.spec.path, status: "M", added: [{ line: 4, text: testSource.split("\n")[3] }] }];
  const [candidate] = testIntegrityCandidates(files, read);
  assert.equal(candidate?.kind, "value");
  const command = "node src/report.mjs";
  const operatorCommand = "node --version";
  const spec = { ...f.spec, command, request: f.spec.requestId };
  const value = recordValueProof(f.detached, f.binding, { ...spec, candidate: candidate.id });
  recordCommandRun(f.detached, { command: operatorCommand });
  const bundle = exportRunnerEvidence(f.detached, f.binding);
  assert.deepEqual(importRunnerEvidence(f.worktree, bundle), { commands: 1, values: 1 });
  const output = JSON.parse(bundle.values[0].bytes).mutationOutput;
  const proof = { ...value, candidate: candidate.id, path: spec.path, case: title, class: "value",
    assertionLine: candidate.assertionLine, assertionLocation: candidate.assertionLocation,
    mutation: spec.mutation, command, observedFailure: output, restoredPass: true, commit: f.binding.head,
    mutationRun: { command, exitCode: value.mutationExit, assertionFailure: output } };
  const check = head => testIntegrityProblems({ testIntegrityProofs: [proof] }, files, read, head, f.gitDir, read, f.worktree);
  return { ...f, spec, operatorCommand, check, candidate };
}

test("imported runner evidence satisfies the value and command checks on the lead", async t => {
  const f = await importedValueFixture(t);
  assert.deepEqual(f.check(f.binding.head), []);
  recordMutationProof(f.worktree, { ...f.spec, ...AUTHORING });
  assert.deepEqual(gate(f, { head: f.binding.head, ticketText: "",
    bodyText: "## Commands to run\n\n```sh\n" + f.operatorCommand + "\n```\n" }), []);
});

test("a direct target edit makes the gate name the stale value proof", async t => {
  const f = await importedValueFixture(t);
  writeFileSync(path.join(f.worktree, "notes.md"), "Unrelated shelf notes.\n");
  assert.deepEqual(f.check(f.commit()), []);
  writeFileSync(path.join(f.worktree, f.spec.target), "export const add = (a, b) => Number(a) + Number(b);\n");
  const head = f.commit();
  assert.equal(valueProofStillHolds(f.worktree, f.binding.head, head, f.spec.path, f.spec.target), false);
  assert.deepEqual(f.check(head), [`${f.candidate.id}: stale proof covers ${f.binding.head}, not ${head}`]);
});

test("a direct test-file edit makes the gate name the stale value proof", async t => {
  const f = await importedValueFixture(t);
  writeFileSync(path.join(f.worktree, "notes.md"), "Unrelated shelf notes.\n");
  assert.deepEqual(f.check(f.commit()), []);
  const file = path.join(f.worktree, f.spec.path);
  writeFileSync(file, readFileSync(file, "utf8") + "test('keeps another shelf', () => {});\n");
  const head = f.commit();
  assert.equal(valueProofStillHolds(f.worktree, f.binding.head, head, f.spec.path, f.spec.target), false);
  assert.deepEqual(f.check(head), [`${f.candidate.id}: stale proof covers ${f.binding.head}, not ${head}`]);
});

async function desktopMutationFixture(t, script) {
  const { runDetachedMutations } = await import("./proof-receipts.mjs");
  const f = detachedFixture(t);
  const desktop = `printf '%s\\n' 'Running 1 test using 1 worker'; ${script}`;
  return runDetachedMutations(f.detached, f.binding, { cases: [f.spec], base: f.parent }, undefined, { desktop }).mutationLog[0];
}

test("a Desktop mutation records a killed mutant", async (t) => {
  const failure = "✘  1 [electron] › test/e2e/shelf.spec.ts:6:2 › adds two numbers (1ms)";
  const killed = await desktopMutationFixture(t,
    `if grep -q 'a - b' src/add.mjs; then printf '%s\\n' '${failure}'; exit 1; fi; echo "1 passed"`);
  assert.equal(killed.outcome, "killed");
  assert.match(killed.restoredOutputSha256, /^[a-f0-9]{64}$/);
});

test("a Desktop mutation records a survived mutant", async (t) => {
  const run = await desktopMutationFixture(t, 'echo "1 passed"');
  assert.equal(run.outcome, "survived");
});

test("a Desktop mutation records a failed restore", async (t) => {
  const run = await desktopMutationFixture(t, "exit 1");
  assert.equal(run.outcome, "restore-failed");
});

test("a Storybook proof mutates its rendered component and records the exact failed assertion", async (t) => {
  const { exportRunnerEvidence, importRunnerEvidence, recordValueProof } = await import("./proof-receipts.mjs");
  const story = "src/cells.stories.mjs";
  const storySource = [
    'import { add } from "./add.mjs";',
    'export default { title: "Cells" };',
    'export const Empty = { play: () => {',
    '  expect(add(1, 2) === 3 ? null : "Wrong cell").toBeNull();',
    '} };',
    '',
  ].join("\n");
  const f = detachedFixture(t, { files: { [story]: storySource,
    "src/play-report.mjs": `import { readFileSync } from "node:fs";
import { Empty } from "./cells.stories.mjs";
globalThis.expect = (value) => ({ toBeNull() { if (value !== null) { const error = new Error("expected null");
  error.name = "AssertionError"; throw error;
} } });
try { Empty.play(); console.log("Test Files 1 passed"); }
catch (error) {
  console.log("FAIL src/cells.stories.mjs > Empty");
  console.log(error.toString());
  const frame = error.stack.split("\\n").find(line => line.includes("cells.stories.mjs:"));
  const [line, column] = frame.slice(frame.indexOf("cells.stories.mjs:") + "cells.stories.mjs:".length).replace(/\\)$/, "").split(":");
  console.log(" ❯ Object.play src/cells.stories.mjs:" + line + ":" + column);
  console.log(" " + line + " | " + readFileSync(new URL("./cells.stories.mjs", import.meta.url), "utf8").split("\\n")[Number(line) - 1]);
  process.exitCode = 1;
}
` } });
  const read = file => { try { return readFileSync(path.join(f.worktree, file), "utf8"); } catch { return null; } };
  const files = [{ path: story, status: "M", added: [{ line: 4, text: storySource.split("\n")[3] }] }];
  const [candidate] = testIntegrityCandidates(files, read);
  assert.equal(candidate.kind, "value");
  const command = "node src/play-report.mjs";
  const spec = { ...f.spec, path: story, case: "Empty", candidate: candidate.id, command, request: f.spec.requestId };
  const value = recordValueProof(f.detached, f.binding, spec);
  assert.throws(() => recordValueProof(f.detached, f.binding, { ...spec, target: story,
    find: "Wrong cell", replace: "Fake cell" }), /mutate the code under test/);
  const bundle = exportRunnerEvidence(f.detached, f.binding);
  importRunnerEvidence(f.worktree, bundle);
  const raw = JSON.parse(bundle.values[0].bytes);
  assert.equal(raw.target, "src/add.mjs");
  assert.equal(read(story), storySource);
  assert.match(raw.mutationOutput, /FAIL src\/cells.stories.mjs > Empty/);
  const proof = { ...value, candidate: candidate.id, path: story, case: candidate.case, class: candidate.kind,
    assertionLine: candidate.assertionLine, assertionLocation: candidate.assertionLocation,
    mutation: spec.mutation, command, observedFailure: raw.mutationOutput, restoredPass: true, commit: f.binding.head,
    mutationRun: { command, exitCode: value.mutationExit, assertionFailure: raw.mutationOutput } };
  assert.deepEqual(testIntegrityProblems({ testIntegrityProofs: [proof] }, files, read, f.binding.head, f.gitDir), []);
  const tampered = { ...proof, rawReceiptSha256: "0".repeat(64) };
  assert.match(testIntegrityProblems({ testIntegrityProofs: [tampered] }, files, read, f.binding.head, f.gitDir).join("\n"), /receipt hash differs/);
});
