import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { actorNetworkEnvironment, ownTree, prepareLaneCheckout, prepareValidationCheckout, stageLaneGit, stageLaneGitTrust, validationHostActor } from "./cloud-validation-host.mjs";
import { BATCH_MARKER, batchEdition, batchInstalls, batchTestInvocation, batchTestResult, codexBatchLimit, criterionRevert, encodePrePrPlan, partitionPrePrPlan, prePrRequest, readPrePrReceipt, runPrePrBatch, runPrePrShards } from "./cloud-pre-pr-batch.mjs";
import { materializePrivateStreams, retainPrivateStream } from "./cloud-private-streams.mjs";
import { cloudToolModules } from "./cloud-tool-modules.mjs";

const commit = "a".repeat(40);
const tree = "b".repeat(40);
const base = { release: "1.0.0", commit: "c".repeat(40) };
const file = "plugins/example/check.test.mjs";
const inputs = { tree, baseExists: true, tracked: new Set([file]) };
const request = { commit, batch: { tree, base, tests: [file] } };
const workflow = new URL("../../../../../.github/workflows/ci.yml", import.meta.url);

test("AC-147 quoted paths reach the test runner as one literal argument", () => {
  const file = `plugins/example/a "quote" and '$HOME'.test.mjs`;
  const tracked = new Set([file]);
  const request = { commit, batch: { tree, base, tests: [file] } };
  const { plan } = prePrRequest(request, { tree, tracked, baseExists: true });
  assert.deepEqual(plan.tests, [file]);
  const invoked = batchTestInvocation({ key: "node", directory: "." }, file, () => "", argv => argv);
  assert.equal(invoked.at(-1), "./" + file);
});

test("only the committed tree and tracked test file identities enter a cloud plan", () => {
  assert.deepEqual(prePrRequest(request, inputs).plan?.tests, [file]);
  assert.match(prePrRequest(request, { ...inputs, tree: commit }).problem, /exact Git tree/);
  assert.match(prePrRequest(request, { ...inputs, tracked: new Set() }).problem, /committed test files/);
});

test("a batch records text readers only when they are selected tests", () => {
  const checked = sourceReaders => prePrRequest({ ...request, batch: { ...request.batch, sourceReaders } }, inputs);
  assert.deepEqual(checked([file, file]).plan.sourceReaders, [file]);
  assert.match(checked(["plugins/example/unselected.test.mjs"]).problem, /selected test files/);
  const revert = { file: "plugins/example/implementation.mjs", test: file, case: "a named case" };
  const batch = { ...request.batch, reverts: [revert] };
  const plan = prePrRequest({ ...request, batch }, { ...inputs, tracked: new Set([file, revert.file]) }).plan;
  assert.deepEqual(plan.reverts, [revert]);
});

test("failure records cannot be parsed as selected files", () => {
  for (const row of [`FAIL: ${file}`, { file, outcome: "fail" }, "plugins/example/*.test.mjs"]) {
    assert.match(prePrRequest({ ...request, batch: { ...request.batch, tests: [row] } }, inputs).problem, /test files/);
  }
});

test("requests cannot override the environment's lane account", () => {
  assert.match(prePrRequest({ ...request, account: "missing-account" }, inputs).problem, /probed validation account/);
  assert.deepEqual(validationHostActor({ uid: 1234, gid: 1235 }), { uid: 1234, gid: 1235 });
  assert.notEqual(validationHostActor({ uid: 0, gid: 0 }).uid, 0);
});

test("batch processes inherit registry CA settings from the host runner", (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "batch-ca-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = path.join(directory, "private-ca");
  writeFileSync(source, "fixture certificate", { mode: 0o600 });
  const network = actorNetworkEnvironment({ NODE_EXTRA_CA_CERTS: source, UV_NATIVE_TLS: "true" }, path.join(directory, "actor"), { uid: 1234, gid: 1235 }, true);
  assert.notEqual(network.NODE_EXTRA_CA_CERTS, source);
  assert.equal(readFileSync(network.NODE_EXTRA_CA_CERTS, "utf8"), "fixture certificate");
  assert.equal(network.UV_NATIVE_TLS, "true");
});

test("Git upload-pack trust names the host checkout and isolated clone without a wildcard", (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "batch-trust-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const home = path.join(directory, "home");
  const source = path.join(directory, "source");
  const clone = path.join(directory, "clone");
  for (const folder of [home, source, clone]) mkdirSync(folder);
  const trusted = stageLaneGitTrust(home, source, clone);
  const config = readFileSync(path.join(home, ".gitconfig"), "utf8");
  assert.ok(config.startsWith("[safe]\n\tdirectory =\n"));
  for (const directory of [source, path.join(source, ".git"), clone, path.join(clone, ".git")]) {
    assert.ok(trusted.includes(directory));
    assert.ok(config.includes(JSON.stringify(directory)));
  }
  assert.ok(!config.includes("*"));
});

test("a pre-PR batch fetches a pinned release that its shallow host checkout lacks", (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "batch-origin-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const upstream = path.join(directory, "upstream");
  const checkout = path.join(directory, "host");
  const clone = path.join(directory, "batch");
  const home = path.join(directory, "home");
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  mkdirSync(home);
  git(directory, "init", "-q", "--initial-branch=main", upstream);
  const commit = subject => git(upstream, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", subject);
  commit("pinned release");
  const release = git(upstream, "rev-parse", "HEAD");
  commit("candidate");
  const head = git(upstream, "rev-parse", "HEAD");
  git(directory, "clone", "-q", "--depth=1", pathToFileURL(upstream).href, checkout);
  git(directory, "clone", "-q", "--no-hardlinks", "--no-checkout", checkout, clone);
  git(clone, "checkout", "-q", "--detach", head);
  assert.throws(() => git(clone, "rev-parse", "--verify", "--quiet", `${release}^{commit}`));
  stageLaneGit(home, checkout, clone);
  git(clone, "fetch", "-q", "--no-tags", "--depth=1", "origin", release);
  assert.equal(git(clone, "rev-parse", `${release}^{commit}`), release);
  assert.equal(git(clone, "rev-parse", "HEAD"), head);
});

function proofBaseCheckout(t) {
  const directory = realpathSync(mkdtempSync(path.join(os.tmpdir(), "batch-proof-base-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const upstream = path.join(directory, "upstream");
  const host = path.join(directory, "host");
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const snapshot = contents => {
    writeFileSync(path.join(upstream, "shelf.txt"), contents);
    git(upstream, "add", "shelf.txt");
    git(upstream, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", contents);
    return git(upstream, "rev-parse", "HEAD");
  };
  git(directory, "init", "-q", "--initial-branch=main", upstream);
  const batchBase = snapshot("batch base");
  const mutationBase = snapshot("mutation base");
  const head = snapshot("candidate");
  git(directory, "clone", "-q", "--single-branch", "--depth=1", pathToFileURL(upstream).href, host);
  git(host, "fetch", "-q", "--no-tags", "--depth=1", "origin", batchBase);
  assert.equal(git(host, "rev-parse", "FETCH_HEAD"), batchBase);
  assert.equal(git(host, "for-each-ref", "--points-at", batchBase), "");
  assert.throws(() => git(host, "cat-file", "-e", mutationBase + "^{commit}"));
  return { directory, git, host, head, batchBase, mutationBase };
}

test("lane setup transfers SHA-only proof bases and refuses a missing base", (t) => {
  const { directory, git, host, head, batchBase, mutationBase } = proofBaseCheckout(t);
  const checkout = path.join(directory, "lane");
  prepareValidationCheckout(host, checkout, head, [batchBase, mutationBase, batchBase]);
  for (const [sha, contents] of [[batchBase, "batch base"], [mutationBase, "mutation base"]]) {
    git(checkout, "cat-file", "-e", sha + "^{commit}");
    git(checkout, "restore", "--source=" + sha, "--", "shelf.txt");
    assert.equal(readFileSync(path.join(checkout, "shelf.txt"), "utf8"), contents);
  }
  assert.equal(git(host, "for-each-ref", "refs/vibe/proof-base"), "");
  assert.equal(git(host, "rev-parse", "HEAD"), head);
  const missing = "a".repeat(40);
  assert.throws(() => prepareValidationCheckout(host, path.join(directory, "missing"), head, [missing]),
    new RegExp(`CLOUD_PROOF_BASE_UNAVAILABLE: ${missing}: fetching the base in the parent checkout`));
});

test("host setup stages the bases declared by every lane before execution", (t) => {
  const { directory, git, host, head, batchBase, mutationBase } = proofBaseCheckout(t);
  const modules = cloudToolModules(["cloud-validation-host.mjs"], file => readFileSync(new URL(file, import.meta.url), "utf8"));
  const runner = path.join(host, ".git", "cloud-validation-host.mjs");
  for (const [file, source] of modules) writeFileSync(path.join(host, ".git", file), source);
  const plan = JSON.stringify({
    provider: "codex", commit: head, tree: git(host, "rev-parse", "HEAD^{tree}"),
    lanes: [
      { name: "batch", command: "node --version", proofBase: batchBase },
      { name: "mutation", command: "node --version", proofBase: mutationBase },
    ],
  });
  const linux = "data:text/javascript," + encodeURIComponent('Object.defineProperty(process, "platform", { value: "linux" })');
  const setup = spawnSync(process.execPath, ["--import", linux, runner, plan], {
    cwd: host, env: { ...process.env, TMPDIR: directory }, encoding: "utf8", timeout: 10_000,
  });
  assert.equal(setup.status, 0, setup.stderr);
  assert.match(setup.stdout, /CLOUD_HOST_SETUP_DONE {"lanes":0,"failed":\[\]}/);
  const key = createHash("sha256").update(plan).digest("hex").slice(0, 16);
  const checkout = path.join(directory, "vibe-validation-" + key, "checkout");
  for (const [sha, contents] of [[batchBase, "batch base"], [mutationBase, "mutation base"]]) {
    git(checkout, "restore", "--source=" + sha, "--", "shelf.txt");
    assert.equal(readFileSync(path.join(checkout, "shelf.txt"), "utf8"), contents);
  }
});

test("the batch actor fetches a missing pinned release without trusting an unrelated repository", (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "batch-release-actor-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  chmodSync(directory, 0o755);
  const source = path.join(directory, "release-source");
  const target = path.join(directory, "batch");
  const home = path.join(directory, "home");
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  mkdirSync(home);
  git(directory, "init", "-q", "--initial-branch=main", source);
  const commit = message => git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "-q", "--allow-empty", "-m", message);
  commit("release");
  const release = git(source, "rev-parse", "HEAD");
  commit("candidate");
  git(directory, "clone", "-q", "--depth=1", pathToFileURL(source).href, target);
  const actor = validationHostActor();
  stageLaneGit(home, target, target);
  assert.equal(git(target, "remote", "get-url", "origin"), path.join(target, ".git", "vibe-release-origin"));
  if (process.getuid() === 0) {
    ownTree(target, actor);
    ownTree(home, actor);
  }
  const env = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"), GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" };
  const fixture = new URL("../../../../../tools/shared/git-commit-fixture.mjs", import.meta.url).href;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e",
    `import { ensureGitCommit } from ${JSON.stringify(fixture)}; ensureGitCommit(process.cwd(), ${JSON.stringify(release)}); console.log(process.getuid());`],
  { ...actor, cwd: target, env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), String(actor.uid));
  const unrelated = spawnSync("git", ["-C", source, "status", "--short"], { ...actor, env, encoding: "utf8" });
  assert.notEqual(unrelated.status, 0);
  assert.match(unrelated.stderr, /dubious ownership/);
});

test("an ordinary lane's actor fetches an older commit from its checkout's origin", (t) => {
  const { directory, git, host, head, mutationBase } = proofBaseCheckout(t);
  const work = path.join(directory, "work");
  mkdirSync(work);
  const target = prepareLaneCheckout({ commit: head, lanes: [{ name: "vitest" }] }, host, work);
  assert.equal(git(target, "rev-parse", "HEAD"), head);
  const home = path.join(work, "home");
  const fetched = spawnSync("git", ["fetch", "-q", "--no-tags", "--depth=1", "origin", mutationBase], { cwd: target, encoding: "utf8",
    env: { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"), GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" } });
  assert.equal(fetched.status, 0, fetched.stderr);
  assert.equal(git(target, "rev-parse", "FETCH_HEAD"), mutationBase);
});

test("the Python CI job provides both installs and the Python version", () => {
  const ci = readFileSync(workflow, "utf8");
  assert.deepEqual(batchInstalls(ci, { job: "test" }), [
    { argv: ["uv", "sync", "--frozen", "--group", "dev"], directory: ".", env: { UV_PYTHON: "3.13" } },
    { argv: ["npm", "ci"], directory: "tools/vibe-closedloop-build", env: {} },
  ]);
});

test("edition preparation reads the published plugin and builder from the CI matrix", () => {
  assert.deepEqual(batchEdition(readFileSync(workflow, "utf8")), {
    job: "tools-ts", tool: "vibe-closedloop-build", dist: "plugins/vibe-closedloop", directory: "tools/vibe-closedloop-build",
  });
});

test("a selection over one shard budget fans out, keeps reverts with their tests, and verifies the edition once", async () => {
  const tests = Array.from({ length: 26 }, (_, index) => `plugins/sample/${index}.test.mjs`);
  const reverted = { file: "plugins/sample/runner.mjs", test: tests[10] };
  const plan = { commit, tree, base, tests, reverts: [reverted], edition: "verify" };
  const shards = partitionPrePrPlan(plan);
  assert.equal(shards.length, 4);
  assert.deepEqual(shards.flatMap(shard => shard.tests), tests);
  assert.deepEqual(shards.flatMap(shard => shard.reverts), [reverted]);
  assert.ok(shards.find(shard => shard.reverts.length).tests.includes(reverted.test));
  assert.deepEqual(shards.map(shard => shard.edition), ["verify", undefined, undefined, undefined]);
  assert.deepEqual(shards[0].tests, []);
  assert.ok(shards.every(shard => (shard.tests.length + shard.reverts.length) * 90 <= 18 * 60));
  let active = 0;
  let peak = 0;
  const result = await runPrePrShards(plan, Infinity, async shard => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return { passed: true, batch: { steps: shard.tests.map(file => ({ kind: "test", file, outcome: "pass" })) } };
  });
  assert.equal(peak, 2);
  assert.equal(result.passed, true);
  assert.deepEqual(result.batch.steps.map(step => step.file), tests);
});

test("a red shard stops later dispatches and keeps their unrun rows", async () => {
  const tests = Array.from({ length: 26 }, (_, index) => `plugins/sample/${index}.test.mjs`);
  const plan = { commit, tree, base, tests, reverts: [] };
  const visited = [];
  const result = await runPrePrShards(plan, 2, async shard => {
    visited.push(shard.shard.index);
    return { passed: false, batch: { steps: [{ kind: "fixture", outcome: "fail" }] } };
  });
  assert.deepEqual(visited, [0]);
  assert.equal(result.passed, false);
  assert.deepEqual(result.batch.steps.map(step => step.outcome), ["fail", "unrun", "unrun", "unrun"]);
});

test("a test failure preserves its assertion window within the batch receipt", () => {
  const result = batchTestResult("node", { exitCode: 1,
    stdoutTail: "not ok 1 - expected status\n  ---\n  error: Expected 200, received 500\n  ...\n# pass 0\n# fail 1",
  });
  assert.equal(result.outcome, "fail");
  assert.match(result.failureWindow, /Expected 200, received 500/);
});

test("timeouts leave unfinished tests without a failed test count", () => {
  assert.deepEqual(batchTestResult("node", { exitCode: 124, timeoutBudgetSeconds: 1, diagnosis: "ETIMEDOUT", stdoutTail: "not ok 1 - unfinished" }),
    { outcome: "timeout", counts: {}, firstError: "ETIMEDOUT" });
});

test("Vitest counts come from the lane's JSON report file", t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "batch-vitest-report-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const reportPath = path.join(directory, "report.json");
  const filename = "src/unit.test.ts";
  const run = batchTestInvocation({ key: "vitest", directory: "tools/example" }, "tools/example/" + filename,
    () => '{"scripts":{"test":"vitest run"}}', argv => {
      if (argv[1] === "list") return { exitCode: 0, stdoutTail: JSON.stringify([{ file: filename }]) };
      assert.ok(argv.includes("--outputFile=" + reportPath));
      writeFileSync(reportPath, '{"numPassedTests":21,"numFailedTests":0,"numPendingTests":2}');
      return { exitCode: 0, stdoutTail: '{"numPassedTests":1,"numFailedTests":0,"numPendingTests":0}' };
    }, reportPath);
  assert.deepEqual(batchTestResult("vitest", run), { outcome: "pass", counts: { passed: 21, failed: 0, skipped: 2 } });
  writeFileSync(reportPath, '{"numPassedTests":21');
  assert.deepEqual(batchTestResult("vitest", run),
    { outcome: "unparsable", firstError: "Could not parse Vitest JSON from the report file." });
});

test("Vitest falls back to stdout when the report file is missing", t => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "batch-vitest-missing-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const result = batchTestResult("vitest", {
    exitCode: 0, reportPath: path.join(directory, "report.json"),
    stdoutTail: '{"numPassedTests":3,"numFailedTests":0,"numPendingTests":1}',
  });
  assert.deepEqual(result, { outcome: "pass", counts: { passed: 3, failed: 0, skipped: 1 } });
});

test("Vitest reports a truncated stdout tail as unparsable", () => {
  assert.deepEqual(batchTestResult("vitest", { exitCode: 0, stdoutTail: '"numFailedTests":0,"numPendingTests":0}' }),
    { outcome: "unparsable", firstError: "Could not parse Vitest JSON from stdout." });
});

test("a Vitest filter that collects another file never runs the package suite", () => {
  const calls = [];
  const result = batchTestInvocation({ key: "vitest", directory: "tools/example" }, "tools/example/src/unit.test.ts",
    () => '{"scripts":{"test":"vitest run"}}', argv => {
      calls.push(argv);
      return { exitCode: 0, stdoutTail: JSON.stringify([{ file: "src/unit.test.ts" }, { file: "src/other.test.ts" }]) };
    });
  assert.equal(result.exitCode, 78);
  assert.equal(batchTestResult("vitest", result).outcome, "setup-error");
  assert.deepEqual(calls.map(argv => argv[1]), ["list"]);
});

test("the Vitest JSON flag cannot overwrite the selected test in the checkout", t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "batch-vitest-list-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const filename = "src/unit.test.ts";
  mkdirSync(path.join(root, "src"));
  const source = "export {};\n";
  writeFileSync(path.join(root, filename), source);
  const calls = [];
  const result = batchTestInvocation({ key: "vitest", directory: "tools/example" }, "tools/example/" + filename,
    () => '{"scripts":{"test":"vitest run"}}', argv => {
      calls.push(argv);
      if (argv[1] === "run") return { exitCode: 0 };
      const json = JSON.stringify([{ file: path.join(root, filename) }]);
      const destination = argv[argv.indexOf("--json") + 1];
      if (destination && !destination.startsWith("-")) {
        writeFileSync(path.join(root, destination), json);
        return { exitCode: 0, stdoutTail: "" };
      }
      return { exitCode: 0, stdoutTail: json };
    });
  assert.deepEqual(calls.map(argv => argv[1]), ["list", "run"]);
  assert.equal(result.exitCode, 0);
  assert.equal(readFileSync(path.join(root, filename), "utf8"), source);
});

test("a benchmark package's broad npm test script is never invoked", () => {
  const route = { key: "benchmark", directory: "tools/vibe-bench" };
  const selected = "tools/vibe-bench/src/example.test.ts";
  const args = batchTestInvocation(route, selected, () => assert.fail("package script must not be read"), argv => argv);
  assert.deepEqual(args, ["node", "--experimental-strip-types", "--test", "--test-reporter=tap", "./src/example.test.ts"]);
});

test("a criterion restores just its path after a real failure or a runner error", () => {
  const calls = [];
  const git = args => calls.push(args);
  const pair = { file: "src/fix.mjs", test: file };
  assert.deepEqual(criterionRevert(pair, base.commit, commit, git, () => ({ outcome: "fail", firstError: "assertion failed" })),
    { outcome: "expected-failure", firstError: "assertion failed" });
  assert.throws(() => criterionRevert(pair, base.commit, commit, git, () => { throw new Error("runner failed"); }), /runner failed/);
  const restore = sha => ["restore", "--source=" + sha, "--worktree", "--", pair.file];
  assert.deepEqual(calls, [restore(base.commit), restore(commit), restore(base.commit), restore(commit)]);
});

/** A repository that a batch can run in: the committed CI workflow and an instruction count that never grows. */
function batchRepository(t) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pre-pr-batch-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const git = (...argv) => execFileSync("git", argv, { cwd: directory, encoding: "utf8" }).trim();
  const write = (name, text) => {
    mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    writeFileSync(path.join(directory, name), text);
  };
  git("init", "--quiet");
  git("config", "user.email", "fixture@example.test");
  git("config", "user.name", "Fixture");
  write(".github/workflows/ci.yml", readFileSync(workflow));
  write("plugins/vibe/skills/fleet-orchestrator/scripts/instruction-words.mjs", 'console.log("added 0 removed 1 net -1");\n');
  return { directory, git, write };
}

test("the batch uses normal fixture permissions, scopes Git trust and returns counts", (t) => {
  const { git, write } = batchRepository(t);
  write(file, `
    import test from "node:test";
    import assert from "node:assert/strict";
    import { execFileSync } from "node:child_process";
    import { statSync, writeFileSync, unlinkSync } from "node:fs";
    test("receives the batch actor's permissions and Git trust", () => {
      const fixture = "mode-fixture";
      writeFileSync(fixture, "content");
      try { assert.equal(statSync(fixture).mode & 0o777, 0o644); } finally { unlinkSync(fixture); }
      const trusted = execFileSync("git", ["config", "--get-all", "safe.directory"], { encoding: "utf8" });
      assert.equal(trusted.trim().split("\\n").at(-1), process.cwd());
    });
  `);
  git("add", ".");
  git("commit", "--quiet", "-m", "initial fixture");
  const parent = git("rev-parse", "HEAD");
  git("commit", "--quiet", "--allow-empty", "-m", "candidate fixture");
  const previous = process.umask(0o077);
  try {
    const report = runPrePrBatch({
      commit: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}"),
      base: { release: "1.0.0", commit: parent }, tests: [file], reverts: [],
    }, git("rev-parse", "--show-toplevel"));
    assert.deepEqual(report.steps.map(step => [step.kind, step.outcome]), [
      ["checkout", "pass"], ["test", "pass"], ["instruction-words", "pass"], ["restoration", "pass"],
    ], JSON.stringify(report.steps));
    assert.deepEqual(report.steps[1].counts, { passed: 1, failed: 0, skipped: 0 });
    assert.equal(process.umask(), 0o077);
  } finally { process.umask(previous); }
});

test("manifest tests use their own committed installs and unknown CI routes name the file", () => {
  const ci = readFileSync(workflow, "utf8");
  const testFiles = ["tools/plugin-manifests/src/demo.test.ts", "tools/unlisted/src/demo.test.ts"];
  const resolve = file => prePrRequest({ ...request, batch: { ...request.batch, tests: [file] } },
    { ...inputs, ci, tracked: new Set(testFiles) });
  assert.ok(resolve(testFiles[0]).plan);
  assert.match(resolve(testFiles[1]).problem, /tools\/unlisted\/src\/demo\.test\.ts/);
});

test("a failed fixture release fetch is reported as unrun with its Git error", () => {
  const result = batchTestResult("vitest", { exitCode: 1, stderrTail: `Error: test-release-fetch-failed:${commit}:fatal: could not read from remote repository` });
  assert.equal(result.outcome, "unrun");
  assert.match(result.firstError, /fatal: could not read from remote repository/);
});

test("ISS-16226 AC-147 keeps Codex turns small and preserves the baseline with its reverts", () => {
  const tests = Array.from({ length: 7 }, (_, i) => `plugins/example/check-${i}.test.mjs`);
  const reverts = [{ file: "plugins/example/implementation.mjs", test: tests[0], case: "the regression" }];
  const plan = { commit, tree, base, tests, reverts, edition: "verify", sourceReaders: [tests[0]] };
  const parts = partitionPrePrPlan(plan, "codex");
  assert.equal(parts[0].edition, "verify");
  assert.deepEqual(parts[0].tests, []);
  assert.deepEqual(parts.flatMap(part => part.tests), tests);
  assert.deepEqual(parts.flatMap(part => part.sourceReaders), [tests[0]]);
  assert.ok(parts.every(part => (part.tests.length + part.reverts.length) * 90 <= 360));
  assert.deepEqual(parts.find(part => part.tests.includes(tests[0])).reverts, reverts);
  assert.match(codexBatchLimit({ ...parts[1], reverts: Array(5).fill(reverts[0]) }), /exceed the Codex turn budget/);
});

test("collecting shards also reads finished parts after an unfinished part", async () => {
  const tests = Array.from({ length: 26 }, (_, index) => `plugins/sample/${index}.test.mjs`);
  const plan = { commit, tree, base, tests, reverts: [] };
  const result = await runPrePrShards(plan, 2, async shard => shard.shard.index === 1
    ? { passed: false, firstError: "launcher stopped before dispatch" }
    : { passed: true, batch: { steps: [{ kind: "fixture", outcome: "pass" }] } }, { collect: true });
  assert.deepEqual(result.batch.steps.map(step => step.outcome), ["pass", "unrun", "pass", "pass"]);
});

test("a 22-shard plan runs enough shards together for the last one to start inside the launch window", async () => {
  const tests = Array.from({ length: 252 }, (_, index) => `plugins/sample/${index}.test.mjs`);
  const plan = { commit, tree, base, tests, reverts: [] };
  const shards = partitionPrePrPlan(plan).length;
  assert.equal(shards, 22);
  const minutes = 100;
  const settle = async (poolSize) => {
    const clock = { now: 0, waiting: [] };
    const notices = [];
    const run = runPrePrShards(plan, poolSize, () => new Promise(done => clock.waiting.push(done)),
      { timeoutMs: minutes * 60_000, now: () => clock.now, notice: line => notices.push(line) });
    for (let round = 0; round < shards; round++) {
      await new Promise(setImmediate);
      if (!clock.waiting.length) break;
      clock.now += 18 * 60_000;
      for (const done of clock.waiting.splice(0)) done({ passed: true, batch: { steps: [{ kind: "fixture", outcome: "pass" }] } });
    }
    return { result: await run, notices };
  };
  const open = await settle(Infinity);
  assert.equal(open.result.passed, true, JSON.stringify(open.result.batch.steps));
  assert.deepEqual(open.notices, []);
  const capped = await settle(3);
  assert.equal(capped.result.passed, false);
  assert.match(capped.notices[0], /^22 shards at 2 in parallel may not all start within the 100 minute launch window; 4 in parallel would/);
});

test("a batch type-checks and rebuilds each changed TypeScript package and no unchanged one", t => {
  const { git, write } = batchRepository(t);
  write(".gitignore", "node_modules\n");
  write(file, 'import test from "node:test";\ntest("passes", () => {});\n');
  const bundle = "plugins/vibe/skills/vibe/scripts/dist/one.mjs";
  write(bundle, "built 1\n");
  for (const name of ["vibe-workers", "design-inventory"]) {
    write(`tools/${name}/package.json`, JSON.stringify({ name, version: "1.0.0", scripts: { typecheck: "node typecheck.cjs", build: "node build.cjs" } }));
    write(`tools/${name}/package-lock.json`, JSON.stringify({ name, version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name, version: "1.0.0" } } }));
    write(`tools/${name}/typecheck.cjs`, "");
    write(`tools/${name}/build.cjs`, `require("node:fs").writeFileSync("../../${bundle}", "built 1\\n");\n`);
  }
  git("add", ".");
  git("commit", "--quiet", "-m", "base fixture");
  const parent = git("rev-parse", "HEAD");
  const packageSteps = () => runPrePrBatch({ commit: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}"),
    base: { release: "1.0.0", commit: parent }, tests: [file], reverts: [] }, git("rev-parse", "--show-toplevel"))
    .steps.filter(step => step.kind === "package-check").map(step => [step.package, step.script, step.outcome, step.firstError]);
  write("tools/vibe-workers/typecheck.cjs", 'console.log("src/qa-impact-parser.ts(135,7): error TS2345: Argument of type string"); process.exit(2);\n');
  git("commit", "--quiet", "-am", "a type error");
  assert.deepEqual(packageSteps(), [
    ["tools/vibe-workers", "typecheck", "fail", "src/qa-impact-parser.ts(135,7): error TS2345: Argument of type string"],
    ["tools/vibe-workers", "build", "pass", undefined],
  ]);
  write("tools/vibe-workers/typecheck.cjs", "");
  write("tools/vibe-workers/build.cjs", `require("node:fs").writeFileSync("../../${bundle}", "built 2\\n");\n`);
  git("commit", "--quiet", "-am", "a stale bundle");
  assert.deepEqual(packageSteps(), [
    ["tools/vibe-workers", "typecheck", "pass", undefined],
    ["tools/vibe-workers", "build", "drift", "the committed build differs from npm run build in tools/vibe-workers"],
  ]);
  assert.equal(git("status", "--porcelain"), "", "the rebuilt bundle is put back");
});

test("ISS-16226 AC-102: a batch record survives publication with a case title that looks like a secret", (t) => {
  const { directory, git, write } = batchRepository(t);
  const target = "plugins/example/shelf.mjs";
  const titles = ["keeps the auth token: shelf", "finds the authoring row"];
  write(target, "export const kept = false;\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "base fixture");
  const parent = git("rev-parse", "HEAD");
  write(target, "export const kept = true;\n");
  write(file, `import assert from "node:assert/strict";\nimport test from "node:test";\nimport { kept } from "./shelf.mjs";\n` +
    titles.map(title => `test(${JSON.stringify(title)}, () => assert.equal(kept, true));\n`).join(""));
  git("add", ".");
  git("commit", "--quiet", "-m", "candidate fixture");
  const reverts = titles.map(title => ({ file: target, test: file, case: title }));
  const plan = { commit: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}"), base: { release: "1.0.0", commit: parent }, tests: [file], reverts };
  const script = new URL("./cloud-pre-pr-batch.mjs", import.meta.url).pathname;
  const run = spawnSync(process.execPath, [script, encodePrePrPlan(plan)], { cwd: git("rev-parse", "--show-toplevel") });
  assert.equal(run.status, 0, run.stderr.toString() + run.stdout);
  const stdout = path.join(directory, "0.stdout");
  writeFileSync(stdout, run.stdout);
  const source = { file: stdout, bytes: run.stdout.length, sha256: createHash("sha256").update(run.stdout).digest("hex") };
  const retained = { lane0: { stdout: retainPrivateStream(source, { markers: [BATCH_MARKER] }) } };
  const [{ streamAttachments }] = materializePrivateStreams(path.join(directory, "returned"), [{ privateStreams: { stdout: source } }], retained);
  assert.match(readFileSync(streamAttachments.stdout.file, "utf8"), /auth token: ?<redacted>/);
  const receipt = readPrePrReceipt(streamAttachments.stdout, plan);
  assert.deepEqual(receipt?.steps.filter(step => step.kind === "revert").map(step => [step.case, step.outcome]),
    titles.map(title => [title, "expected-failure"]));
  assert.equal(readPrePrReceipt(streamAttachments.stdout, { ...plan, reverts: [{ ...reverts[0], case: "another auth token: shelf" }, reverts[1]] }), null,
    "a redacted title is credited to its own case only");
});
