import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir as osTmpDir } from "node:os";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { git, gitEnv, makeCheckout, makeHome } from "../../../../vibe/skills/vibe/scripts/test-fixtures.mjs";
import { actorNetworkEnvironment, canonicalGitTimestamp, cloudHostEnvironment, copyLegacyResult, laneGroupSpawn, pinnedPnpmVersion, probeCloudHostRuntime, runLaneGroup, prepareHostChromium, reserveCloudPorts, runCloudHostPlan, hostFailureLine, hostLanesLine, hostPhaseLanes, hostResultLines, hostTimeLine, mergeHostPhases, runHostReporter, validationHostActor, writeHostRunFiles } from "./cloud-validation-host.mjs";
import { installPnpmHelpFixture } from "./pnpm-help-test-fixture.mjs";
import { readHostPlan } from "./cloud-outcome-test-fixture.mjs";
import { cloudToolModules } from "./cloud-tool-modules.mjs";
import { runningProcesses } from "./process-group.mjs";
import { unreapedGroup } from "../../../skills/vibe/scripts/process-gone-test-support.mjs";

installPnpmHelpFixture();

const PASS = { exitCode: 0, stdoutTail: "ok", stderrTail: "", diagnosis: "" };
const FAIL = { exitCode: 1, stdoutTail: "", stderrTail: "fixture failure", diagnosis: "fixture failure" };

test("pinned cloud setup uses direct commands without shell control operators", async () => {
  const { portableHostInstruction, outcomeInstruction } = await import("./cloud-outcome-instruction.mjs");
  const { cloudHostInstruction } = await import("./cloud-validation-environment.mjs");
  const commit = "a".repeat(40);
  const digest = "f".repeat(64);
  const key = "b".repeat(64);
  const tool = { commit, ref: "refs/heads/main" };
  const request = { commit, repository: "example/widgets", provider: "claude" };
  const lanes = ["check", "lint"].map(name => ({ name, command: "node --version" }));
  const brief = portableHostInstruction(request, lanes, undefined, undefined, { key,
    host: { ...tool, sha256: digest, files: ["cloud-validation-host.mjs"], recoverInterrupted: true } });
  const managed = cloudHostInstruction({ tool, affected: [], recoverInterrupted: true }, { key, commit, lanes });
  const reporter = outcomeInstruction(request, lanes, key, null, null, false, commit);
  const host = "/tmp/vibe-validation-host-" + key.slice(0, 16) + "/cloud-validation-host.mjs";
  assert.match(brief, new RegExp(`from verified tooling commit ${commit}`));
  for (const plan of [brief, managed]) {
    assert.deepEqual(readHostPlan(plan).lanes.map(({ name }) => name), ["check", "lint"]);
    const setup = plan.slice(plan.indexOf("- lint: node --version\n") + "- lint: node --version\n".length,
      plan.indexOf(`node ${host} --plan`)).trim();
    const commands = setup.replace(/'[^']*'/g, "''").split("\n");
    assert.equal(commands.length, 2, setup);
    for (const command of commands) assert.match(command, /^node -e ''(?: [^\s|&;<>()`$]+)+$/, command);
    assert.match(setup, /fetch.*merge-base.*writeFileSync/);
  }
  const install = reporter.split("\n\n").find((_, i, parts) => parts[i - 1] === "Install the shipped machine reporter:");
  assert.match(install?.replace(/'[^']*'/g, "''"), /^node -e ''(?: [^\s|&;<>()`$]+)+$/);
  assert.ok(brief.includes(digest));
  assert.match(install, /SHA-256 differs/);
});

test("a lane's result file is copied into a new folder and over a committed file, and never through a link", (t) => {
  const { root, cleanup } = makeHome("vibe-legacy-result-");
  t.after(cleanup);
  const [checkout, target, outside] = ["checkout", "target", "outside"].map(name => path.join(root, name));
  for (const folder of [checkout, path.join(target, "results/new"), path.join(target, "linked/new"), outside]) mkdirSync(folder, { recursive: true });
  const copy = file => copyLegacyResult({ checkout, target, file, actor: {} });
  const result = JSON.stringify({ passed: 1 });
  for (const file of ["results/new/docker.json", "committed.json", "link.json", "linked/new/docker.json"]) writeFileSync(path.join(target, file), result);
  copy("results/new/docker.json");
  assert.equal(readFileSync(path.join(checkout, "results/new/docker.json"), "utf8"), result);
  writeFileSync(path.join(checkout, "committed.json"), "{}");
  copy("committed.json");
  assert.equal(readFileSync(path.join(checkout, "committed.json"), "utf8"), result);
  writeFileSync(path.join(outside, "private.json"), "{}");
  symlinkSync(path.join(outside, "private.json"), path.join(checkout, "link.json"));
  copy("link.json");
  assert.equal(readFileSync(path.join(outside, "private.json"), "utf8"), "{}");
  symlinkSync(outside, path.join(checkout, "linked"));
  assert.throws(() => copy("linked/new/docker.json"), /leaves its checkout/);
  assert.deepEqual(readdirSync(outside), ["private.json"]);
});

test("durations split a lane set over the background limit into ordered bounded calls", async () => {
  const { hostLaneBatches } = await import("./cloud-host-lifecycle.mjs");
  const { cloudHostCommands } = await import("./cloud-validation-environment.mjs");
  const lanes = ["setup", "api", "integration", "compatibility", "typecheck", "lint"].map((name, index) =>
    ({ name, command: "node --version", prerequisite: index === 0 }));
  const batches = hostLaneBatches(lanes, { api: 1100, integration: 1000, compatibility: 160, typecheck: 170 });
  assert.deepEqual(batches, [[1], [2, 3], [4], [5]]);
  const brief = cloudHostCommands(".git/test-host.mjs", { lanes, batches }, []);
  assert.match(brief, /node \.git\/test-host\.mjs lanes-0\nnode \.git\/test-host\.mjs lanes-1/);
  assert.match(brief, /node \.git\/test-host\.mjs report\b/);
  assert.match(brief, /report-interrupted/);
});

test("the batch shares a deadline and skips lanes that have no execution budget left", (t) => {
  let now = 100;
  const timeouts = [];
  const lanes = ["api", "lint"].map(name => ({ name, command: "node --version" }));
  const results = runCloudHostPlan({ ...fixture(t), lanes, uid: 1000, gid: 1000, now: () => now, deadline: 1000,
    run(_binary, _args, options) {
      timeouts.push(options.timeout);
      now += 900;
      return PASS;
    },
  });
  assert.deepEqual(timeouts, [900]);
  assert.equal(results[0].exitCode, 0);
  assert.equal(results[1].exitCode, null);
  assert.match(results[1].notRun, /batch reached its execution budget/);
});

test("an interrupted ordinary batch preserves its published checkpoint and leaves unrun lanes incomplete", async (t) => {
  const { hostLaneProgress, readHostLaneProgress, recordManagedLaneStart, recordManagedLaneEnd, interruptedManagedLanes } =
    await import("./cloud-host-lifecycle.mjs");
  const { directory } = fixture(t);
  const key = "a".repeat(64);
  const lanes = ["api", "integration", "lint"].map(name => ({ name }));
  recordManagedLaneStart(directory, "api");
  const completed = { name: "api", exitCode: 0, seconds: 661 };
  recordManagedLaneEnd(directory, completed);
  recordManagedLaneStart(directory, "integration");
  const record = hostLaneProgress(key, 0, completed);
  assert.deepEqual(readHostLaneProgress(record + "\n" + record, key, lanes), [completed]);
  assert.deepEqual(readHostLaneProgress(record, "b".repeat(64), lanes), []);
  assert.deepEqual(interruptedManagedLanes(directory, lanes, []).map(({ name, exitCode, notRun }) => [name, exitCode, Boolean(notRun)]),
    [["api", 0, false], ["integration", null, true], ["lint", null, true]]);
});

test("an unreaped managed runner allows an interrupted report", async (t) => {
  const { claimInterruptedReport, claimManagedPhase } = await import("./cloud-host-lifecycle.mjs");
  const { directory } = fixture(t);
  const runner = path.join(directory, "runner");
  claimManagedPhase(runner, "lanes", process.pid);
  assert.throws(() => claimInterruptedReport(runner), /may still be running/);
  const zombie = await unreapedGroup();
  t.after(zombie.release);
  writeFileSync(`${runner}.lanes.started`, JSON.stringify({ pid: zombie.pid }));
  claimInterruptedReport(runner);
  assert.equal(existsSync(`${runner}.report-interrupted.started`), true);
});

test("the runner CLI saves each batch and publishes completed lanes after a later batch stops", async (t) => {
  const { decodeOutcomes, readOutcomeReport } = await import("./cloud-outcome-artifact.mjs");
  const { reporterFiles } = await import("./cloud-outcome-instruction.mjs");
  const f = makeHome("vibe-cli-batches-");
  t.after(f.cleanup);
  const repository = "example/widgets";
  const { worktree, env } = reporterCheckout(f, repository);
  env.TMPDIR = path.join(realpathSync(f.root), "cloud-tmp");
  mkdirSync(env.TMPDIR);
  const runner = path.join(worktree, ".git", "cloud-validation-host.mjs");
  for (const [name, source] of cloudToolModules(["cloud-validation-host.mjs"], file => readFileSync(new URL(file, import.meta.url), "utf8"))) {
    writeFileSync(path.join(worktree, ".git", name), source);
  }
  const reporterRoot = path.join(worktree, "tools", "lib", "vibe", "scripts");
  mkdirSync(reporterRoot, { recursive: true });
  const modules = reporterFiles();
  for (const name of modules) writeFileSync(path.join(reporterRoot, name), readFileSync(new URL(name, import.meta.url)));
  writeFileSync(path.join(worktree, "interrupted.mjs"), `console.log("FAIL preserves the test name\\nAssertionError: first partial failure\\nFAIL a second test\\nTypeError: second partial failure"); console.error("test failure detail"); await new Promise(resolve => setTimeout(resolve, 2500));`);
  git(worktree, ["add", "tools", "interrupted.mjs"], f.home);
  git(worktree, ["commit", "-m", "fixture reporter"], f.home);
  const commit = git(worktree, ["rev-parse", "HEAD"], f.home), key = "b".repeat(64);
  const lanes = [{ name: "api", command: "node --version" }, { name: "integration", command: "node interrupted.mjs" }];
  const plan = { commit, lanes, batches: [[0], [1]], batchKey: key,
    reporter: { tool: commit, root: "tools", files: modules, key, repository, probe: -1, frozen: [] } };
  const directory = path.join(env.TMPDIR, "vibe-validation-" + createHash("sha256").update(JSON.stringify(plan)).digest("hex").slice(0, 16));
  const linux = "data:text/javascript," + encodeURIComponent('Object.defineProperty(process, "platform", { value: "linux" })');
  const call = (phase) => spawnSync(process.execPath, ["--import", linux, runner, phase], { cwd: worktree, env, encoding: "utf8" });
  const ok = (phase) => {
    const result = call(phase);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  ok(JSON.stringify(plan));
  assert.match(call("lanes-1").stderr, /wait for the previous host phase/);
  assert.match(ok("lanes-0"), /CLOUD_HOST_LANE_FINISHED [a-f0-9]{64} 0 0 \d+/);
  assert.match(call("lanes-0").stderr, /already started/);
  assert.equal(readFileSync(runner + ".lanes-0.exit", "utf8"), "0\n");
  // Kill only the fixture runner while the finite fixture lane is still executing.
  const active = spawn(process.execPath, ["--import", linux, runner, "lanes-1"], { cwd: worktree, env, stdio: "ignore" });
  const stopped = new Promise(resolve => active.once("exit", resolve));
  try {
    const manifest = path.join(directory, "lane-integration.started");
    const deadline = Date.now() + 8000;
    let output;
    while (Date.now() < deadline && active.exitCode === null) {
      if (existsSync(manifest)) {
        const record = readFileSync(manifest, "utf8");
        const streams = record && JSON.parse(record).streamFiles;
        if (streams && existsSync(streams.stdout) && existsSync(streams.stderr) && readFileSync(streams.stderr, "utf8")) {
          assert.match(streams.stdout, /\.out$/);
          output = readFileSync(streams.stdout, "utf8");
          break;
        }
      }
      await delay(20);
    }
    assert.equal(active.exitCode, null, "the output is readable before the lane exits");
    assert.match(output, /FAIL preserves the test name/);
    assert.equal(existsSync(runner + ".lanes-1.exit"), false);
  } finally {
    active.kill("SIGKILL");
    await stopped;
  }
  assert.match(call("report").stderr, /wait for every lane batch/);
  const published = ok("report-interrupted");
  const encoded = /^VIBE_OUTCOMES_V1 (\S+)(?: |$)/m.exec(published);
  assert.ok(encoded, published);
  const outcome = decodeOutcomes(encoded[1], { key, commit, repository, names: lanes.map(({ name }) => name), probe: -1 });
  assert.deepEqual(outcome.lanes.map(({ exitCode }) => exitCode), [0, null]);
  const diagnostics = / VIBE_VALIDATION_FAILURES (\S+)/.exec(published);
  assert.ok(diagnostics, published);
  assert.match(Buffer.from(diagnostics[1], "base64url").toString("utf8"), /FAIL preserves the test name/);
  const recovered = readOutcomeReport(published, {}, { key, commit, repository, names: lanes.map(({ name }) => name), probe: -1 }).testFailures.lane1;
  assert.deepEqual(recovered, { failed: 2, total: null, partial: true, truncated: false, failures: [
    { test: "preserves the test name", error: "AssertionError: first partial failure" },
    { test: "a second test", error: "TypeError: second partial failure" },
  ] });
  const record = /^CLOUD_HOST_LANES (\{.*\})$/m.exec(published);
  assert.ok(record);
  const { directory: saved, count } = JSON.parse(record[1]);
  t.after(() => rmSync(saved, { recursive: true, force: true }));
  assert.equal(count, 2);
  const result = (index) => JSON.parse(readFileSync(path.join(saved, index + ".json"), "utf8"));
  assert.equal(result(0).exitCode, 0);
  assert.equal(result(1).exitCode, null);
  assert.match(result(1).notRun, /killed or interrupted/);
  assert.match(result(1).stdoutTail, /FAIL preserves the test name/);
  assert.match(result(1).stderrTail, /test failure detail/);
  assert.ok(Number.isInteger(result(1).seconds));
  assert.match(Buffer.from(diagnostics[1], "base64url").toString("utf8"), /Elapsed: at least \d+ s/);
  assert.match(readFileSync(path.join(saved, "1.stdout"), "utf8"), /FAIL preserves the test name/);
  assert.match(readFileSync(path.join(saved, "1.stderr"), "utf8"), /test failure detail/);
});

test("ISS-14023 names the rejected Turbo descendant instead of the working launcher", t => {
  const f = fixture(t);
  const child = path.join(f.checkout, "nested-runtime");
  const mach = Buffer.alloc(32);
  mach.writeUInt32BE(0xfeedfacf);
  writeFileSync(child, mach, { mode: 0o755 });
  const trace = `55 execve("${child}", ["nested-runtime", "private argument"], 0x0) = -1 ENOEXEC (Exec format error)\n`;
  const [result] = runCloudHostPlan({ ...f, lanes: [{ name: "test:lint", command: "pnpm test:lint" }],
    provisioned: true, run: () => ({ ...FAIL, stderrTail: "Exec format error", execTrace: trace }) });
  assert.match(result.diagnosis, /rejected executable.*nested-runtime.*Mach-O/);
  assert.doesNotMatch(result.diagnosis, /private argument/);
});

test("ISS-14023 portable setup and tests carry the same non-root identity", t => {
  const f = fixture(t);
  const calls = [];
  const [outcome] = runCloudHostPlan({ ...f, uid: 0, gid: 0, lanes: [{ name: "python", command: "uv run pytest" }],
    install: "uv sync --frozen", provision: () => {}, environment: { PATH: "/usr/bin", TEST_SECRET: "private" },
    run(command, args, options) { calls.push({ command, args, uid: options.uid, gid: options.gid, env: options.env }); return PASS; } });
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(calls.map(({ command, args }) => [command, args]), [["sh", ["-ec", "uv sync --frozen"]], ["uv", ["run", "pytest"]]]);
  assert.ok(calls.every(call => call.uid === 65534 && call.gid === 65534 && call.env.TEST_SECRET === undefined));
});

/** Reporters verify the literal GitHub URL locally without inheriting hosted runner rewrites. */
function reporterCheckout(fixture, repository) {
  const worktree = path.join(fixture.root, "checkout");
  const { origin } = makeCheckout({ ...fixture, checkout: worktree, remoteUrl: "https://github.com/" + repository });
  git(worktree, ["config", "--local", "--unset", `url.${origin}.insteadOf`], fixture.home);
  const env = { ...gitEnv(fixture.home), GIT_CONFIG_GLOBAL: path.join(fixture.home, ".gitconfig"),
    GIT_CONFIG_COUNT: "0", CLAUDE_CODE_REMOTE: "true" };
  delete env.GIT_CONFIG_PARAMETERS;
  return { worktree, env };
}

test("ISS-14023 ENOEXEC retains the host platform and candidate executable formats before checkout cleanup", t => {
  const f = fixture(t);
  const bin = path.join(f.checkout, "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  const bad = path.join(bin, "pnpm");
  writeFileSync(bad, "missing interpreter marker", { mode: 0o755 });
  const mach = Buffer.alloc(32);
  mach.writeUInt32BE(0xfeedfacf);
  writeFileSync(path.join(bin, "turbo"), mach, { mode: 0o755 });
  const pe = Buffer.alloc(68);
  pe.writeUInt16BE(0x4d5a);
  pe.writeUInt32LE(64, 60);
  pe.writeUInt32BE(0x50450000, 64);
  writeFileSync(path.join(bin, "node"), pe, { mode: 0o755 });
  const [result] = runCloudHostPlan({ ...f, lanes: [{ name: "test:lint", command: "pnpm test:lint" }],
    provisioned: true, environment: { PATH: bin }, run: () => ({ ...FAIL, stderrTail: "probe: Exec format error (os error 8)" }) });
  assert.match(result.diagnosis, /CLOUD_EXEC_FORMAT.*pnpm.*unrecognized executable format/);
  assert.ok(result.diagnosis.includes(`${process.platform}/${process.arch}`));
  assert.match(result.diagnosis, /turbo: Mach-O/);
  assert.match(result.diagnosis, /node: Windows PE/);
  if (process.platform === "linux") assert.equal(result.diagnosis.match(/operating system differs from lane host/g)?.length, 2);
});

test("ISS-14023 managed ENOEXEC detection survives verbose private output and a chunk boundary", t => {
  const host = fixture(t);
  writeFileSync(path.join(host.checkout, "emit.cjs"), `const fs = require("node:fs");
fs.writeSync(2, " ".repeat(65531) + "Exec format error (os error 8)\\n");
fs.writeSync(2, "FAIL unrelated fixture postamble\\n".repeat(400));
process.exitCode = 17;
`);
  const [outcome] = runCloudHostPlan({ ...host, lanes: [{ name: "verbose", command: "node emit.cjs" }] });
  assert.equal(outcome.exitCode, 17);
  assert.doesNotMatch(outcome.stderrTail, /Exec format error/, "the marker is absent from the original last 4 KiB");
  assert.match(outcome.diagnosis, /^CLOUD_EXEC_FORMAT:/);
  assert.match(readFileSync(outcome.streamFiles.stderr, "utf8"), /CLOUD_EXEC_FORMAT:/);
});

test("an untraced foreign executable is retried once and named without exposing traced arguments", t => {
  const f = fixture(t);
  const binary = path.join(f.checkout, "foreign.exe");
  const pe = Buffer.alloc(68);
  pe.write("MZ");
  pe.writeUInt32LE(64, 60);
  pe.write("PE\0\0", 64);
  writeFileSync(binary, pe, { mode: 0o755 });
  writeFileSync(path.join(f.checkout, "run.cjs"), `
const { spawnSync } = require("node:child_process");
require("node:fs").appendFileSync("attempts", "run\\n");
const child = spawnSync("./foreign.exe", ["private-trace-argument"]);
if (!child.error && child.status === 0) process.exit(0);
console.error("Exec format error:", child.error?.message || "shell fallback");
process.exit(17);
`);
  const tracer = path.join(f.checkout, "fixture-strace");
  writeFileSync(tracer, `#!/bin/sh
while [ "$1" != -- ]; do
  if [ "$1" = -o ]; then trace=$2; shift; fi
  shift
done
shift
"$@"
status=$?
if [ -n "$trace" ]; then
  printf '55 execve("%s/foreign.exe", ["foreign.exe", "private-trace-argument"], 0x0) = -1 ENOEXEC (Exec format error)\\n' "$PWD" >"$trace"
fi
exit "$status"
`, { mode: 0o755 });
  const traceExecutable = process.platform === "linux" && existsSync("/usr/bin/strace") ? "/usr/bin/strace" : tracer;
  const [lane] = runCloudHostPlan({ ...f, traceExecutable, lanes: [{ name: "fixture", command: "node run.cjs" }] });
  assert.equal(lane.exitCode, 17);
  assert.equal(readFileSync(path.join(f.checkout, "attempts"), "utf8"), "run\nrun\n");
  assert.match(lane.diagnosis, /CLOUD_EXEC_FORMAT.*rejected executable.*foreign\.exe: Windows PE/);
  assert.doesNotMatch(lane.diagnosis, /private-trace-argument/);
  assert.equal(existsSync(lane.streamFiles.stdout + ".exec-trace"), false);
});

test("ISS-14023 the machine report prioritizes a redacted executable diagnosis over ordinary failures", async t => {
  const { execFileSync } = await import("node:child_process");
  const { rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { fileURLToPath } = await import("node:url");
  const { parseValidationResult } = await import("./cloud-worker.mjs");
  const { MACHINE_OUTCOMES } = await import("./cloud-outcome-artifact.mjs");
  const { writeHostLaneFiles } = await import("./cloud-validation-host.mjs");
  const f = makeHome("vibe-cloud-exec-format-");
  t.after(f.cleanup);
  const repository = "closedloop-ai/claude-plugins";
  const { worktree, env } = reporterCheckout(f, repository);
  const commit = git(worktree, ["rev-parse", "HEAD"], f.home), key = "a".repeat(64);
  const request = { worktree, provider: "claude", model: "claude-sonnet-5-5", repository, branch: "main", commit,
    lanes: [{ name: "lint", command: "node lint.cjs" }] };
  const secret = "literal-test-secret-value";
  const diagnosis = `CLOUD_EXEC_FORMAT: candidate pnpm /tmp/${secret}/pnpm is Mach-O`;
  const streamFiles = { stdout: path.join(f.root, "lint.stdout"), stderr: path.join(f.root, "lint.stderr") };
  writeFileSync(streamFiles.stdout, "FAIL another ordinary stdout fixture\n");
  writeFileSync(streamFiles.stderr, `FAIL ordinary stderr fixture\n${diagnosis}\n`);
  const directory = writeHostLaneFiles(realpathSync(tmpdir()), [{ name: "lint", exitCode: 1, diagnosis, streamFiles }]);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const spec = Buffer.from(JSON.stringify({ key, commit, repository, names: ["lint"], combined: [], probe: -1, frozen: [] })).toString("base64url");
  const report = execFileSync(process.execPath, [fileURLToPath(new URL("./cloud-outcome-writer.mjs", import.meta.url)), spec, directory],
    { cwd: worktree, env: { ...env, TEST_SECRET: secret }, encoding: "utf8" });
  const [lane] = parseValidationResult(report, request, { managedHost: true, outcomeTransport: MACHINE_OUTCOMES, requestKey: key }).lanes;
  assert.equal(lane.exitCode, 1);
  assert.match(lane.stderrTail, /^CLOUD_EXEC_FORMAT: candidate pnpm \/tmp\/<redacted>\/pnpm is Mach-O$/);
  assert.doesNotMatch(report + JSON.stringify(lane), /literal-test-secret-value/);
});

test("portable Python stages root-only uv where the actor can run it", t => {
  const f = fixture(t);
  const privateBin = path.join(f.directory, "root-tools");
  mkdirSync(privateBin, { mode: 0o700 });
  const uv = path.join(privateBin, "uv");
  writeFileSync(uv, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const calls = [];
  runCloudHostPlan({ ...f, uid: 0, gid: 0, install: "uv sync --frozen", provision: () => {},
    lanes: [{ name: "python", command: "uv run pytest" }], environment: { PATH: privateBin },
    run(command, args, options) { calls.push(options.env.PATH); return PASS; } });
  assert.equal(calls.length, 2);
  for (const searchPath of calls) {
    const executable = path.join(searchPath.split(path.delimiter)[0], "uv");
    assert.notEqual(executable, uv);
    assert.equal(readFileSync(executable, "utf8"), "#!/bin/sh\nexit 0\n");
  }
});

function fixture(t) {
  const f = makeHome("vibe-validation-host-");
  t.after(f.cleanup);
  // A root runner hands each lane to the unprivileged actor, which must reach the checkout through this 0700 temp root.
  chmodSync(f.root, 0o711);
  const checkout = path.join(f.root, "checkout");
  const directory = path.join(f.root, "state");
  mkdirSync(checkout);
  mkdirSync(directory);
  return { checkout, directory };
}

test("a Docker lane starts the shared daemon bootstrap before its command", (t) => {
  const calls = [];
  const results = runCloudHostPlan({ ...fixture(t), uid: 1000, gid: 1000,
    lanes: [{ name: "compose", command: "node compose-check.mjs", docker: true },
      { name: "plain", command: "node ordinary-check.mjs" }],
    run(program, args, options) { calls.push({ program, args, uid: options.uid }); return PASS; },
  });
  assert.deepEqual(results.map(({ exitCode }) => exitCode), [0, 0]);
  assert.deepEqual(calls.map(({ program }) => program), ["bash", "node", "node"]);
  assert.match(calls[0].args[1], /for driver in default vfs/);
  assert.equal(calls[1].uid, 1000);
  assert.deepEqual(calls[1].args, ["compose-check.mjs"]);
});

test("a daemon connection failure names the validate lane Docker field", (t) => {
  for (const stderrTail of [
    "failed to connect to the docker API at unix:///var/run/docker.sock: no such file or directory",
    "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
  ]) {
    const [result] = runCloudHostPlan({ ...fixture(t), uid: 1000, gid: 1000,
      lanes: [{ name: "integration", command: "node integration-check.mjs" }],
      run() { return { ...FAIL, stderrTail }; },
    });
    assert.match(result.diagnosis, /CLOUD_DOCKER_REQUIRED: lane integration.*"docker": true/);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stderrTail, stderrTail);
  }
});

test("ISS-14476 reserves ten disjoint cloud ranges, refuses exhaustion, and reuses exact released leases", async (t) => {
  const { directory } = fixture(t);
  const range = { first: 30000, last: 30319, width: 32 };
  const active = await Promise.all(Array.from({ length: 10 }, async () => reserveCloudPorts(directory, range)));
  assert.equal(new Set(active.map(({ first }) => first)).size, 10);
  assert.ok(active.every((entry, index) => index === 0 || active[index - 1].last < entry.first));
  assert.throws(() => reserveCloudPorts(directory, range), /CLOUD_PORT_RANGE_EXHAUSTED/);
  active[1].release();
  const reused = reserveCloudPorts(directory, range);
  assert.equal(reused.first, active[1].first);
  active[1].release();
  assert.throws(() => reserveCloudPorts(directory, range), /CLOUD_PORT_RANGE_EXHAUSTED/);
  reused.release();
  active.forEach((entry) => entry.release());
});

test("ISS-14476 the runtime sends every lane to a non-root actor with fixed disjoint ports and handles mode 000 as EACCES", (t) => {
  const f = fixture(t);
  const called = [];
  const selection = [{ name: "web", command: "pnpm control up web" }, { name: "node", command: "node check.mjs" }];
  const observed = runCloudHostPlan({ ...f, lanes: selection, uid: 0, gid: 0, provision: () => {},
    environment: { PATH: "/bin", SECRET_EXAMPLE: "fixture" },
    run: (command, args, options) => { called.push({ command, args, options }); return PASS; } });
  assert.deepEqual(validationHostActor({ uid: 0, gid: 0 }), { uid: 65534, gid: 65534 });
  assert.ok(called.every(({ options }) => options.uid > 0 && options.gid > 0 && !options.env.SECRET_EXAMPLE));
  assert.deepEqual(called[0].args.slice(-4), ["--app-port", "20000", "--api-port", "20001"]);
  assert.notEqual(called[0].options.env.CONTROL_REGISTRY_DIR, called[1].options.env.CONTROL_REGISTRY_DIR);
  assert.ok(observed[0].runtime.ports[1] < observed[1].runtime.ports[0]);
  if (process.getuid() !== 0) {
    const unreadable = path.join(f.checkout, "restricted");
    writeFileSync(unreadable, "fixture");
    chmodSync(unreadable, 0o500);
    assert.throws(() => writeFileSync(unreadable, "write refused"), (error) => error.code === "EACCES");
    chmodSync(unreadable, 0o000);
    assert.throws(() => readFileSync(unreadable), (error) => error.code === "EACCES");
  }
});

// ISS-14874 AC-4 (team-lead, 2026-11-30): the lane user uses the browser the setup script installed as root; an install
// as uid 65534 failed on the root-owned store's lock (cse_0197q288AogeAdHPSVDTnXAd). It replaced "retries a failed install".
test("ISS-14476 ISS-14874 AC-4 Chromium setup retries a failed launch, caches only success, uses a headless smoke and installs nothing as the lane user", (t) => {
  const { checkout, directory } = fixture(t);
  writeFileSync(path.join(checkout, "pnpm-lock.yaml"), "fixture\n");
  const calls = [];
  let launchFails = true;
  const options = { environment: {}, actor: { uid: 1500, gid: 1500 }, home: directory,
    run: (_file, args) => {
      calls.push(args);
      if (args.includes("--version")) return {...PASS,stdoutTail:"Version 1.65.0"};
      if (args.includes("install")) return {...FAIL,stderrTail:"EACCES: permission denied, mkdir '/opt/pw-browsers/__dirlock'"};
      return args.includes("screenshot") && launchFails ? FAIL : PASS;
    } };
  assert.equal(prepareHostChromium(checkout, options).exitCode, 1);
  launchFails = false;
  assert.equal(prepareHostChromium(checkout, options).exitCode, 0);
  assert.equal(prepareHostChromium(checkout, options).exitCode, 0);
  assert.equal(calls.filter(args=>args.includes("screenshot")).length, 2, "both uncached runs launched the installed browser");
  assert.deepEqual(calls.filter(args=>args.includes("install")), []);
  assert.equal(calls.length, 6);
  assert.ok(calls.at(-1).includes("--browser=chromium"));
  assert.ok(!calls.flat().includes("--with-deps"));
});

test("ISS-14476 runtime stops requested lanes after a failed dependency and normalizes UTC Git timestamps", (t) => {
  const f = fixture(t);
  const called = [];
  const selected = [{ name: "setup:telemetry", command: "pnpm --filter @closedloop-ai/telemetry-contract build", prerequisite: true },
    { name: "desktop", command: "pnpm --dir apps/desktop test", browser: true }];
  const observed = runCloudHostPlan({ ...f, lanes: selected, uid: 1200, gid: 1200,
    run: (_command, args) => { called.push(args); return FAIL; }, browser: () => assert.fail("the requested browser lane should not start") });
  assert.equal(called.length, 1);
  assert.equal(observed[0].exitCode, 1);
  assert.equal(observed[1].exitCode, null);
  assert.match(observed[1].notRun, /setup:telemetry failed/);
  const env = cloudHostEnvironment({ TZ: "America/Chicago", GIT_CONFIG_KEY_2: "source" }, f.directory, "/fixture");
  assert.deepEqual([env.TZ, env.LC_ALL, env.GIT_CONFIG_VALUE_0, env.GIT_CONFIG_KEY_2], ["UTC", "C", "iso-strict-local", undefined]);
  for (const utc of ["2026-11-19T22:10:00Z", "2026-11-19T22:10:00+00:00"]) assert.equal(canonicalGitTimestamp(utc), "2026-11-19T22:10:00Z");
  for (const invalid of ["2026-11-19T22:10:00-05:00", "2026-02-30T00:00:00Z", "2026-11-19", null]) {
    assert.throws(() => canonicalGitTimestamp(invalid), /valid UTC/);
  }
});

test("oversized results for two and eleven lanes survive a capped tool message", async t => {
  const {directory} = fixture(t);
  const {hostLanesLine, writeHostLaneFiles} = await import("./cloud-validation-host.mjs");
  for (const count of [2,11]) {
    const lanes = Array.from({length:count},(_,i)=>({name:"fixture-"+i,...FAIL,stderrTail:"retained log ".repeat(800)}));
    const record = hostLanesLine(writeHostLaneFiles(directory,lanes),lanes.length);
    assert.ok(record.length < 400);
    const {directory:store,count:total} = JSON.parse(record.slice("CLOUD_HOST_LANES ".length));
    assert.equal(total,count);
    const read = lanes.map((_,index)=>JSON.parse(readFileSync(path.join(store,index+".json"),"utf8")));
    assert.deepEqual(read,lanes);
  }
});
test("filtered typechecks run serially and permission-sensitive application lanes select the non-root actor", async t => {
  const {describeCloudLanes} = await import("./cloud-validation-environment.mjs");
  const command = "pnpm turbo typecheck --filter=...[origin/main]";
  for (const lane of describeCloudLanes([{name:"type",command},{name:"app",command:"pnpm --filter @repo/app test"}])) {
    assert.ok(lane.prerequisites.capabilities.includes("nonRoot"));
  }
  const calls=[];
  runCloudHostPlan({...fixture(t),lanes:[{name:"type",command}],uid:0,gid:0,provision:()=>{},
    run:(bin,args,options)=>{calls.push({bin,args,options});return PASS;}});
  assert.ok(calls[0].args.includes("--concurrency=1"));
  assert.ok(calls[0].options.uid>0);
});

test("the pinned browser, headless shell and non-root launch must all agree", t => {
  const {checkout,directory} = fixture(t);
  writeFileSync(path.join(checkout,"pnpm-lock.yaml"), "fixture");
  const options = {home:directory,actor:{uid:65534,gid:65534},environment:{PLAYWRIGHT_BROWSERS_PATH:"/opt/pw-browsers"}};
  for (const mismatch of ["shell","version"]) {
    const calls=[];
    const result = prepareHostChromium(checkout,{...options,run:(bin,args,opt)=>{
      calls.push(bin);
      assert.equal(opt.uid,65534);
      if (bin === "test") {assert.match(args[1],/chromium_headless_shell-1254/);return mismatch==="shell"?FAIL:PASS;}
      return {...PASS,stdoutTail:"Version 1.60.0"};
    }});
    assert.notEqual(result.exitCode,0);
    assert.deepEqual(calls,mismatch==="shell"?["test"]:["test","pnpm"]);
  }
});

test("the nested control test gets its own loopback namespace and reports product port exhaustion", t => {
  const selection = [{name:"control-a",command:"pnpm test",isolateControlPorts:true},{name:"control-b",command:"pnpm test",isolateControlPorts:true}];
  const calls=[];
  const observed = runCloudHostPlan({...fixture(t),lanes:selection,uid:0,gid:0,provision:()=>{},run:(binary,args,options)=>{
    calls.push({binary,args,options});
    return {...FAIL,stderrTail:"no free app/api port pair in 3200-3999"};
  }});
  assert.ok(calls.every(({binary,args,options})=>binary==="unshare" && args.includes("--net") && options.uid>0));
  assert.notEqual(calls[0].options.env.CONTROL_REGISTRY_DIR,calls[1].options.env.CONTROL_REGISTRY_DIR);
  assert.ok(observed.every(result=>result.diagnosis.includes("CLOUD_PORT_RANGE_UNAVAILABLE")));
});

for (const scenario of [
  { name: "ip works", ipMode: 0o755, pythonExit: 1, exitCode: 0, trace: ["ip", "drop", "lane"] },
  { name: "ip cannot execute and python3 succeeds", ipMode: 0o644, pythonExit: 0, exitCode: 0, trace: ["python3", "drop", "lane"] },
  { name: "ip cannot execute and the ioctl fails", ipMode: 0o644, pythonExit: 1, exitCode: 78, trace: ["python3"], error: /^control-lane: python3 loopback fallback failed: ioctl: Operation not permitted \(ip link set lo up failed: .*ip: Permission denied\)$/m },
  { name: "ip cannot execute and python3 is missing", ipMode: 0o644, exitCode: 78, trace: [], error: /^control-lane: python3 not found for loopback fallback \(ip link set lo up failed: .*ip: Permission denied\)$/m },
]) {
  test(`ISS-15068 control namespace setup when ${scenario.name}`, t => {
    const f = fixture(t);
    const bin = path.join(f.checkout, "bin");
    mkdirSync(bin);
    symlinkSync("/bin/sh", path.join(bin, "sh"));
    const script = (name, body, mode = 0o755) => writeFileSync(path.join(bin, name), `#!/bin/sh\nset -eu\n${body}\n`, { mode });
    script("setpriv", `case "$1 $2 $3" in
      '--inh-caps=-all,+net_admin --ambient-caps=-all,+net_admin --') echo scope ;;
      '--inh-caps=-all --ambient-caps=-all --') echo drop ;;
      *) exit 99 ;;
    esac
    shift 3
    exec "$@"`);
    script("ip", '[ "$*" = "link set lo up" ] && echo ip', scenario.ipMode);
    if (scenario.pythonExit !== undefined) {
      script("python3", `[ "$1 $2" = "-IS -c" ]
      echo python3
      if [ ${scenario.pythonExit} = 1 ]; then echo "ioctl: Operation not permitted" >&2; fi
      exit ${scenario.pythonExit}`);
    }
    script("node", '[ "$*" = "check.mjs" ] && echo lane');
    const [outcome] = runCloudHostPlan({ ...f, lanes: [{ name: "control", command: "node check.mjs", isolateControlPorts: true }],
      uid: 0, gid: 0, provision: () => {}, environment: { PATH: bin }, run: (command, args, options) => {
        assert.equal(command, "unshare");
        assert.deepEqual([options.uid, options.gid], [65534, 65534]);
        assert.deepEqual(args.slice(0, 5), ["--user", "--map-current-user", "--net", "--keep-caps", "--"]);
        // Execute the real launcher shell with fixture tools. macOS has no Linux namespaces.
        const child = spawnSync(args[5], args.slice(6), { cwd: options.cwd, env: options.env, encoding: "utf8" });
        assert.ifError(child.error);
        return { exitCode: child.status, stdoutTail: child.stdout, stderrTail: child.stderr, diagnosis: "" };
      } });
    assert.equal(outcome.exitCode, scenario.exitCode, outcome.stderrTail);
    assert.deepEqual(outcome.stdoutTail.trim().split("\n"), ["scope", ...scenario.trace]);
    if (scenario.ipMode === 0o644) assert.match(outcome.stderrTail, /ip: Permission denied/i);
    if (scenario.error) assert.match(outcome.stderrTail, scenario.error);
  });
}

test("host executes quoted literal filters and the root typecheck with cloud concurrency", t=>{
  const calls=[];
  const commands = ["pnpm turbo typecheck --filter=\"...[origin/main]\"","pnpm typecheck"];
  runCloudHostPlan({...fixture(t),lanes:commands.map(command=>({name:command,command})),run:(bin,args,options)=>{
    calls.push({args,limit:options.env.TURBO_TYPECHECK_CONCURRENCY});return PASS;
  }});
  assert.ok(calls[0].args.includes("--filter=...[origin/main]"));
  assert.equal(calls[1].limit,"1");
});

// A lane leader that ignores SIGTERM and waits on a SIGTERM-ignoring grandchild, the shape of the r17 hang
// (pnpm waiting on its own stalled `pnpm add`).
const HANG_LANE = `const { spawn } = require("node:child_process");
console.log("stdout before timeout");
console.error("stderr before timeout");
process.on("SIGTERM", () => {});
const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: "ignore" });
require("node:fs").writeFileSync("grandchild.pid", String(child.pid));
setInterval(() => {}, 1000);
`;
// An unreaped process still answers signal 0. A failed process listing cannot prove it ended.
const alive = pid => runningProcesses()?.has(pid) ?? true;

test("a running process and an unreaped exit have different liveness", async t => {
  const zombie = await unreapedGroup();
  t.after(zombie.release);
  assert.equal(alive(process.pid), true);
  assert.equal(alive(zombie.pid), false);
});

test("AC-101 a lane timeout ends the lane's whole process group, its SIGTERM-ignoring grandchild included", async t=>{
  const f=fixture(t);
  writeFileSync(path.join(f.checkout,"hang.cjs"),HANG_LANE);
  const started=Date.now();
  const [outcome]=runCloudHostPlan({...f,lanes:[{name:"hang",command:"node hang.cjs"}],laneLimits:{timeout:1500,grace:500}});
  const grandchild=Number(readFileSync(path.join(f.checkout,"grandchild.pid"),"utf8"));
  t.after(()=>{ if (grandchild>1 && alive(grandchild)) process.kill(grandchild,"SIGKILL"); });
  assert.equal(outcome.exitCode,124);
  assert.match(outcome.diagnosis,/^ETIMEDOUT: the lane's process group was ended after 2 s$/);
  assert.match(outcome.stdoutTail, /stdout before timeout/);
  assert.match(outcome.stderrTail, /stderr before timeout/);
  assert.ok(outcome.seconds >= 2);
  assert.ok(Date.now()-started<15_000,"the lane ends at its limit, not when its hung grandchild does");
  for (let waited=0; alive(grandchild) && waited<5000; waited+=100) await new Promise((resolve)=>setTimeout(resolve,100));
  assert.equal(alive(grandchild),false,"the SIGTERM-ignoring grandchild ended with its lane's group");
});

test("AC-101 the lane supervisor runs as the runner and only the lane child takes the actor's uid and gid (r19 EACCES)", () => {
  const [file, argv, options] = laneGroupSpawn("pnpm", ["--filter", "api", "test"], { cwd: "/checkout", env: { HOME: "/home/actor" },
    uid: 65534, gid: 65533, stdio: ["ignore", 3, 4] }, { timeout: 1000, grace: 200 });
  assert.equal(file, process.execPath);
  assert.equal(options.uid, undefined, "the actor never has to execute the runner's node");
  assert.equal(options.gid, undefined);
  assert.deepEqual([options.cwd, options.env, options.stdio], ["/checkout", { HOME: "/home/actor" }, ["ignore", 3, 4]]);
  assert.deepEqual(argv.slice(argv.indexOf("--") + 1), ["1000", "200", "65534", "65533", "pnpm", "--filter", "api", "test"]);
  const [, own] = laneGroupSpawn("node", ["a.cjs"], { cwd: "/checkout" }, { timeout: 1000, grace: 200 });
  assert.deepEqual(own.slice(own.indexOf("--") + 1), ["1000", "200", "", "", "node", "a.cjs"], "no actor identity means none is set");
});

test("AC-101 the host probe runs its actor checks with node from the actor's PATH, never the runner's own binary (nonRoot false in cse_0197q288)", (t) => {
  const f = makeHome("host-probe-"); t.after(f.cleanup);
  const directory = path.join(f.root, "state"); mkdirSync(directory);
  const calls = [];
  const runtime = probeCloudHostRuntime(directory, f.root, (command, args, options) => { calls.push({ command, args, options }); return { exitCode: 0, stdoutTail: args[0] === "--version" ? "v24.12.0\n" : "", stderrTail: "" }; });
  const actor = calls.filter(({ options }) => options?.uid !== undefined);
  assert.ok(actor.some(({ command }) => command === "pnpm"), "the probe ran its actor checks");
  for (const { command, args } of actor) assert.ok(command !== process.execPath && !args.includes(process.execPath), `${command} ${args.join(" ")} runs as the actor without the runner's binary`);
  assert.deepEqual([calls[0].command, calls[0].args.length], ["node", 2], "the non-root check runs node from the actor's PATH");
  const control = calls.find(({ command }) => command === "unshare");
  assert.equal(control.args[control.args.indexOf("control-lane") + 1], "node", "the control namespace check execs node from the actor's PATH");
  const pair = calls.find(({ command, args }) => command === "unshare" && args.at(-1).includes("3200"));
  assert.match(pair.args.at(-1), /server\.listen\(\{ port, host: '::', ipv6Only: false \}/);
  assert.match(pair.args.at(-1), /open\.push\(await bind\(port\)\);\s+open\.push\(await bind\(port \+ 1\)\);/);
  const node = calls.find(({ command, args }) => command === "node" && args[0] === "--version");
  assert.equal(runtime.nodeMajor, 24);
  assert.deepEqual(node.options, calls[0].options, "Node is measured under the ordinary lane actor and PATH");
  assert.equal(runtime.checks.nonRoot, true);
  assert.equal(runtime.checks.controlPortPairs, true);
});

test("AC-101 the host probe fetches the pinned Playwright as root with the host network and the actor launches it offline; chromium1254 is the revision alone (chromium false in cse_0197q288)", (t) => {
  const f = makeHome("host-browser-"); t.after(f.cleanup);
  const directory = path.join(f.root, "state"); mkdirSync(directory);
  const proxy = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = "http://proxy.invalid:3128";
  t.after(() => { if (proxy === undefined) delete process.env.HTTPS_PROXY; else process.env.HTTPS_PROXY = proxy; });
  const probe = (exits) => {
    const calls = [];
    const runtime = probeCloudHostRuntime(directory, f.root, (command, args, options) => {
      calls.push({ command, args, options });
      return { exitCode: exits(command, args), stdoutTail: "", stderrTail: "" };
    });
    return { calls, checks: runtime.checks };
  };
  const passing = probe(() => 0);
  assert.equal(passing.calls.some(({ args }) => args.includes("dlx")), false, "no actor command fetches from the registry");
  const fetch = passing.calls.find(({ command, args }) => command === "pnpm" && args[0] === "add");
  assert.deepEqual(fetch.args, ["add", "--ignore-workspace", "playwright@1.65.0"]);
  assert.equal(fetch.options.uid, undefined, "the fetch runs as the runner, never the actor");
  assert.equal(fetch.options.env.HTTPS_PROXY, "http://proxy.invalid:3128", "the fetch has the host's network settings");
  const launch = passing.calls.find(({ command, args }) => command === "pnpm" && args[0] === "exec");
  assert.deepEqual(launch.args.slice(0, 4), ["exec", "playwright", "screenshot", "--browser=chromium"]);
  assert.equal(launch.options.cwd, fetch.options.cwd, "the actor launches the copy root fetched");
  assert.notEqual(launch.options.uid, undefined, "the launch runs as the actor");
  assert.equal(launch.options.env.HTTPS_PROXY, undefined, "the actor never receives the host's network settings");
  assert.ok(passing.calls.indexOf(fetch) < passing.calls.indexOf(launch));
  assert.deepEqual([passing.checks.chromium1254, passing.checks.chromium], [true, true]);
  const missing = probe((command) => command === "test" ? 1 : 0);
  assert.deepEqual([missing.checks.chromium1254, missing.checks.chromium], [false, false], "a missing revision measures neither");
  assert.equal(missing.calls.some(({ args }) => args[0] === "add" || args[0] === "exec"), false, "nothing is fetched for a missing revision");
  const unlaunched = probe((command, args) => args[0] === "exec" ? 1 : 0);
  assert.deepEqual([unlaunched.checks.chromium1254, unlaunched.checks.chromium], [true, false], "an installed revision the actor cannot launch");
  const unfetched = probe((command, args) => args[0] === "add" ? 1 : 0);
  assert.deepEqual([unfetched.checks.chromium1254, unfetched.checks.chromium], [true, false], "a failed fetch is no launch");
  assert.equal(unfetched.calls.some(({ args }) => args[0] === "exec"), false);
});

test("AC-101 the lane child itself takes the requested actor uid: refused as non-root, the actor's uid as root (ADV2-1)", () => {
  const reportUid = ["-e", "process.stdout.write(String(process.getuid()))"];
  const options = { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] };
  if (process.getuid() !== 0) {
    // A non-root runner cannot start a process under another uid, so a lane that would run as the caller is refused.
    const foreign = process.getuid() + 1;
    const refused = runLaneGroup(process.execPath, reportUid, { ...options, uid: foreign, gid: process.getgid() }, { timeout: 10_000, grace: 100 });
    assert.equal(refused.exitCode, 127, "the supervisor refuses a lane it cannot start under the requested uid");
    assert.match(refused.stderrTail, /^EPERM\b/);
    assert.equal(refused.stdoutTail, "", "the lane never ran as the caller");
  } else {
    const actor = runLaneGroup(process.execPath, reportUid, { ...options, uid: 65534, gid: 65534 }, { timeout: 10_000, grace: 100 });
    assert.equal(actor.exitCode, 0, actor.stderrTail);
    assert.equal(actor.stdoutTail, "65534", "the lane runs as the actor, not as the root runner");
  }
});

test("managed lane retains both full private streams and actual exit above the previous buffer cap", async t=>{
  const f=fixture(t), size=33*1024*1024;
  writeFileSync(path.join(f.checkout,"emit.cjs"),`const fs=require('node:fs');const b=Buffer.alloc(1048576,97);for(let i=0;i<33;i++){fs.writeSync(1,b);fs.writeSync(2,b)}process.exitCode=17`);
  const [outcome]=runCloudHostPlan({...f,lanes:[{name:"verbose",command:"node emit.cjs"}]});
  assert.equal(outcome.exitCode,17);
  for(const file of Object.values(outcome.streamFiles)) assert.equal(readFileSync(file).length,size);
  assert.ok(outcome.stdoutTail.length<8192 && outcome.stderrTail.length<8192);
  const {hostLanesLine,writeHostLaneFiles}=await import("./cloud-validation-host.mjs");
  const marker=hostLanesLine(writeHostLaneFiles(f.directory,[outcome]),1);
  const directory=JSON.parse(marker.slice("CLOUD_HOST_LANES ".length)).directory;
  const saved=JSON.parse(readFileSync(path.join(directory,"0.json")));
  for(const channel of ["stdout","stderr"]){
    assert.equal(saved.privateStreams[channel].bytes,size);
    assert.match(saved.privateStreams[channel].sha256,/^[a-f0-9]{64}$/);
  }
});

test("root and Turbo typecheck aliases select non-root serial execution",async t=>{
  const {describeCloudLanes}=await import("./cloud-validation-environment.mjs");
  for(const [command,turbo] of [["pnpm run typecheck",false],["pnpm exec turbo run typecheck --concurrency 4",true]]){
    const lane={name:"check",command}, calls=[];
    assert.ok(describeCloudLanes([lane])[0].prerequisites.capabilities.includes("nonRoot"));
    runCloudHostPlan({...fixture(t),lanes:[lane],uid:0,gid:0,provision:()=>{},run:(bin,args,opt)=>{calls.push({args,opt});return PASS;}});
    assert.ok(calls[0].opt.uid>0);
    if(turbo) assert.deepEqual(calls[0].args.filter(arg=>arg.startsWith("--concurrency")),["--concurrency=1"]);
    else assert.equal(calls[0].opt.env.TURBO_TYPECHECK_CONCURRENCY,"1");
  }
});

test("a committed typecheck package script executes its measured serial non-root operation",t=>{
  const input=fixture(t),calls=[];
  writeFileSync(path.join(input.checkout,"package.json"), JSON.stringify({scripts:{"desktop:typecheck":"pnpm turbo typecheck --filter=desktop"}}));
  runCloudHostPlan({...input,lanes:[{name:"check",command:"pnpm desktop:typecheck"}],uid:0,gid:0,provision:()=>{},
    run:(bin,args,opt)=>{calls.push({bin,args,opt});return PASS;}});
  assert.deepEqual(calls[0].args,["turbo","typecheck","--filter=desktop","--concurrency=1"]);
  assert.ok(calls[0].opt.uid>0);
});

test("actual package invocation selects the committed script irrespective of punctuation",t=>{
  const input=fixture(t),calls=[];
  writeFileSync(path.join(input.checkout,"package.json"),JSON.stringify({scripts:{verify:"pnpm turbo typecheck --filter=desktop","desktop:typecheck":"pnpm turbo typecheck --filter=desktop"}}));
  const commands=["pnpm run verify","pnpm -w verify","pnpm exec desktop:typecheck"];
  runCloudHostPlan({...input,lanes:commands.map(command=>({name:command,command})),uid:0,gid:0,provision:()=>{},
    run:(bin,args)=>{calls.push([bin,...args]);return PASS;}});
  assert.deepEqual(calls,[["pnpm","turbo","typecheck","--filter=desktop","--concurrency=1"],["pnpm","turbo","typecheck","--filter=desktop","--concurrency=1"],["pnpm","exec","desktop:typecheck"]]);
});

test("effective pnpm operation retains trailing script arguments and built-in precedence",t=>{
  const input=fixture(t),calls=[];
  writeFileSync(path.join(input.checkout,"package.json"),JSON.stringify({scripts:{root:"pnpm turbo typecheck","desktop:typecheck":"pnpm turbo typecheck --filter=desktop"}}));
  const commands=["pnpm root","pnpm run root","pnpm run desktop:typecheck --force","pnpm exec desktop:typecheck --force"];
  runCloudHostPlan({...input,lanes:commands.map(command=>({name:command,command})),uid:0,gid:0,provision:()=>{},run:(bin,args)=>{calls.push([bin,...args]);return PASS;}});
  assert.deepEqual(calls,[["pnpm","root"],["pnpm","turbo","typecheck","--concurrency=1"],["pnpm","turbo","typecheck","--filter=desktop","--force","--concurrency=1"],["pnpm","exec","desktop:typecheck","--force"]]);
});
test("browser preflight diagnostic survives combined control port admission",t=>{
  const row=runCloudHostPlan({...fixture(t),lanes:[{name:"browser",command:"pnpm test:storybook",isolateControlPorts:true,browser:true}],uid:1000,gid:1000,
    run:()=>assert.fail("browser lane must stay unrun"),browser:()=>({...FAIL,stderrTail:"Operation not permitted"})})[0];
  assert.equal(row.diagnosis,"Chromium preflight failed");assert.equal(row.exitCode,FAIL.exitCode);
});

// Session cse_0197q288AogeAdHPSVDTnXAd: the preflight failed with EACCES and the lane result's tails were empty, since
// the fixed-width machine record carries a diagnosis and no lane output.
test("ISS-14874 AC-4 a failed Chromium preflight's redacted last lines reach the managed lane result through the reporter, and no other lane's", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { fileURLToPath } = await import("node:url");
  const { parseValidationResult } = await import("./cloud-worker.mjs");
  const { MACHINE_OUTCOMES } = await import("./cloud-outcome-artifact.mjs");
  const { writeHostLaneFiles } = await import("./cloud-validation-host.mjs");
  const f = makeHome("vibe-preflight-tails-");
  t.after(f.cleanup);
  const repository = "closedloop-ai/claude-plugins";
  const { worktree, env } = reporterCheckout(f, repository);
  const commit = git(worktree, ["rev-parse", "HEAD"], f.home), key = "c".repeat(64);
  const host = fixture(t);
  const preflight = { ...FAIL, stderrTail: ["Downloading Chromium", "proxy https://user:hunter2@proxy.invalid:3128",
    "Error: EACCES: permission denied, mkdir '/opt/pw-browsers/__dirlock'"].join("\n"), diagnosis: "Chromium install failed" };
  const [browser] = runCloudHostPlan({ ...host, lanes: [{ name: "browser", command: "pnpm test:storybook", browser: true }], uid: 1000, gid: 1000,
    run: () => assert.fail("the browser lane must stay unrun"), browser: () => preflight });
  const streams = { stdout: path.join(host.directory, "unit.stdout"), stderr: path.join(host.directory, "unit.stderr") };
  for (const file of Object.values(streams)) writeFileSync(file, "private unit output\n");
  const unit = { name: "unit", exitCode: 1, stdoutTail: "", stderrTail: "private unit failure", diagnosis: "process failed; see private stream evidence", streamFiles: streams };
  const directory = writeHostLaneFiles(realpathSync(tmpdir()), [browser, unit]);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const spec = Buffer.from(JSON.stringify({ key, commit, repository, names: ["browser", "unit"], combined: [], probe: -1, frozen: [] })).toString("base64url");
  const output = execFileSync(process.execPath, [fileURLToPath(new URL("./cloud-outcome-writer.mjs", import.meta.url)), spec, directory],
    { cwd: worktree, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const printed = output.trim().split("\n");
  assert.match(printed[0], /^VIBE_OUTCOMES_V1 /, "the record stays first");
  assert.equal(printed.length, 2, "one failures line follows the record");
  assert.ok(Buffer.byteLength(output) < 1800, "record and line fit the final message");
  assert.doesNotMatch(output, /hunter2|private unit/, "the run log gets only the preflight's redacted tail");
  const carried = JSON.parse(printed[1].slice("CLOUD_LANE_FAILURES ".length));
  assert.deepEqual(Object.keys(carried), ["lane0"], "a lane whose preflight passed carries nothing");
  const request = { worktree, provider: "claude", model: "claude-sonnet-5-5", repository, branch: "main", commit,
    lanes: [{ name: "browser", command: "pnpm test:storybook" }, { name: "unit", command: "node --test unit.test.mjs" }] };
  const log = "[2026-11-30T21:00:00Z] tool_result: " + output.slice(0, 400) + "\n[2026-11-30T21:00:01Z] assistant: " + output.trim();
  const lanes = parseValidationResult(log, request, { managedHost: true, outcomeTransport: MACHINE_OUTCOMES, requestKey: key }).lanes;
  assert.equal(lanes[0].diagnosis, "Chromium preflight failed");
  assert.match(lanes[0].stderrTail, /EACCES: permission denied, mkdir '\/opt\/pw-browsers\/__dirlock'/);
  assert.match(lanes[0].stderrTail, /Chromium install failed/, "the preflight's own diagnosis is its last line");
  assert.match(lanes[0].stderrTail, /<redacted>@proxy\.invalid/);
  assert.doesNotMatch(lanes[0].stderrTail, /hunter2/);
  assert.equal(lanes[1].passed, false, "the unit lane's result was read");
  assert.doesNotMatch(lanes[1].stderrTail ?? "", /EACCES|Chromium/, "the other lane's result carries none of it");
  const { outcomeInstruction } = await import("./cloud-outcome-instruction.mjs");
  const copy = /CLOUD_LANE_FAILURES line after its first line, copy that line exactly as the last line of your final message/;
  assert.match(outcomeInstruction(request, request.lanes, key, true), copy, "the managed brief has the agent keep the line");
  assert.doesNotMatch(outcomeInstruction(request, request.lanes, key, null), /CLOUD_LANE_FAILURES/, "a portable brief, which has no host preflight, does not");
});

test("Turbo scheduling respects the script dispatch and forwarded argument boundary",t=>{
  const input=fixture(t),calls=[];
  writeFileSync(path.join(input.checkout,"package.json"),JSON.stringify({scripts:{turbo:"node sibling.mjs",check:"pnpm exec turbo run typecheck"}}));
  const commands=["pnpm exec turbo run lint -- typecheck","pnpm run check --force","pnpm run turbo typecheck"];
  runCloudHostPlan({...input,lanes:commands.map(command=>({name:command,command})),uid:1000,gid:1000,run:(bin,args)=>{calls.push([bin,...args]);return PASS;}});
  assert.deepEqual(calls,[["pnpm","exec","turbo","run","lint","--","typecheck"],["pnpm","exec","turbo","run","typecheck","--force","--concurrency=1"],["pnpm","run","turbo","typecheck"]]);
});
test("empty browser preflight streams retain the originating setup failure",t=>{
  const row=runCloudHostPlan({...fixture(t),lanes:[{name:"browser",command:"node check.mjs",browser:true}],uid:1000,gid:1000,run:()=>assert.fail(),
    browser:()=>({...FAIL,stdoutTail:"",stderrTail:"",diagnosis:"workspace lockfile missing"})})[0];
  assert.match([row.diagnosis,row.stderrTail].join(" "),/workspace lockfile missing/);
});

// The trust and proxy assertions changed with the CA passthrough's removal (team-lead, 2026-11-24, attempt six:
// "Drop the CA passthrough unless the run proves it's needed"); the secret assertions are unchanged. Since ISS-14874
// AC-10 the actor's lanes get the network settings from actorNetworkEnvironment alone, never from this standard one.
test("the actor's standard environment carries no host trust, proxy or secret setting", () => {
  const env = cloudHostEnvironment({
    PATH: "/usr/bin", NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/ca-certificates.crt", SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
    NODE_USE_SYSTEM_CA: "1", HTTPS_PROXY: "http://proxy.internal:3128", NO_PROXY: "localhost,127.0.0.1",
    http_proxy: "http://user:token@proxy.internal:3128", GIT_SSL_CAINFO: "relative/ca.pem", CURL_CA_BUNDLE: "/etc/ca.pem; rm -rf /",
    GITHUB_TOKEN: "ghs_fixture", ANTHROPIC_API_KEY: "sk-fixture", NODE_OPTIONS: "--require /tmp/x.js",
  }, "/home/actor", "/fixture");
  for (const dropped of ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "NODE_USE_SYSTEM_CA", "HTTPS_PROXY", "NO_PROXY", "http_proxy",
    "GIT_SSL_CAINFO", "CURL_CA_BUNDLE", "GITHUB_TOKEN", "ANTHROPIC_API_KEY", "NODE_OPTIONS"]) {
    assert.equal(env[dropped], undefined, dropped);
  }
  assert.equal(env.HOME, "/home/actor");
});

test("only the managed web suite gets the provider's present identity values and its failure log is redacted", (t) => {
  const f = fixture(t);
  const recipes = { e2e: {
    identityKey: "FIXTURE_LOGIN",
    sandboxOrgIdentityKey: "FIXTURE_ORG",
    containerIdentity: ["FIXTURE_WEB_KEY", { name: "FIXTURE_CONTACT", required: false },
      { name: "FIXTURE_UNSET", required: false }, { name: "FIXTURE_EMPTY", required: false }],
  } };
  const identity = {
    FIXTURE_LOGIN: "plain password with whitespace ",
    FIXTURE_ORG: "sandbox-org.abc",
    FIXTURE_WEB_KEY: "publishable/fixture+key=",
    FIXTURE_CONTACT: "operator-fixture@example.invalid",
    FIXTURE_EMPTY: "",
  };
  const environment = { PATH: "/bin", CI: "1", TERM: "dumb", EXTRA_HOST_INPUT: "do-not-copy", ...identity };
  const lanes = [
    { name: "setup", command: "pnpm install --frozen-lockfile", prerequisite: true },
    { name: "app-check", command: "node --version" },
    { name: "daemon", command: "pnpm docker:ensure", container: true },
    { name: "web-e2e", command: "pnpm e2e:containerized", container: true },
  ];
  const observed = new Map();
  const condensed = [];
  const report = runCloudHostPlan({ ...f, environment, lanes, uid: 0, gid: 0, provision: () => {},
    contract: { data: { recipes } }, containerCommand: command => [command, []], containerResult: result => result,
    run(command, args, options) {
      observed.set([command, ...args].join(" "), options);
      return command === "pnpm e2e:containerized"
        ? { exitCode: 1, stdoutTail: "application output " + identity.FIXTURE_ORG, stderrTail: "failure " + identity.FIXTURE_LOGIN,
          diagnosis: identity.FIXTURE_CONTACT, notRun: identity.FIXTURE_WEB_KEY }
        : PASS;
    },
    onLane(result) { condensed.push(hostFailureLine(result)); },
  });
  const web = observed.get("pnpm e2e:containerized").env;
  assert.deepEqual(Object.fromEntries(Object.entries(web).filter(([key]) => key.startsWith("FIXTURE_"))), identity);
  assert.ok(!Object.hasOwn(web, "FIXTURE_UNSET"));
  assert.ok(!Object.hasOwn(web, "EXTRA_HOST_INPUT"));
  for (const command of ["pnpm install --frozen-lockfile", "node --version", "pnpm docker:ensure"]) {
    const { env } = observed.get(command);
    assert.ok(!Object.keys(env).some(key => key.startsWith("FIXTURE_") || key === "EXTRA_HOST_INPUT"));
    assert.equal(env.TERM, "dumb");
  }
  assert.equal(observed.get("pnpm install --frozen-lockfile").uid, undefined);
  assert.equal(observed.get("node --version").uid, validationHostActor({ uid: 0, gid: 0 }).uid);
  assert.match(report.at(-1).stdoutTail, /application output <redacted>/);
  assert.match(condensed.at(-1), /failure <redacted>/);
  const evidence = JSON.stringify({ report, condensed });
  for (const value of Object.values(identity).filter(Boolean)) assert.ok(!evidence.includes(value));
});

test("AC-101 root fetches the checkout's pinned pnpm into the actor's pnpm home before any lane and hands it back", (t) => {
  const f = fixture(t);
  writeFileSync(path.join(f.checkout, "package.json"), JSON.stringify({ packageManager: "pnpm@12.14.0+sha512.abc123" }));
  assert.equal(pinnedPnpmVersion(f.checkout), "12.14.0");
  const called = [], provisioned = [], timed = [];
  const lanes = [{ name: "setup:repo-bootstrap", command: "pnpm install --frozen-lockfile", prerequisite: true },
    { name: "api", command: "pnpm --filter api test" }];
  const run = (command, args, options) => {
    called.push({ command: [command, ...args].join(" "), uid: options.uid, env: options.env, cwd: options.cwd });
    return command === "pnpm" && args[0] === "--version" ? { ...PASS, stdoutTail: "! Corepack is about to download\n12.14.0\n" } : PASS;
  };
  runCloudHostPlan({ ...f, lanes, uid: 0, gid: 0, environment: { PATH: "/bin", PNPM_HOME: "/root/.local/share/pnpm" }, run,
    provision: (dir) => provisioned.push([called.length, dir]), onLane: (result) => timed.push([result.name, result.exitCode]) });
  assert.deepEqual(called.map(({ command, uid }) => [command, uid]), [["pnpm --version", undefined],
    ["pnpm install --frozen-lockfile", undefined], ["pnpm --filter api test", 65534]]);
  const [fetch, , lane] = called;
  assert.equal(fetch.cwd, realpathSync(f.checkout));
  const home = path.join(realpathSync(f.directory), "home");
  for (const { env } of [fetch, lane]) {
    assert.equal(env.PNPM_HOME, path.join(home, ".local", "share", "pnpm"), "root and the actor share one pnpm home inside the actor's home");
    assert.equal(env.XDG_CACHE_HOME, path.join(home, ".cache"));
  }
  assert.ok(provisioned.some(([after, dir]) => after === 1 && dir === home), "the actor owns the fetched pnpm before the bootstrap and lanes");
  assert.deepEqual(timed[0], ["root pnpm 12.14.0", 0]);
});

test("AC-101 a root pnpm fetch that does not report the pinned version stops setup before any lane", (t) => {
  const f = fixture(t);
  writeFileSync(path.join(f.checkout, "package.json"), JSON.stringify({ packageManager: "pnpm@12.14.0" }));
  const called = [];
  const run = (command, args) => { called.push([command, ...args].join(" ")); return { ...PASS, stdoutTail: "11.20.0\n" }; };
  const observed = runCloudHostPlan({ ...f, lanes: [{ name: "api", command: "pnpm --filter api test" }], uid: 0, gid: 0,
    environment: { PATH: "/bin" }, run, provision: () => {} });
  assert.deepEqual(called, ["pnpm --version"]);
  assert.match(observed[0].notRun ?? observed[0].diagnosis ?? "", /prerequisite root setup: pnpm 12\.14\.0 failed/);
});

const HOST_NETWORK_FIXTURE = { NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/ca-certificates.crt", SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
  NODE_USE_SYSTEM_CA: "1", NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: "http://user:token@proxy.internal:3128", NO_PROXY: "localhost,127.0.0.1" };

test("AC-101 ISS-14874 AC-10 root setup keeps the host's own CA and proxy settings for its registry fetches, and the actor gets them with proxy URLs stripped of credentials (r18)", (t) => {
  const f = fixture(t);
  writeFileSync(path.join(f.checkout, "package.json"), JSON.stringify({ packageManager: "pnpm@12.14.0" }));
  const called = [];
  const lanes = [{ name: "setup:repo-bootstrap", command: "pnpm install --frozen-lockfile", prerequisite: true },
    { name: "setup:workspace:0123456789ab", command: "pnpm --filter @scope/contract build", prerequisite: true },
    { name: "api", command: "pnpm --filter api test" }];
  const run = (command, args, options) => {
    called.push({ command: [command, ...args].join(" "), env: options.env });
    return command === "pnpm" && args[0] === "--version" ? { ...PASS, stdoutTail: "12.14.0\n" } : PASS;
  };
  runCloudHostPlan({ ...f, lanes, uid: 0, gid: 0, environment: { PATH: "/bin", ...HOST_NETWORK_FIXTURE }, run, provision: () => {} });
  const env = (prefix) => called.find(({ command }) => command.startsWith(prefix)).env;
  for (const root of ["pnpm --version", "pnpm install", "pnpm --filter @scope/contract"]) {
    for (const [key, value] of Object.entries(HOST_NETWORK_FIXTURE)) assert.equal(env(root)[key], value, `${root} ${key}`);
  }
  // ISS-14874 AC-10 (team-lead 2026-11-30) superseded "the actor gets none" (team-lead 2026-11-24, attempt six).
  for (const [key, value] of Object.entries(HOST_NETWORK_FIXTURE)) {
    assert.equal(env("pnpm --filter api")[key], key === "HTTPS_PROXY" ? "http://proxy.internal:3128" : value, `actor ${key}`);
  }
});

test("ISS-14874 AC-10 an ordinary lane's actor gets the host's proxy without credentials and a readable copy of a CA file only root can read", (t) => {
  const f = fixture(t);
  const certs = path.join(path.dirname(f.directory), "certs");
  mkdirSync(certs);
  const bundle = path.join(certs, "root-only.pem");
  writeFileSync(bundle, "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n");
  chmodSync(bundle, 0o600);
  // A file every user reaches through world-searchable directories, as the runner's own CA test uses.
  const readable = "/etc/hosts";
  const environment = { PATH: "/bin", SSL_CERT_FILE: bundle, NODE_EXTRA_CA_CERTS: readable, UV_NATIVE_TLS: "true",
    HTTPS_PROXY: "http://user:token@proxy.internal:3128", https_proxy: "HTTP://name:pass@proxy.internal", NO_PROXY: "localhost", GITHUB_TOKEN: "ghs_fixture" };
  const plan = (uid, lanes) => {
    const called = [];
    runCloudHostPlan({ ...f, lanes, uid, gid: uid, environment, provision: () => {},
      run: (command, args, options) => { called.push({ command: [command, ...args].join(" "), options }); return PASS; } });
    return (prefix) => called.find(({ command }) => command.startsWith(prefix)).options;
  };
  const asRoot = plan(0, [{ name: "setup:repo-bootstrap", command: "pnpm install --frozen-lockfile", prerequisite: true }, { name: "lint", command: "pnpm lint" }]);
  const lane = asRoot("pnpm lint");
  assert.equal(lane.uid, 65534, "the lane runs as the actor");
  assert.deepEqual([lane.env.HTTPS_PROXY, lane.env.https_proxy, lane.env.NO_PROXY, lane.env.UV_NATIVE_TLS],
    ["http://proxy.internal:3128", "HTTP://proxy.internal", "localhost", "true"], "proxy URLs reach the actor without their userinfo");
  assert.equal(lane.env.GITHUB_TOKEN, undefined, "no credential setting reaches the actor");
  if (process.getuid() === validationHostActor({ uid: 0, gid: 0 }).uid) {
    // The suite itself runs as the root runner's actor (a cloud lane's tests): the 0600 file is the actor's own, so it
    // reads the host's path and nothing is copied.
    assert.equal(lane.env.SSL_CERT_FILE, bundle, "a CA file the actor owns keeps the host's path");
    assert.deepEqual(readdirSync(f.directory).filter((name) => name.startsWith("ca-")), [], "no copy is made");
  } else {
    assert.notEqual(lane.env.SSL_CERT_FILE, bundle, "the actor never gets a CA path it cannot read");
    assert.ok(lane.env.SSL_CERT_FILE.startsWith(realpathSync(f.directory) + path.sep), lane.env.SSL_CERT_FILE);
    assert.equal(statSync(lane.env.SSL_CERT_FILE).mode & 0o777, 0o644, "the copy is readable by the actor");
    assert.equal(statSync(path.dirname(lane.env.SSL_CERT_FILE)).mode & 0o777, 0o755);
    assert.equal(readFileSync(lane.env.SSL_CERT_FILE, "utf8"), readFileSync(bundle, "utf8"));
  }
  assert.equal(lane.env.NODE_EXTRA_CA_CERTS, readable, "a CA file the actor can read keeps the host's path");
  const setup = asRoot("pnpm install").env;
  assert.deepEqual([setup.SSL_CERT_FILE, setup.HTTPS_PROXY], [bundle, "http://user:token@proxy.internal:3128"], "root setup keeps the host's own values");
  const own = plan(1000, [{ name: "lint", command: "pnpm lint" }])("pnpm lint").env;
  assert.deepEqual([own.SSL_CERT_FILE, own.HTTPS_PROXY], [bundle, "http://proxy.internal:3128"], "a non-root runner's lanes are its own user's, so nothing is copied");
});

test("AC-101 a failed root pnpm fetch names its exit and output, without credentials, in every lane it stops (r18)", (t) => {
  const f = fixture(t);
  writeFileSync(path.join(f.checkout, "package.json"), JSON.stringify({ packageManager: "pnpm@12.14.0" }));
  const run = () => ({ exitCode: 1, stdoutTail: "", diagnosis: "",
    stderrTail: "ERR_PNPM_META_FETCH_FAIL GET https://registry.npmjs.org/pnpm: request to http://user:token@proxy.internal:3128 failed, reason: connect ECONNREFUSED\n" });
  const observed = runCloudHostPlan({ ...f, lanes: [{ name: "setup:repo-bootstrap", command: "pnpm install", prerequisite: true },
    { name: "api", command: "pnpm --filter api test" }], uid: 0, gid: 0, environment: { PATH: "/bin" }, run, provision: () => {} });
  for (const lane of observed) {
    assert.match(lane.notRun, /^prerequisite root setup: pnpm 12\.14\.0 failed: exit 1; .*ERR_PNPM_META_FETCH_FAIL.*ECONNREFUSED/);
    assert.doesNotMatch(lane.notRun, /token/);
    assert.match(lane.notRun, /http:\/\/<redacted>@proxy\.internal/);
  }
});

test("ISS-14874 AC-10 a proxy set without a scheme reaches the actor without its credentials, and a failed setup's tail never carries them", (t) => {
  const f = fixture(t);
  const environment = { PATH: "/bin", HTTPS_PROXY: "user:secret@proxy.internal:3128", http_proxy: "name:p@ss@proxy.internal:8080", NO_PROXY: "localhost" };
  const called = [];
  runCloudHostPlan({ ...f, lanes: [{ name: "lint", command: "pnpm lint" }], uid: 1000, gid: 1000, environment, provision: () => {},
    run: (command, args, options) => { called.push({ command: [command, ...args].join(" "), options }); return PASS; } });
  const lane = called.find(({ command }) => command.startsWith("pnpm lint")).options.env;
  assert.deepEqual([lane.HTTPS_PROXY, lane.http_proxy, lane.NO_PROXY], ["proxy.internal:3128", "proxy.internal:8080", "localhost"],
    "a schemeless proxy reaches the actor without its userinfo, a password holding @ included");
  assert.doesNotMatch(JSON.stringify(lane), /secret|p@ss/, "no proxy credential reaches the actor's environment");
  writeFileSync(path.join(f.checkout, "package.json"), JSON.stringify({ packageManager: "pnpm@12.14.0" }));
  const observed = runCloudHostPlan({ ...f, lanes: [{ name: "setup:repo-bootstrap", command: "pnpm install", prerequisite: true },
    { name: "api", command: "pnpm --filter api test" }], uid: 0, gid: 0, environment, provision: () => {},
    run: () => ({ exitCode: 1, stdoutTail: "", diagnosis: "",
      stderrTail: "request to user:secret@proxy.internal:3128 failed, reason: connect ECONNREFUSED; retried through name:p@ss@proxy.internal:8080\n" }) });
  for (const failed of observed) {
    assert.doesNotMatch(failed.notRun, /secret|p@ss/, "a failure tail carries no proxy credential");
    assert.match(failed.notRun, /request to <redacted>@proxy\.internal:3128 failed.*through <redacted>@proxy\.internal:8080/);
  }
});

test("ISS-14874 AC-10 no proxy credential reaches the actor, whatever it holds; a value whose @ cannot be placed is dropped", (t) => {
  const f = fixture(t);
  for (const asRoot of [false, true]) for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) {
    const given = (value) => actorNetworkEnvironment({ [key]: value, NO_PROXY: "localhost" }, path.join(f.directory, "ca"), { uid: 65534, gid: 65534 }, asRoot);
    for (const scheme of ["http://", "HTTPS://", ""]) {
      for (const credential of ["u:p#q", "u:p?q", "u:p#q?r", "u:p@q", "u:p@q#r", "u:p%2Fq", "u", "u:"]) {
        assert.deepEqual(given(`${scheme}${credential}@h:80`), { [key]: `${scheme}h:80`, NO_PROXY: "localhost" }, `${key} ${scheme}${credential}`);
      }
      assert.deepEqual(given(`${scheme}h:80`), { [key]: `${scheme}h:80`, NO_PROXY: "localhost" }, "a proxy with no credential stays");
      assert.deepEqual(given(`${scheme}u:p/q@h:80`), { NO_PROXY: "localhost" }, "a slash before the @");
    }
  }
});

test("AC-101 workspace prerequisite builds are root environment setup and hand ownership back before the lanes run", (t) => {
  const f = fixture(t);
  const called = [], provisioned = [];
  const lanes = [{ name: "setup:repo-bootstrap", command: "pnpm install --frozen-lockfile", prerequisite: true },
    { name: "setup:workspace:0123456789ab", command: "pnpm --filter @scope/contract build", prerequisite: true },
    { name: "api", command: "pnpm --filter api test" }];
  const run = (command, args, options) => { called.push({ command: [command, ...args].join(" "), uid: options.uid, env: options.env }); return PASS; };
  const observed = runCloudHostPlan({ ...f, lanes, uid: 0, gid: 0, environment: { PATH: "/bin" }, run,
    provision: (dir) => provisioned.push([called.length, dir]) });
  assert.deepEqual(called.map(({ command, uid }) => [command, uid]), [["pnpm install --frozen-lockfile", undefined],
    ["pnpm --filter @scope/contract build", undefined], ["pnpm --filter api test", 65534]]);
  assert.deepEqual(observed.map(({ runtime }) => runtime.uid), [0, 0, 65534]);
  assert.ok(provisioned.some(([after]) => after === 2), "the actor owns what the workspace build wrote before its lanes run");
  const build = called.find(({ command }) => command.endsWith("contract build")).env;
  assert.equal(build[`GIT_CONFIG_VALUE_${Number(build.GIT_CONFIG_COUNT) - 1}`], realpathSync(f.checkout));
});

test("environment setup runs once as root before the lanes and every lane command, tests included, still runs as the actor", (t) => {
  const f = fixture(t);
  const called = [], provisioned = [];
  const contract = { data: { recipes: { cloudValidation: { rootServices: ["postgresql", "redis-server"] } } } };
  const lanes = [{ name: "setup:repo-bootstrap", command: "pnpm install --frozen-lockfile", prerequisite: true },
    { name: "api-integration-native-postgres", command: "pnpm --filter api test:integration:cloud" }];
  const run = (command, args, options) => { called.push({ command: [command, ...args].join(" "), uid: options.uid, env: options.env }); return PASS; };
  const observed = runCloudHostPlan({ ...f, lanes, uid: 0, gid: 0, contract, environment: { PATH: "/bin" }, run,
    provision: (dir) => provisioned.push([called.length, dir]) });
  assert.deepEqual(called.map(({ command, uid }) => [command, uid]), [
    ["service postgresql start", undefined], ["service redis-server start", undefined],
    ["pnpm install --frozen-lockfile", undefined], ["pnpm --filter api test:integration:cloud", 65534]]);
  assert.ok(provisioned.some(([after]) => after === 3), "the actor owns what the root bootstrap wrote before its lanes run");
  assert.deepEqual(observed.map(({ runtime }) => runtime.uid), [0, 65534]);
  // Git refuses a root command in the actor-owned checkout as dubious ownership unless that one checkout is trusted.
  const gitConfig = (env) => Object.fromEntries(Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]));
  const setup = called.find(({ command }) => command === "pnpm install --frozen-lockfile").env;
  assert.deepEqual(gitConfig(setup), { "log.date": "iso-strict-local", "safe.directory": realpathSync(f.checkout) });
  const laneEnv = called.find(({ command }) => command.startsWith("pnpm --filter api")).env;
  assert.deepEqual(gitConfig(laneEnv), { "log.date": "iso-strict-local" }, "actor lanes trust nothing extra");
  const failing = (command, args, options) => { called.push({ command: [command, ...args].join(" "), uid: options.uid }); return command === "service" ? { ...PASS, exitCode: 1 } : PASS; };
  called.length = 0;
  const blocked = runCloudHostPlan({ ...fixture(t), lanes, uid: 0, gid: 0, contract, environment: { PATH: "/bin" }, run: failing, provision: () => {} });
  assert.deepEqual(called.map(({ command }) => command), ["service postgresql start"]);
  assert.ok(blocked.every((lane) => lane.exitCode === null && /root setup: service postgresql start/.test(lane.notRun)));
  called.length = 0;
  runCloudHostPlan({ ...fixture(t), lanes, uid: 1000, gid: 1000, contract, environment: { PATH: "/bin" }, run, provision: () => {} });
  assert.ok(called.every(({ command, uid }) => !command.startsWith("service") && uid === 1000), "a non-root host account starts nothing as root");
});

test("ISS-15038 the API test environment comes from the shipped recipe, and a recipe without one refuses the lane", async () => {
  const { apiTestEnvironment } = await import("./cloud-validation-host.mjs");
  const provider = JSON.parse(readFileSync(new URL("../../../../vibe-closedloop-provider/provider.json", import.meta.url), "utf8"));
  const recipe = provider.data.recipes.cloudValidation;
  assert.deepEqual(apiTestEnvironment({ PATH: "/bin", AWS_ACCESS_KEY_ID: "AKIAHOSTKEY000000000", AWS_DEFAULT_REGION: "us-east-1" }, recipe),
    { PATH: "/bin", AWS_REGION: "", AWS_EXECUTION_ENV: "" });
  assert.throws(() => apiTestEnvironment({ PATH: "/bin" }, { ...recipe, apiEnvironment: undefined }), /declares no API test environment/);
  const { root, cleanup } = makeHome("vibe-api-recipe-");
  try {
    const contract = { ...provider, data: { ...provider.data, recipes: { ...provider.data.recipes, cloudValidation: { ...recipe, apiEnvironment: undefined, rootServices: [] } } } };
    const ran = [];
    mkdirSync(path.join(root, "c"));
    mkdirSync(path.join(root, "w"));
    const [lane] = runCloudHostPlan({ checkout: path.join(root, "c"), directory: path.join(root, "w"), contract, uid: 1000, gid: 1000, provision: () => {},
      lanes: [{ name: "api", command: "pnpm --filter api test", apiTest: true }], environment: { PATH: "/bin" }, run: (...call) => { ran.push(call); return { exitCode: 0 }; } });
    assert.equal(lane.exitCode, null);
    assert.match(lane.notRun, /declares no API test environment; run in the remote heavy slot/);
    assert.deepEqual(ran, []);
  } finally { cleanup(); }
});

test("ISS-14476 the host runner runs the shipped reporter from the exact tool commit on its own lane directory", (t) => {
  const { root, home, cleanup } = makeHome("vibe-host-reporter-");
  t.after(cleanup);
  const checkout = path.join(root, "checkout");
  const scripts = path.join(checkout, "plugins/vibe-closedloop/lib/vibe/scripts");
  mkdirSync(scripts, { recursive: true });
  writeFileSync(path.join(scripts, "cloud-outcome-artifact.mjs"), "export const helper = 'shipped';\n");
  writeFileSync(path.join(scripts, "cloud-outcome-writer.mjs"), "import { helper } from './cloud-outcome-artifact.mjs';\n"
    + "console.log(JSON.stringify({ helper, spec: JSON.parse(Buffer.from(process.argv[2], 'base64url')), lanes: process.argv[3], cwd: process.cwd() }));\n");
  git(root, ["init", "--quiet", checkout], home);
  git(checkout, ["add", "-A"], home);
  git(checkout, ["-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "--quiet", "-m", "tool"], home);
  const tool = git(checkout, ["rev-parse", "HEAD"], home);
  writeFileSync(path.join(scripts, "cloud-outcome-writer.mjs"), "console.log('uncommitted writer');\n");
  const artifact = { kind: "validation-outcomes", branch: "vibe-validation-results/fixture", path: ".vibe-validation-outcomes-0123456789abcdef.json" };
  const reporter = { tool, root: "plugins/vibe-closedloop", files: ["cloud-outcome-artifact.mjs", "cloud-outcome-writer.mjs"],
    key: "e".repeat(64), repository: "example/app", probe: -1, frozen: [], artifact };
  const plan = { commit: "c".repeat(40), lanes: [{ name: "setup:repo-bootstrap" }, { name: "api" }], reporter };
  const lanes = path.join(root, "vibe-lane-results-abc123");
  const report = runHostReporter(checkout, plan, lanes);
  assert.equal(report.exitCode, 0, report.stderrTail);
  assert.deepEqual(JSON.parse(report.stdoutTail), { helper: "shipped", lanes, cwd: realpathSync(checkout),
    spec: { key: "e".repeat(64), commit: "c".repeat(40), repository: "example/app", names: ["setup:repo-bootstrap", "api"], combined: [], probe: -1, frozen: [], artifact } },
    "the committed writer, not the working copy, runs in the checkout with the identity built from the plan and the lane directory");
  assert.deepEqual(readdirSync(path.join(checkout, ".git")).filter((name) => name.startsWith("vibe-outcomes-host-")), [], "the private reporter copy is removed");
  for (const bad of [{ ...reporter, tool: "b".repeat(40) }, { ...reporter, files: ["cloud-outcome-artifact.mjs"] },
    { ...reporter, files: [...reporter.files, "../escape.mjs"] }, { ...reporter, root: "../plugins" }, { ...reporter, key: "short" }]) {
    assert.throws(() => runHostReporter(checkout, { ...plan, reporter: bad }, lanes), /valid shipped reporter|cannot read reporter file/);
  }
});

test("ISS-14799 the managed brief's reporter publishes one exact file from a shallow checkout", async (t) => {
  const { cloudHostInstruction } = await import("./cloud-validation-environment.mjs");
  const { hostReporter, reporterFiles } = await import("./cloud-outcome-instruction.mjs");
  const { artifactPointer, checkOutcomeArtifact, MISSING_RESULT_BRANCH, readOutcomeReport } = await import("./cloud-outcome-artifact.mjs");
  const { writeHostLaneFiles } = await import("./cloud-validation-host.mjs");
  const { toolingRoot } = await import("./cloud-validation-recipes.mjs");
  const f = makeHome("vibe-brief-publish-");
  t.after(f.cleanup);
  const repository = "example/widgets";
  const remote = `ssh://git@github.com/${repository}.git`;
  const source = path.join(f.root, "source");
  const files = Object.fromEntries(reporterFiles().map((name) =>
    [`${toolingRoot}/lib/vibe/scripts/${name}`, readFileSync(new URL(name, import.meta.url))]));
  const { origin } = makeCheckout({ ...f, checkout: source, remoteUrl: remote, files });
  git(source, ["commit", "--allow-empty", "-m", "validated"], f.home);
  git(source, ["push", origin, "HEAD:main"], f.home);
  const worktree = path.join(f.root, "shallow");
  git(f.root, ["clone", "--quiet", "--depth", "1", "file://" + origin, worktree], f.home);
  const inCloud = (...args) => git(worktree, args, f.home);
  const inOrigin = (...args) => git(origin, args, f.home);
  assert.equal(inCloud("rev-parse", "--is-shallow-repository"), "true");
  inCloud("remote", "set-url", "origin", remote);
  inCloud("remote", "set-url", "--push", "origin", origin);
  // Keep the real GitHub-shaped fetch URL for the provenance check. Local SSH serves the bare repo's real refs.
  writeFileSync(path.join(worktree, ".git", "fixture-upload-pack"), "#!/usr/bin/env node\n" +
    `require("node:child_process").execFileSync("git", ["upload-pack", ${JSON.stringify(origin)}], { stdio: "inherit" });\n`,
    { mode: 0o700 });

  const commit = inCloud("rev-parse", "HEAD"), key = "a".repeat(64);
  const tool = { commit, ref: "refs/heads/main" };
  const lanes = ["one", "two", "three"].map((name) => ({ name, command: "node --version" }));
  const emptyStream = path.join(f.root, "empty-stream");
  writeFileSync(emptyStream, "");
  const directory = writeHostLaneFiles(realpathSync(osTmpDir()), lanes.map(({ name }) => ({
    name, exitCode: 0, stdoutTail: "", stderrTail: "", diagnosis: "",
    streamFiles: { stdout: emptyStream, stderr: emptyStream },
  })));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const publishFromBrief = (resultArtifact) => {
    const request = { repository, commit, resultArtifact };
    const brief = cloudHostInstruction({ tool, affected: [] }, {
      lanes, commit, reporter: hostReporter(request, lanes, key),
    });
    const plan = readHostPlan(brief);
    assert.ok(plan.reporter, "the readable host plan carries the pinned reporter");
    return runHostReporter(worktree, plan, directory, (binary, args, options) => spawnSync(binary, args, {
      ...options, env: { ...gitEnv(f.home), CLAUDE_CODE_REMOTE: "true", GIT_SSH_VARIANT: "simple",
        GIT_SSH_COMMAND: ".git/fixture-upload-pack" },
    }));
  };
  const artifact = { kind: "validation-outcomes", branch: "vibe-validation-results/brief-fixture",
    path: ".vibe-validation-outcomes-0123456789abcdef.json" };
  const report = publishFromBrief(artifact);
  assert.equal(report.exitCode, 0, report.stderrTail);
  const pointer = artifactPointer(report.stdoutTail, { resultArtifact: artifact });
  assert.ok(pointer.commit, report.stdoutTail);
  assert.equal(inOrigin("rev-parse", "refs/heads/" + artifact.branch), pointer.commit);
  assert.equal(inOrigin("rev-list", "--parents", "-n", "1", pointer.commit), pointer.commit + " " + commit);
  assert.equal(inOrigin("diff-tree", "--no-commit-id", "--name-only", "-r", pointer.commit), artifact.path);
  const bytes = inOrigin("cat-file", "blob", pointer.commit + ":" + artifact.path) + "\n";
  assert.equal(createHash("sha256").update(bytes).digest("hex"), pointer.sha256);
  assert.equal(JSON.parse(bytes).version, 1);
  assert.equal(inCloud("status", "--porcelain"), "");

  const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
  const wrong = { ...artifact, branch: "refs/heads/" + artifact.branch + " ", path: artifact.path + "\t" + secret };
  const rejected = publishFromBrief(wrong);
  assert.equal(rejected.exitCode, 1);
  const expected = /branch="refs\/heads\/vibe-validation-results\/brief-fixture " path="\.vibe-validation-outcomes-0123456789abcdef\.json\\t<redacted>"/;
  assert.throws(() => checkOutcomeArtifact({ resultArtifact: wrong }), expected);
  assert.throws(() => checkOutcomeArtifact({ resultArtifact: { ...artifact, branch: artifact.branch + "\n" } }), /\\n"/);
  assert.ok(!rejected.stdoutTail.includes(secret));
  assert.throws(() => readOutcomeReport(rejected.stdoutTail, { resultArtifact: artifact }, { key, names: lanes.map(({ name }) => name) },
    () => { throw Object.assign(new Error("fixture branch missing"), { code: MISSING_RESULT_BRANCH }); }), expected);
  assert.equal(inOrigin("for-each-ref", "--format=%(refname)", "refs/heads/vibe-validation-results"), "refs/heads/" + artifact.branch);
  assert.equal(inOrigin("rev-parse", "refs/heads/" + artifact.branch), pointer.commit);
});

test("ISS-14476 the runner prints the reporter line before the lane pointer, so a cut tool result keeps the record", () => {
  const record = "VIBE_OUTCOMES_V1 " + "A".repeat(300);
  const lines = hostResultLines("/tmp/vibe-lane-results-abc123", 4, { exitCode: 0, stdoutTail: record + "\n", stderrTail: "" });
  assert.deepEqual(lines, [{ line: record }, { line: hostLanesLine("/tmp/vibe-lane-results-abc123", 4) }]);
  assert.ok(lines.map(({ line }) => line).join("\n").slice(0, 400).includes(record), "the whole record sits inside the first 400 characters");
  const failed = hostResultLines("/tmp/vibe-lane-results-abc123", 4, { exitCode: 1, stdoutTail: "", stderrTail: "denied" });
  assert.deepEqual(failed.map(({ line, error }) => [line.split(" ")[0], Boolean(error)]), [["CLOUD_HOST_REPORTER_FAILED", true], ["CLOUD_HOST_LANES", false]]);
  assert.deepEqual(hostResultLines("/tmp/vibe-lane-results-abc123", 4), [{ line: hostLanesLine("/tmp/vibe-lane-results-abc123", 4) }]);
});

test("ISS-14476 the host runner writes its own output file before its exit file", (t) => {
  const { root, cleanup } = makeHome("vibe-host-files-");
  t.after(cleanup);
  const runner = path.join(root, "vibe-validation-host-x.mjs");
  writeHostRunFiles(runner, "CLOUD_HOST_LANES {}\nVIBE_OUTCOMES_V1 x\n", 0);
  assert.equal(readFileSync(runner + ".out", "utf8"), "CLOUD_HOST_LANES {}\nVIBE_OUTCOMES_V1 x\n");
  assert.equal(readFileSync(runner + ".exit", "utf8"), "0\n");
  assert.ok(statSync(runner + ".exit").mtimeMs >= statSync(runner + ".out").mtimeMs);
  assert.equal(existsSync(runner), false);
});

test("ISS-14476 every lane's port lease is released after the plan finishes and when a lane throws", (t) => {
  const released = [];
  let next = 0;
  const allocate = () => { const id = next++; return { first: 40000 + id * 10, last: 40009 + id * 10, release: () => released.push(id) }; };
  const lanes = [{ name: "one", command: "node a.cjs" }, { name: "two", command: "node b.cjs" }];
  runCloudHostPlan({ ...fixture(t), lanes, uid: 1000, gid: 1000, environment: { PATH: "/bin" }, run: () => PASS, provision: () => {}, allocate });
  assert.deepEqual(released.sort(), [0, 1], "a finished plan releases each lane's lease");
  released.length = 0;
  next = 0;
  const throwing = () => { throw new Error("lane runner crashed"); };
  assert.throws(() => runCloudHostPlan({ ...fixture(t), lanes, uid: 1000, gid: 1000, environment: { PATH: "/bin" }, run: throwing, provision: () => {}, allocate }), /lane runner crashed/);
  assert.deepEqual(released.sort(), [0, 1], "a throwing lane still releases every reserved lease");
});

test("an install failure leaves every mutation lane unrun with Git's diagnostic", (t) => {
  const install = { name: "setup:mutation-runner", command: "install pinned mutation runner", prerequisite: true,
    mutationSetup: { commit: "a".repeat(40), ref: "refs/heads/missing" } };
  const plan = { lanes: [install, ...["mutation-one", "mutation-two"].map(name => ({ name, command: "node missing-runner.mjs" }))] };
  const stderrTail = "fatal: couldn't find remote ref refs/heads/missing";
  const calls = [];
  const setup = runCloudHostPlan({ ...fixture(t), lanes: hostPhaseLanes(plan, "setup"), uid: 1000, gid: 1000,
    run(binary, args) {
      assert.equal(binary, "git");
      const action = args[0] === "-C" ? args[2] : args[0];
      calls.push(action);
      return action === "fetch" ? { ...FAIL, exitCode: 128, stderrTail } : PASS;
    },
  });
  const lanes = mergeHostPhases(plan, setup, () => assert.fail("a mutation lane ran after failed setup"));
  assert.deepEqual(calls, ["init", "fetch"]);
  assert.equal(lanes[0].exitCode, 128);
  for (const lane of lanes.slice(1)) {
    assert.equal(lane.exitCode, null);
    assert.match(lane.notRun, /prerequisite setup:mutation-runner failed: git .*fetch/);
    assert.ok(lane.notRun.endsWith(stderrTail), lane.notRun);
  }
});

test("ISS-14476 setup and the requested lanes run as two runner calls, and a failed setup leaves each requested lane not run", () => {
  const plan = { lanes: [{ name: "setup:repo-bootstrap", prerequisite: true }, { name: "setup:workspace:a", prerequisite: true }, { name: "api" }] };
  assert.deepEqual(hostPhaseLanes(plan, "setup").map(({ name }) => name), ["setup:repo-bootstrap", "setup:workspace:a"]);
  assert.deepEqual(hostPhaseLanes(plan, "lanes").map(({ name }) => name), ["api"]);
  const setup = [{ name: "setup:repo-bootstrap", exitCode: 0 }, { name: "setup:workspace:a", exitCode: 0 }];
  let ran = 0;
  assert.deepEqual(mergeHostPhases(plan, setup, () => { ran++; return [{ name: "api", exitCode: 0 }]; }).map(({ name, exitCode }) => [name, exitCode]),
    [["setup:repo-bootstrap", 0], ["setup:workspace:a", 0], ["api", 0]]);
  assert.equal(ran, 1);
  const failed = mergeHostPhases(plan, [{ name: "setup:repo-bootstrap", exitCode: 1 }, { name: "setup:workspace:a", exitCode: null }], () => { ran++; return []; });
  assert.equal(ran, 1, "the requested lanes never run after a failed setup");
  assert.deepEqual([failed[2].name, failed[2].exitCode, failed[2].notRun], ["api", null, "prerequisite setup:repo-bootstrap failed"]);
});

test("ISS-14476 each lane and the root service start report their wall time as they end", (t) => {
  let clock = 0;
  const now = () => clock;
  const run = (command) => { clock += command === "service" ? 4_000 : 61_400; return PASS; };
  const times = [];
  const contract = { data: { recipes: { cloudValidation: { rootServices: ["postgresql"] } } } };
  const lanes = [{ name: "setup:repo-bootstrap", command: "pnpm install --frozen-lockfile", prerequisite: true }, { name: "api", command: "pnpm --filter api test" }];
  runCloudHostPlan({ ...fixture(t), lanes, uid: 0, gid: 0, contract, environment: { PATH: "/bin" }, run, provision: () => {}, now,
    onLane: (result, seconds) => times.push(hostTimeLine(result, seconds)) });
  assert.deepEqual(times, [
    'CLOUD_HOST_LANE_TIME {"name":"root services","exitCode":0,"seconds":4}',
    'CLOUD_HOST_LANE_TIME {"name":"setup:repo-bootstrap","exitCode":0,"seconds":61}',
    'CLOUD_HOST_LANE_TIME {"name":"api","exitCode":0,"seconds":61}',
  ]);
});

test("ISS-14476 root setup runs the package repair once before any lane: a failure stops every lane with its reason, and a repair with nothing to finish stays out of the lane list", (t) => {
  const lanes = [{ name: "unit", command: "pnpm test" }];
  const plan = (repaired, extra = {}) => {
    const calls = [], timed = [];
    const observed = runCloudHostPlan({ ...fixture(t), lanes, uid: 0, gid: 0, environment: { PATH: "/bin" }, run: () => PASS, provision: () => {},
      repair: () => { calls.push(1); return repaired; }, onLane: (lane) => timed.push([lane.name, lane.exitCode]), ...extra });
    return { calls: calls.length, timed: timed.filter(([name]) => name.startsWith("root ")), lanes: observed.map(({ exitCode, notRun }) => [exitCode, notRun ?? null]) };
  };
  assert.deepEqual(plan({ exitCode: 1, partlyInstalled: ["zsh:unpacked"], detail: "exit 1; dpkg --configure -a failed" }),
    { calls: 1, timed: [["root package repair", 1]], lanes: [[null, "prerequisite root setup: package repair failed: exit 1; dpkg --configure -a failed"]] });
  assert.deepEqual(plan({ exitCode: 0, partlyInstalled: ["zsh:unpacked"], detail: "" }), { calls: 1, timed: [["root package repair", 0]], lanes: [[0, null]] },
    "a repair that finished packages is reported and the lanes run");
  assert.deepEqual(plan({ exitCode: 0, partlyInstalled: [], detail: "" }), { calls: 1, timed: [], lanes: [[0, null]] });
  assert.deepEqual(plan(null, { provisioned: true }), { calls: 0, timed: [], lanes: [[0, null]] }, "the lanes phase does not repair again");
  assert.deepEqual(plan(null, { uid: 1000, gid: 1000 }), { calls: 0, timed: [], lanes: [[0, null]] }, "a non-root runner does not repair");
});

// ISS-15038: in session cse_01H58iaeEVzoR7WVfUQooHjt test-ci and its setup exited 0 and the runner printed its record,
// but behind its CLOUD_HOST_LANE_TIME lines, so the condensed log cut the record ("[+296 chars]"); the agent's final
// message held prose, not the record, and validate refused the result for lack of machine outcome evidence.
test("ISS-15038 the managed brief reads the runner's record in its own short call, so lane timing lines cannot push it past the run log's cut", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { fileURLToPath } = await import("node:url");
  const { parseValidationResult, validateCommit } = await import("./cloud-worker.mjs");
  const { NO_EXECUTOR } = await import("./cloud-routines.mjs");
  const { assertPolicyAdvisory, capturePolicyStderr } = await import("../../../skills/vibe/scripts/policy-refusal-guard-test-support.mjs");
  const { MACHINE_OUTCOMES } = await import("./cloud-outcome-artifact.mjs");
  const { hostReporter, outcomeInstruction } = await import("./cloud-outcome-instruction.mjs");
  const { cloudHostInstruction } = await import("./cloud-validation-environment.mjs");
  const { writeHostLaneFiles } = await import("./cloud-validation-host.mjs");
  const f = makeHome("vibe-host-record-read-");
  t.after(f.cleanup);
  const repository = "closedloop-ai/claude-plugins";
  const { worktree, env } = reporterCheckout(f, repository);
  const commit = git(worktree, ["rev-parse", "HEAD"], f.home), key = createHash("sha256").update(worktree).digest("hex");
  const request = { worktree, provider: "claude", model: "claude-opus-5-5", repository, branch: "main", commit,
    lanes: [{ name: "test-ci", command: "pnpm test:ci" }] };
  const host = fixture(t);
  const lanes = request.lanes.map(({ name }) => {
    const streams = { stdout: path.join(host.directory, name + ".stdout"), stderr: path.join(host.directory, name + ".stderr") };
    for (const file of Object.values(streams)) writeFileSync(file, "private lane output\n");
    return { name, exitCode: 0, stdoutTail: "", stderrTail: "", diagnosis: "", streamFiles: streams };
  });
  const directory = writeHostLaneFiles(realpathSync(tmpdir()), lanes);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const spec = Buffer.from(JSON.stringify({ key, commit, repository, names: lanes.map(({ name }) => name), combined: [], probe: -1, frozen: [] })).toString("base64url");
  const record = execFileSync(process.execPath, [fileURLToPath(new URL("./cloud-outcome-writer.mjs", import.meta.url)), spec, directory],
    { cwd: worktree, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  assert.match(record, /^VIBE_OUTCOMES_V1 \S+$/);
  const tool = { commit: "2fc9d54e8c726c16a042eb129f8a1e99d0ecefbe", ref: "refs/heads/main" };
  const runnerDirectory = "/tmp/vibe-validation-host-" + key.slice(0, 16);
  mkdirSync(runnerDirectory, { mode: 0o700 });
  t.after(() => rmSync(runnerDirectory, { recursive: true, force: true }));
  const target = path.join(runnerDirectory, "cloud-validation-host.mjs");
  // The lanes call's output file as that session's runner wrote it: timing lines first, then the record.
  writeFileSync(target + ".out", [
    'CLOUD_HOST_LANE_TIME {"name":"root services","exitCode":0,"seconds":0}',
    'CLOUD_HOST_LANE_TIME {"name":"test-ci","exitCode":0,"seconds":77}',
    record, `CLOUD_HOST_LANES ${directory} 1`].join("\n") + "\n");
  const brief = cloudHostInstruction({ tool, affected: [] }, { lanes: request.lanes, commit, reporter: hostReporter(request, request.lanes, key) }) +
    "\n\n" + outcomeInstruction(request, request.lanes, key, true);
  const read = /`(grep -m1 [^`]+)`/.exec(brief)?.[1];
  assert.ok(read, "the brief names its own call that prints only the record");
  const printed = execFileSync("bash", ["-c", read], { cwd: worktree, encoding: "utf8" });
  assert.equal(printed.trim(), record);
  const cut = (line) => line.slice(0, 380) + ` [+${line.length - 380} chars]`;
  const log = [
    `[2026-12-02T22:03:33.519538Z] tool_result: ${cut(readFileSync(target + ".out", "utf8").replaceAll("\n", " "))}`,
    `[2026-12-02T22:03:36.000000Z] tool_result: ${printed.trim()}`,
    "[2026-12-02T22:03:43.839311Z] assistant: Lanes: test-ci exit 0. git status --porcelain: empty.",
  ].join("\n");
  const parse = (text) => parseValidationResult(text, request, { managedHost: true, outcomeTransport: MACHINE_OUTCOMES, requestKey: key });
  const missingLog = log.split("\n").filter((line) => !line.includes(`tool_result: ${printed.trim()}`)).join("\n");
  const stderr = capturePolicyStderr(t);
  const missing = parse(missingLog);
  assert.equal(missing.verification, "unverified");
  assert.equal(missing.missingPublication, true);
  assert.equal(missing.partial, true);
  assert.equal(missing.passed, false);
  assert.deepEqual(missing.lanes.map(({ name, exitCode }) => ({ name, exitCode })), [{ name: "test-ci", exitCode: null }]);
  assertPolicyAdvisory(stderr(), "CLOUD_VALIDATION_UNVERIFIED", /requires machine outcome evidence/, /rerun the missing validation/);
  const result = parse(log);
  assert.deepEqual(result.lanes.map(({ name, passed }) => ({ name, passed })), [{ name: "test-ci", passed: true }]);
  assert.equal(result.passed, true);

  let launches = 0;
  const remote = (action) => {
    if (action === "create" || action === "update") return { trigger: { id: "routine_fixture", mcp_connections: [] } };
    if (action === "run") return { run_id: `run-${++launches}`, session_id: `session-${launches}` };
    if (action === "list_runs") return { data: [{ id: `run-${launches}`, session_id: `session-${launches}`, status: "completed" }] };
    if (action === "get_run_log") return { log: missingLog + "\n[2026-12-02T22:03:50.000000Z] result: success is_error=false turns=2: Finished." };
    assert.fail(`unexpected remote action ${action}`);
  };
  const retryRequest = { ...request, runtimeTool: tool, claudeEnvironment: "env_01TestRequest", pollMs: 1000 };
  const options = { home: f.home, remote, executor: NO_EXECUTOR, sleep: async () => {},
    toolInspector: (_worktree, _tool, inspect) => inspect(file => readFileSync(new URL(path.basename(file), import.meta.url), "utf8")) };
  const first = await validateCommit(retryRequest, options);
  assert.equal(first.verification, "unverified");
  assert.equal(first.sessionId, "session-1");
  const replacement = await validateCommit(retryRequest, options);
  assert.equal(replacement.sessionId, "session-2");
  assert.equal(launches, 2);
});
test("host failures stay visible without a reporter and remove secrets", () => {
  assert.equal(hostFailureLine({ name: "test", exitCode: 0 }), null);
  assert.match(hostFailureLine({ name: "control", exitCode: 78, stderrTail: "control-lane: python3 loopback fallback failed" }),
    /^CLOUD_HOST_LANE_FAILED control \(exit 78\): control-lane: python3 loopback fallback failed$/);
  assert.match(hostFailureLine({ name: "test", exitCode: null, notRun: "prerequisite install failed" }), /prerequisite install failed/);
  const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
  const line = hostFailureLine({ name: "install", exitCode: 17, stderrTail: `fatal: package download failed\nGITHUB_TOKEN=${token}` });
  assert.match(line, /fatal: package download failed/);
  assert.ok(!line.includes(token) && !line.includes("\n") && line.length < 400);
});

test("ISS-15850 lane launch reports a real child spawn failure as exit 127", async t => {
  const { scanText } = await import("../../../skills/vibe/scripts/policy-refusal-guard.mjs");
  const source = readFileSync(new URL("./cloud-validation-host.mjs", import.meta.url), "utf8");
  const group = /const LANE_GROUP = [\s\S]+?\}`;/m.exec(source)?.[0];
  assert.ok(group);
  assert.deepEqual(scanText("cloud-validation-host.mjs", group).filter(site => site.class === "POLICY"), []);
  const { directory } = fixture(t);
  const failed = runLaneGroup(path.join(directory, "missing-program"), [], { cwd: directory, encoding: "utf8" }, { timeout: 1000 });
  assert.equal(failed.exitCode, 127);
  assert.match(failed.stderrTail, /ENOENT/);
});


test("the shared setup distribution wins over the image Node for ordinary actors", (t) => {
  const { directory } = fixture(t);
  const shared = path.join(directory, "opt", "vibe-node24", "bin");
  mkdirSync(shared, { recursive: true, mode: 0o755 });
  writeFileSync(path.join(shared, "node"), "#!/bin/sh\necho v24.12.0\n", { mode: 0o755 });
  const fallback = path.join(directory, "image-node22");
  mkdirSync(fallback);
  writeFileSync(path.join(fallback, "node"), "#!/bin/sh\necho v22.9.0\n", { mode: 0o755 });
  const env = cloudHostEnvironment({ PATH: fallback }, directory, directory, shared);
  const result = spawnSync("node", ["--version"], { env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), "v24.12.0");
});


test("host argv diagnostics identify the rejected word and rule without running the lane", (t) => {
  const lane = { name: "setup:repo-bootstrap", command: "./scripts/bootstrap.sh", prerequisite: true };
  const f = fixture(t);
  const report = (target, contract) => runCloudHostPlan({ ...f, lanes: [target], contract, uid: 1000, gid: 1000,
    run(file) {
      assert.equal(file, lane.command);
      return PASS;
    } });
  assert.throws(() => report(lane), /setup:repo-bootstrap rejected word "\.\/scripts\/bootstrap.sh": entry point must be on the runner's allowlist/);
  assert.match(report({ name: "unit", command: "node --test \"unit.test.mjs" })[0].notRun, /unit rejected word "unit.test.mjs": literal argv requires closing quotes/);
  assert.match(report({ name: "unit", command: "node --test remapped;path" })[0].notRun, /unit rejected word "remapped;path": only literal workspace arguments/);
  const contract = { data: { recipes: { bootstrap: { command: lane.command } } } };
  assert.equal(report(lane, contract)[0].exitCode, 0);
});

test("a refused lane is not run with its reason and the lanes after it still run", (t) => {
  const calls = [];
  const ended = [];
  const results = runCloudHostPlan({ ...fixture(t), uid: 1000, gid: 1000,
    lanes: [{ name: "first", command: "node first.mjs" }, { name: "piped", command: "node two.mjs | tee out" }, { name: "last", command: "node last.mjs" }],
    run(program, args) { calls.push([program, ...args]); return PASS; }, onLane: ({ name }) => ended.push(name) });
  assert.deepEqual(results.map(({ name, exitCode }) => [name, exitCode]), [["first", 0], ["piped", null], ["last", 0]]);
  assert.match(results[1].notRun, /lane piped rejected word "\|"/);
  assert.doesNotMatch(results[1].notRun, /killed|interrupted/);
  assert.deepEqual(calls, [["node", "first.mjs"], ["node", "last.mjs"]]);
  assert.deepEqual(ended, ["first", "piped", "last"]);
});

test("a comma reaches the program as one argument and shell control characters are refused", (t) => {
  const calls = [];
  const run = command => runCloudHostPlan({ ...fixture(t), uid: 1000, gid: 1000, lanes: [{ name: "unit", command }],
    run(program, args, options) { calls.push({ argv: [program, ...args], shell: options.shell }); return PASS; } })[0];
  assert.equal(run("node check.mjs --only=a,b 'c, d'").exitCode, 0);
  assert.deepEqual(calls, [{ argv: ["node", "check.mjs", "--only=a,b", "c, d"], shell: undefined }]);
  for (const word of ["a,b;c", "a,$(id)", "a,`id`", "a|b", "a&b", "a>b", "a<b", "$HOME,b", "a,\\b", "'a,\nb'"]) {
    assert.match(run(`node check.mjs ${word}`).notRun ?? "", /rejected word/, word);
  }
  assert.equal(calls.length, 1);
});

test("managed web identity rejects missing and empty required keys before the container runs", (t) => {
  const f = fixture(t);
  const lanes = [
    { name: "unit", command: "node --version" },
    { name: "web", command: "pnpm e2e:containerized", container: true },
    { name: "list", command: "e2e/run-containerized.sh -- --list", container: true },
  ];
  const contract = { data: { recipes: { e2e: { containerIdentity: [
    "FIXTURE_MISSING", "FIXTURE_EMPTY", "FIXTURE_PRESENT", { name: "FIXTURE_OPTIONAL", required: false },
  ] } } } };
  const calls = [];
  const result = runCloudHostPlan({ ...f, contract, lanes, uid: 1000, gid: 1000,
    environment: { PATH: "/bin", FIXTURE_EMPTY: "   ", FIXTURE_PRESENT: "private-fixture-value" },
    containerCommand: command => [command, command.endsWith("--list") ? ["--", "--list"] : []],
    containerResult: outcome => outcome,
    run(command, args, { env }) {
      calls.push(command);
      if (command === "node") assert.equal(env.FIXTURE_PRESENT, undefined);
      return PASS;
    },
  });
  assert.deepEqual(calls, ["node", lanes[2].command]);
  assert.deepEqual(result.map(lane => lane.exitCode), [0, 78, 0]);
  assert.match(result[1].diagnosis, /lane web requires FIXTURE_MISSING, FIXTURE_EMPTY before stack startup/);
  assert.doesNotMatch(JSON.stringify(result), /FIXTURE_OPTIONAL|private-fixture-value/);
});

test("ISS-16226 AC-131 a database setup exit is not evidence that its selected test ran", async t => {
  const { databaseIntegrationSetup } = await import("./cloud-database-integration.mjs");
  const f = fixture(t);
  const runLine = "node test.cjs";
  const command = runLine + " selected.test.js";
  writeFileSync(path.join(f.checkout, "test.cjs"), 'console.log(process.argv[2]); process.exitCode = Number(process.argv[3] || 0);\n');
  for (const [condition, expected] of [["false", null], ["true", 0]]) {
    const source = `if ${condition}; then\n  ${runLine}\nfi\necho teardown\n`;
    writeFileSync(path.join(f.checkout, "setup.sh"), source);
    const databaseSetup = databaseIntegrationSetup({ script: "setup.sh", run: runLine }, command.split(" "), () => source);
    const warnings = [];
    const [result] = runCloudHostPlan({ ...f, lanes: [{ name: "integration", command, databaseSetup }], startServices: false,
      onWarning: line => warnings.push(line),
      run(binary, args, options) {
        if (binary !== "bash") return PASS;
        const output = spawnSync(binary, args, { cwd: options.cwd, env: options.env, encoding: "utf8" });
        return { exitCode: output.status, stdoutTail: output.stdout, stderrTail: output.stderr, diagnosis: "" };
      },
    });
    assert.equal(result.exitCode, expected);
    assert.match(result.stdoutTail, /teardown/);
    if (expected === null) {
      assert.match(result.notRun, /no selected test result was seen/);
      assert.match(warnings.join("\n"), /CLOUD_DATABASE_TEST_UNSEEN/);
    } else {
      assert.match(result.stdoutTail, /selected\.test\.js/);
      assert.deepEqual(warnings, []);
    }
  }
});

test("ISS-16226 AC-134 later phases use the setup checkout from any directory", async t => {
  const { cloudHostCheckout } = await import("./cloud-validation-host.mjs");
  const { cloudFailureDetail } = await import("./cloud-validation-log.mjs");
  const f = makeHome("vibe-host-checkout-");
  t.after(f.cleanup);
  const checkout = path.join(f.root, "source");
  makeCheckout({ ...f, checkout, remoteUrl: "https://github.com/example/widgets", files: { "source.txt": "fixture" } });
  const plan = { commit: git(checkout, ["rev-parse", "HEAD"], f.home) };
  const runner = path.join(checkout, "tools", "runner.mjs");
  mkdirSync(path.dirname(runner));
  assert.equal(cloudHostCheckout(runner, plan, "setup", f.root), realpathSync(checkout));
  assert.equal(cloudHostCheckout(runner, plan, "lanes", f.root), realpathSync(checkout));
  git(checkout, ["commit", "--allow-empty", "-m", "different commit"], f.home);
  assert.throws(() => cloudHostCheckout(runner, plan, "lanes", f.root), /differs from the exact validation commit/);
  const cause = "CLOUD_HOST_UNAVAILABLE: cloud host plan checkout differs from the exact validation commit";
  assert.equal(cloudFailureDetail(`tool_result: ${cause}\ntool_result: CLOUD_HOST_UNAVAILABLE: the managed lanes runner never started`), cause);
});
