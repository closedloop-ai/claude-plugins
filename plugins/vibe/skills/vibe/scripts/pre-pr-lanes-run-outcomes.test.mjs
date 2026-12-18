import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { bindChat } from "../../../lib/fleet-orchestrator/scripts/chat-binding.mjs";
import { fixture as fleetFixture, remoteConfig } from "../../fleet-orchestrator/scripts/fleet-test-support.mjs";
import { environmentalSkipProblem, laneRunOutcome, laneWaste, readLaneOutcomes, rerunOf, retryRemoteAdmission, runRemoteLaneQueue } from "./lane-outcomes.mjs";
import * as processIdentity from "../../../shared/process-identity.mjs";
import { evidenceFingerprint } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { desktopHarnessFixture, git, makeHome } from "./test-fixtures.mjs";
import { holdRunLog, waitForRunState } from "./run-log-test-fixture.mjs";

const SCRIPT = fileURLToPath(new URL("./pre-pr-lanes.mjs", import.meta.url));
const WORKER_CHECK = fileURLToPath(new URL("../../fleet-orchestrator/scripts/worker-check.mjs", import.meta.url));
const TIMEOUT = { timeout: 60_000 };

test("ISS-15803 busy remote admission backs off, stays not started and continues on the next grant", async () => {
  const holds = [];
  const attempts = [{ status: 75 }, { status: 75 }, { status: 0 }];
  const result = await retryRemoteAdmission(() => attempts.shift(), {
    sleep: async ms => holds.push(ms), notify: async event => { await Promise.resolve(); holds.push(event); },
  });
  assert.equal(result.status, 0);
  assert.deepEqual(holds.map(item => typeof item === "number" ? item : item.result),
    ["not-started", 1000, "not-started", 2000]);
  let calls = 0;
  const exhausted = await retryRemoteAdmission(() => { calls++; return { status: 75 }; }, { sleep: async () => {}, notify: () => {} });
  assert.equal(exhausted.status, 75);
  assert.equal(calls, 6);
  assert.equal((await retryRemoteAdmission(() => ({ status: 78 }), { sleep: () => assert.fail("not a busy slot") })).status, 78);
  const reported = [];
  const queue = await runRemoteLaneQueue(["busy", "next"], async lane => lane === "busy" ? 75 : 0,
    (lane, state) => reported.push([lane, state]));
  assert.equal(queue, 75);
  assert.deepEqual(reported, [["busy", "not-started"], ["next", "pass"]]);
});

/** A committed repository on a ticket branch, a lane report naming `lanes`, and the pre-pr-lanes CLI run in it. */
function lanes(t, lanes, { files = {} } = {}) {
  const { root, home, cleanup } = makeHome("vibe-lane-outcomes-");
  t.after(cleanup);
  const worktree = path.join(root, "wt");
  git(root, ["init", "--quiet", "--initial-branch=iss-42", worktree], home);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(worktree, file)), { recursive: true });
    writeFileSync(path.join(worktree, file), text);
  }
  git(worktree, ["add", "-A"], home);
  git(worktree, ["commit", "--quiet", "--allow-empty", "-m", "base"], home);
  const head = git(worktree, ["rev-parse", "HEAD"], home).trim();
  const report = path.join(root, "lanes.txt");
  writeFileSync(report, lanes.map((lane) => `    ${lane}\n`).join(""));
  const baseEnv = desktopHarnessFixture(root, { ...process.env, HOME: home, FLEET_HOME: "", LOCAL_HEAVY_BARRED: "", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" });
  const cli = (args, env = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 50_000, env: { ...baseEnv, ...env } });
  const run = (command, extra = [], env = {}) => cli(["run", "--worktree", worktree, "--head", head, "--command", command, "--report", report, ...extra], env);
  const check = (env = {}) => cli(["check", "--worktree", worktree, "--report", report], env);
  const records = () => {
    const file = path.join(worktree, ".git", "vibe-lane-results.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  };
  return { root, home, worktree, head, report, baseEnv, cli, run, check, records };
}

const touch = (file) => `node -e "require('node:fs').writeFileSync(${JSON.stringify(file).replaceAll('"', "'")}, 'ran')"`;

test("AC-1 AC-2 pre-pr-lanes.mjs run refuses every local lane with 78 on a host whose fleet config bars heavy work, recording nothing", TIMEOUT, (t) => {
  const repo = lanes(t, []);
  const ran = path.join(repo.root, "ran");
  const lane = touch(ran);
  const home = path.join(repo.root, "fleet");
  mkdirSync(path.join(home, "programs", "p1"), { recursive: true });
  writeFileSync(path.join(home, "current"), "p1\n");
  writeFileSync(path.join(home, "config.env"), "LOCAL_HEAVY_BARRED=1\n");
  writeFileSync(repo.report, `    ${lane}\n`);
  for (const [extra, env] of [[[], { FLEET_HOME: home }], [["--fleet-where", "local", "--fleet-orch", home, "--fleet-owner", "w1"], {}], [[], { LOCAL_HEAVY_BARRED: "1" }]]) {
    const barred = repo.run(lane, extra, env);
    assert.equal(barred.status, 78, barred.stderr);
    assert.match(barred.stderr, /^REFUSED-LANE .*: LOCAL_HEAVY_BARRED=1 in config\.env bars heavy work on this machine; run it with fleet\.sh <orchDir> remote slot heavy <owner> <dir> <command\.\.\.>; nothing recorded$/m);
    assert.equal(existsSync(ran), false, "the lane never started");
    assert.deepEqual(repo.records(), [], "nothing is recorded");
    const witness = repo.cli(["witness", "--worktree", repo.worktree, "--head", repo.head, "--command", lane], { ...env, ...(extra.length ? { FLEET_HOME: home } : {}) });
    assert.equal(witness.status, 78, "the record's own route is barred too: " + witness.stderr);
    assert.match(witness.stderr, /^REFUSED-LANE .*: LOCAL_HEAVY_BARRED=1 in config\.env bars heavy work on this machine; run it with fleet\.sh <orchDir> remote slot heavy/m);
    assert.equal(existsSync(ran), false, "the witnessed lane never started");
  }
  // A witness always runs here, so it takes no fleet option that could exempt it, and a background run is barred before it starts.
  for (const [command, extra] of [["witness", ["--fleet-where", "remote"]], ["run", ["--background"]], ["witness", ["--fleet-orch", path.join(repo.root, "empty")]]]) {
    const here = repo.cli([command, "--worktree", repo.worktree, "--head", repo.head, "--command", lane, ...extra], { FLEET_HOME: home });
    const refusal = command === "witness" ? 2 : 78;
    assert.equal(here.status, refusal, `${command}: ${here.stdout}${here.stderr}`);
    if (refusal === 2) assert.match(here.stderr, /witness runs here and takes no --fleet-/);
    assert.doesNotMatch(here.stdout, /LANE-STARTED/);
    assert.equal(existsSync(ran), false, `${command} ${extra.join(" ")} started nothing`);
  }
  // An unbarred host runs the lane and records its pass.
  writeFileSync(path.join(home, "config.env"), "LOCAL_HEAVY_BARRED=0\n");
  const ran2 = repo.run(lane, [], { FLEET_HOME: home, LOCAL_HEAVY_BARRED: "1" });
  assert.equal(ran2.status, 0, ran2.stderr);
  assert.equal(existsSync(ran), true);
  assert.deepEqual(repo.records().map((record) => record.result), ["pass"]);
});

test("AC-1 AC-2 with no FLEET_HOME, run reads the bar from the fleet home this chat is bound to", TIMEOUT, (t) => {
  const repo = lanes(t, []);
  const ran = path.join(repo.root, "ran");
  const lane = touch(ran);
  writeFileSync(repo.report, `    ${lane}\n`);
  const home = path.join(repo.root, "fleet");
  mkdirSync(path.join(home, "programs", "p1"), { recursive: true });
  writeFileSync(path.join(home, "config.env"), "LOCAL_HEAVY_BARRED=1\n");
  bindChat("lane-chat", home, "p1", { HOME: repo.home });
  const chat = { FLEET_HOME: undefined, CODEX_THREAD_ID: "lane-chat" };
  const barred = repo.run(lane, [], chat);
  assert.equal(barred.status, 78, barred.stderr);
  assert.match(barred.stderr, /^REFUSED-LANE .*: LOCAL_HEAVY_BARRED=1 in config\.env bars heavy work on this machine/m);
  assert.equal(existsSync(ran), false, "the lane never started");
  assert.deepEqual(repo.records(), []);
  // A fleet writer has its own chat, bound to nothing: the program whose board registers its worktree decides.
  const board = path.join(home, "programs", "p1", "board.json");
  writeFileSync(board, JSON.stringify({ writers: { w1: { worktree: repo.worktree } } }));
  const registered = repo.run(lane, [], { ...chat, CODEX_THREAD_ID: "writer-chat" });
  assert.equal(registered.status, 78, registered.stderr);
  assert.equal(existsSync(ran), false, "the writer's lane never started");
  // A chat and a worktree no program knows stay unbarred.
  writeFileSync(board, JSON.stringify({ writers: { w1: { worktree: path.join(repo.root, "elsewhere") } } }));
  const other = repo.run(lane, [], { ...chat, CODEX_THREAD_ID: "other-chat" });
  assert.equal(other.status, 0, other.stderr);
  assert.equal(existsSync(ran), true);
});

test("AC-1 like fleet.sh, a fleet home with no active program stops pre-pr-lanes.mjs run with exit 2 and its reason, recording nothing", TIMEOUT, (t) => {
  const repo = lanes(t, []);
  const ran = path.join(repo.root, "ran");
  const lane = touch(ran);
  writeFileSync(repo.report, `    ${lane}\n`);
  const home = path.join(repo.root, "fleet");
  mkdirSync(path.join(home, "programs", "p1"), { recursive: true });
  writeFileSync(path.join(home, "config.env"), "LOCAL_HEAVY_BARRED=1\n");
  const stopped = repo.run(lane, [], { FLEET_HOME: home });
  assert.equal(stopped.status, 2, stopped.stderr);
  assert.match(stopped.stderr, /no active program in .*: start one with fleet-home\.mjs start <slug>/);
  assert.doesNotMatch(stopped.stderr, /^\s+at /m, "a reason, not a stack trace");
  assert.equal(existsSync(ran), false);
  assert.deepEqual(repo.records(), []);
});

test("AC-1 a barred host does not refuse a lane sent along the remote route the refusal names", TIMEOUT, (t) => {
  const f = fleetFixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(path.join(f.orch, "config.env"), remoteConfig(f.root, "LOCAL_HEAVY_BARRED=1\n"));
  const lane = "pnpm test";
  const repo = lanes(t, [lane]);
  const env = { PATH: `${path.join(f.root, "bin")}${path.delimiter}${process.env.PATH}`, SLOT_LOCK_DIR: path.join(f.root, "locks") };
  const remote = repo.run(lane, ["--fleet-where", "remote", "--fleet-orch", f.orch, "--fleet-owner", "w1"], env);
  assert.doesNotMatch(remote.stderr, /REFUSED-LANE .*LOCAL_HEAVY_BARRED/, "the bar refuses only local heavy work");
  assert.notEqual(remote.status, 78, remote.stderr);
  assert.ok(existsSync(path.join(f.root, "ssh-args")), `the run went to the remote host: ${remote.stderr}`);
});

/** The fleet fixture's node shim, with e2e-lock's disk admission `check` refusing when `refuseDisk` is set. */
function refuseDiskAdmission(f) {
  const shim = path.join(f.root, "bin", "node");
  const text = readFileSync(shim, "utf8");
  writeFileSync(shim, text.replace("#!/usr/bin/env bash\n", '#!/usr/bin/env bash\nif [[ "$1" == *e2e-lock.mjs && "$2" == check ]]; then echo "docker disk below the floor" >&2; exit 1; fi\n'));
}

/** Only the fixture lane payload uses real Node; operational fleet calls still use the fixture shims. */
function runRealNodeEval(f) {
  const shim = path.join(f.root, "bin", "node");
  const script = readFileSync(shim, "utf8");
  writeFileSync(shim, script.replace("#!/usr/bin/env bash\n",
    `#!/usr/bin/env bash\nif [[ "$1" == -e ]]; then exec ${JSON.stringify(process.execPath)} "$@"; fi\n`));
}

test("AC-3 AC-4 a fleet slot refusal before the lane starts records no result and prints the reason; a real failure after admission records fail", TIMEOUT, (t) => {
  const f = fleetFixture();
  runRealNodeEval(f);
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const compose = "docker compose -f e2e/compose.yml up --build";
  const ran = path.join(f.root, "ran");
  const failing = 'node -e "process.exit(1)"';
  const repo = lanes(t, [touch(ran), compose, failing], { files: { "e2e/compose.yml": "services: {}\n" } });
  const fleet = ["--fleet-where", "local", "--fleet-orch", f.orch, "--fleet-owner", "w1"];
  const env = { PATH: `${path.join(f.root, "bin")}${path.delimiter}${process.env.PATH}`, SLOT_LOCK_DIR: path.join(f.root, "locks") };

  const load = repo.run(touch(ran), fleet, { ...env, FLEET_TEST_LOAD: "34", FLEET_TEST_CORES: "18" });
  assert.equal(load.status, 4, load.stderr);
  assert.match(load.stdout, /^REFUSED-LANE node -e .* \(fleet slot exit 4: the machine's load or memory is over an admission threshold \(load-check\.sh\); the lane never started, nothing recorded\)$/m);
  assert.equal(existsSync(ran), false);
  assert.deepEqual(repo.records(), [], "a load refusal leaves no fail record");

  refuseDiskAdmission(f);
  const disk = repo.run(compose, fleet, env);
  assert.equal(disk.status, 78, disk.stderr);
  assert.match(disk.stderr, /containerized E2E disk admission refused the command/);
  assert.match(disk.stdout, /^REFUSED-LANE docker compose -f e2e\/compose\.yml up --build \(fleet slot exit 78: placement or admission refused: .*containerized E2E disk admission refused/m);
  assert.deepEqual(repo.records(), [], "a disk-admission refusal leaves no fail record");

  const failed = repo.run(failing, fleet, env);
  assert.equal(failed.status, 1, failed.stderr);
  assert.deepEqual(repo.records().map(({ command, result }) => ({ command, result })), [{ command: failing, result: "fail" }], "a real failure after admission records fail");
  const missing = repo.check();
  assert.match(missing.stdout, /pre-pr lanes: 3 lanes, 3 missing/);
});

test("AC-3 only the documented fleet refusal exits count as refused, and only for a fleet run", () => {
  for (const status of [4, 74, 75, 78, 79]) assert.equal(laneRunOutcome({ status }, { fleet: true }).result, "refused", String(status));
  for (const status of [1, 2, 3, 76]) assert.equal(laneRunOutcome({ status }, { fleet: true }).result, "fail", String(status));
  assert.equal(laneRunOutcome({ status: 78 }, { fleet: false }).result, "fail", "a direct run has no fleet slot to refuse it");
  assert.equal(laneRunOutcome({ status: 0 }, { fleet: true }).result, "pass");
});

test("AC-3 a reserved exit from the lane payload is a failure after admission", TIMEOUT, (t) => {
  const f = fleetFixture();
  runRealNodeEval(f);
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const lane = 'node -e "process.exit(78)"';
  const repo = lanes(t, [lane]);
  const env = { PATH: `${path.join(f.root, "bin")}${path.delimiter}${process.env.PATH}`, SLOT_LOCK_DIR: path.join(f.root, "locks") };
  const result = repo.run(lane, ["--fleet-where", "local", "--fleet-orch", f.orch, "--fleet-owner", "w1"], env);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.deepEqual(repo.records().map(({ result }) => result), ["fail"]);
});

test("ISS-15294 a host without the displayless harness runs a plain lane natively and refuses a Desktop lane before the slot, recording no fail", TIMEOUT, (t) => {
  const f = fleetFixture();
  runRealNodeEval(f);
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const ran = path.join(f.root, "ran");
  const desktop = "pnpm --filter desktop test:e2e";
  const repo = lanes(t, [touch(ran), desktop]);
  const darwin = path.join(f.root, "darwin.cjs");
  writeFileSync(darwin, 'Object.defineProperty(process, "platform", { value: "darwin" });\n');
  const env = { PATH: `${path.join(f.root, "bin")}${path.delimiter}${process.env.PATH}`, SLOT_LOCK_DIR: path.join(f.root, "locks"),
    NODE_OPTIONS: `--require ${JSON.stringify(darwin)}` };
  const fleet = ["--fleet-where", "local", "--fleet-orch", f.orch, "--fleet-owner", "w1"];

  const refused = repo.run(desktop, fleet, env);
  assert.equal(refused.status, 78, refused.stdout + refused.stderr);
  assert.match(refused.stderr, /displayless Linux Electron harness.*native Desktop e2e slot/);
  assert.match(refused.stdout, /^REFUSED-LANE pnpm --filter desktop test:e2e \(fleet slot exit 78: .*the lane never started, nothing recorded\)$/m);
  assert.deepEqual(repo.records(), [], "a refusal before the payload starts is never a fail row");

  const plain = repo.run(touch(ran), fleet, env);
  assert.equal(plain.status, 0, plain.stdout + plain.stderr);
  assert.equal(readFileSync(ran, "utf8"), "ran");
  assert.deepEqual(repo.records().map(({ command, result }) => ({ command, result })), [{ command: touch(ran), result: "pass" }]);

  const direct = repo.run(desktop, [], env);
  assert.notEqual(direct.status, 0);
  assert.match(direct.stderr, /native Desktop e2e slot/);
  assert.deepEqual(repo.records().map(({ result }) => result), ["pass"], "the direct local path refuses the Desktop lane before it starts, too");
});

test("ISS-15294 a fail row left by an earlier refusal is superseded by a later pass of the same lane at the head", TIMEOUT, (t) => {
  const f = fleetFixture();
  runRealNodeEval(f);
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const ready = path.join(f.root, "ready");
  const lane = `node -e "process.exit(require('node:fs').existsSync(${JSON.stringify(ready).replaceAll('"', "'")}) ? 0 : 78)"`;
  const repo = lanes(t, [lane]);
  const env = { PATH: `${path.join(f.root, "bin")}${path.delimiter}${process.env.PATH}`, SLOT_LOCK_DIR: path.join(f.root, "locks") };
  const fleet = ["--fleet-where", "local", "--fleet-orch", f.orch, "--fleet-owner", "w1"];
  const stale = repo.run(lane, fleet, env);
  assert.equal(stale.status, 1, "fixture: the old in-slot refusal surfaced as a started lane's reserved exit");
  assert.deepEqual(repo.records().map(({ result }) => result), ["fail"]);
  assert.match(repo.check().stdout, /1 lanes, 1 missing/);
  writeFileSync(ready, "");
  const passed = repo.run(lane, fleet, env);
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  assert.deepEqual(repo.records().map(({ command, head, result }) => ({ command, head, result })), [{ command: lane, head: repo.head, result: "pass" }],
    "the later pass replaces the fail row for the same lane and scope");
  const check = repo.check();
  assert.equal(check.status, 0, check.stdout + check.stderr);
});

test("AC-18 fleet reports a live heavy waiter only when a configured slot is free", TIMEOUT, (t) => {
  const f = fleetFixture("HEAVY_SLOTS=2\n");
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const locks = path.join(f.root, "locks");
  const wait = path.join(locks, "heavy-12345-fixture.wait");
  mkdirSync(wait, { recursive: true });
  const identity = spawnSync("ps", ["-o", "lstart=", "-p", String(process.pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).stdout.trim();
  const now = Math.floor(Date.now() / 1000);
  const stamp = (start) => `${process.pid}\t2\t${start}\t${f.orch}\t${now - 60}\t20\tw1 lane\n`;
  writeFileSync(path.join(wait, "queue"), stamp(identity));
  for (const number of [1, 2]) mkdirSync(path.join(locks, `heavy-${number}.lock`));
  const full = f.run(["local", "slot-waiters"]);
  assert.equal(full.status, 0, full.stderr);
  assert.equal(full.stdout, "");
  rmSync(path.join(locks, "heavy-2.lock"), { recursive: true });
  const release = path.join(locks, "heavy-2.free");
  writeFileSync(release, `${now}\n`);
  assert.equal(f.run(["local", "slot-waiters"]).stdout, "", "a recent release within the normal poll window is not waste");
  writeFileSync(release, `${now - 30}\n`);
  const spare = f.run(["local", "slot-waiters"]);
  assert.equal(spare.status, 0, spare.stderr);
  assert.equal(spare.stdout, "w1 lane\t1\n");
  writeFileSync(path.join(f.orch, "board.json"), JSON.stringify({
    writers: { w1: { updatedAt: new Date().toISOString(), startedAt: new Date().toISOString() } },
    units: {}, placements: {},
  }));
  const check = spawnSync(process.execPath, [WORKER_CHECK, "run", f.orch], { encoding: "utf8",
    env: { ...process.env, SLOT_LOCK_DIR: locks }, timeout: 25_000 });
  assert.equal(check.status, 1, check.stderr);
  assert.match(check.stdout, /^WASTE-QUEUED w1: a heavy lane is waiting on the local host with 1 free slot/m);
  writeFileSync(path.join(wait, "queue"), stamp("stale-identity"));
  assert.equal(f.run(["local", "slot-waiters"]).stdout, "");
});

// Send a real signal to an owned subprocess and report the shell's signal exit status.
const signalChild = [
  "const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);",
  "if (!(child.pid > 1)) throw new Error('child did not start');",
  "child.on('exit', (_, signal) => { process.exitCode = signal === 'SIGTERM' ? 143 : 1; });",
  "child.kill('SIGTERM');",
].join(" ");

test("AC-10 a lane killed by a signal is reported interrupted, never a pass or a failure", TIMEOUT, (t) => {
  const killed = `node -e "${signalChild}"`;
  const repo = lanes(t, [killed]);
  const run = repo.run(killed);
  assert.notEqual(run.status, 0);
  assert.match(run.stdout, /^INTERRUPTED-LANE node -e .* \(killed by (?:SIGTERM|signal 15); neither a pass nor a failure; run it again\)$/m);
  assert.deepEqual(repo.records().map((record) => record.result), ["interrupted"]);
  const check = repo.check();
  assert.equal(check.status, 1);
  assert.match(check.stdout, /^INTERRUPTED-LANE node -e .* \(killed mid-run/m);
  assert.match(check.stdout, /^MISSING-LANE node -e .*: run it with pre-pr-lanes\.mjs run --background /m);
  assert.equal(laneRunOutcome({ status: 130 }).result, "interrupted", "a shell reports a killed command as 128+n");
  assert.equal(laneRunOutcome({ status: 192 }).result, "interrupted");
  for (const status of [193, 255]) assert.equal(laneRunOutcome({ status }).result, "fail", `${status} is no signal`);
  assert.equal(laneRunOutcome({ status: null, signal: "SIGTERM" }).result, "interrupted", "a command the signal killed itself has no exit status");
});

test("AC-10 a run whose own process is killed mid-run leaves a record check reports as interrupted", TIMEOUT, async (t) => {
  const slow = 'node -e "setTimeout(() => {}, 60000)"';
  const repo = lanes(t, [slow]);
  // A detached leader, so the test stops exactly the group it started.
  const child = spawn(process.execPath, [SCRIPT, "run", "--worktree", repo.worktree, "--head", repo.head, "--command", slow, "--report", repo.report],
    { detached: true, stdio: "ignore", env: repo.baseEnv });
  t.after(() => { try { if (child.pid > 1) process.kill(-child.pid, "SIGKILL"); } catch { /* Already gone. */ } });
  for (let i = 0; i < 200 && !repo.records().some((record) => record.result === "running"); i += 1) await sleep(50);
  const running = repo.check();
  assert.match(running.stdout, new RegExp(`^RUNNING-LANE ${slow.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(pid ${child.pid}, `, "m"));
  assert.ok(child.pid > 1, "only the detached leader this test started is signalled");
  process.kill(-child.pid, "SIGKILL");
  await new Promise((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve() : child.once("exit", resolve)));
  const after = repo.check();
  assert.equal(after.status, 1);
  assert.match(after.stdout, /^INTERRUPTED-LANE node -e .* \(killed mid-run, started .*; neither a pass nor a failure: run it again as a background job\)$/m);
  assert.doesNotMatch(after.stdout, /^RUNNING-LANE/m);
  assert.ok(!repo.records().some((record) => ["pass", "fail"].includes(record.result)), "neither a pass nor a failure is recorded");
});

test("AC-10 run --background starts the lane as a detached job that records its own result", TIMEOUT, async (t) => {
  const lane = 'node -e "process.exit(0)"';
  const repo = lanes(t, [lane]);
  const started = repo.run(lane, ["--background"]);
  assert.equal(started.status, 0, started.stderr);
  const [, pid, log] = /^LANE-STARTED node -e "process\.exit\(0\)" pid=(\d+) log=(\S+): it records its own result/m.exec(started.stdout) ?? [];
  assert.ok(pid && log.startsWith(path.join(repo.worktree, ".git", "vibe-lane-runs")), started.stdout);
  for (let i = 0; i < 400 && !repo.records().some((record) => record.result === "pass"); i += 1) await sleep(50);
  assert.deepEqual(repo.records().map((record) => record.result), ["pass"]);
  assert.match(readFileSync(log, "utf8"), /^recorded pass for node -e /m);
  assert.equal(repo.check().status, 0);
});

test("AC-10 a run interrupted after an earlier pass at the same source keeps that pass", TIMEOUT, (t) => {
  const repo = lanes(t, []);
  const marker = JSON.stringify(path.join(repo.root, "passed-once")).replaceAll('"', "'");
  // Passes the first time, is killed by a signal the second.
  const lane = `node -e "const fs = require('node:fs'); if (fs.existsSync(${marker})) { ${signalChild} } else fs.writeFileSync(${marker}, '')"`;
  writeFileSync(repo.report, `    ${lane}\n`);
  assert.equal(repo.run(lane).status, 0);
  const second = repo.run(lane);
  assert.match(second.stdout, /^INTERRUPTED-LANE node -e .*neither a pass nor a failure; run it again\)$/m);
  assert.deepEqual(repo.records().map((record) => record.result), ["pass", "interrupted"]);
  const check = repo.check();
  assert.equal(check.status, 0, check.stdout);
  assert.match(check.stdout, /^INTERRUPTED-LANE node -e /m);
  assert.doesNotMatch(check.stdout, /MISSING-LANE/);
});

for (const { result, lane, prefix } of [
  { result: "pass", lane: 'node -e "process.exit(0)"', prefix: "recorded pass for node -e " },
  { result: "interrupted", lane: `node -e "${signalChild}"`, prefix: "INTERRUPTED-LANE node -e " },
]) {
  test(`ISS-16121 background lane logs ${result} before publishing its record`, TIMEOUT, async t => {
    const repo = lanes(t, [lane]);
    const hold = holdRunLog(repo.root, SCRIPT, prefix);
    const started = repo.run(lane, ["--background"], { NODE_OPTIONS: hold.options });
    assert.equal(started.status, 0, started.stderr);
    const [, log] = /^LANE-STARTED .* log=(\S+): it records its own result/m.exec(started.stdout) ?? [];
    assert.ok(log, started.stdout);
    let before;
    try {
      await waitForRunState(hold.entered, "the detached lane attempted to write its completion line");
      before = repo.records().map(record => record.result);
      assert.ok(!readFileSync(log, "utf8").includes(prefix), "the completion line is held");
    } finally { hold.release(); }
    await waitForRunState(() => repo.records().some(record => record.result === result), "the lane published its result");
    assert.deepEqual(before, ["running"], "the result became visible before the completion log");
    assert.ok(readFileSync(log, "utf8").includes(prefix));
  });
}

/** A failing `pnpm test:e2e` that writes `outcomes` where the witness looks for them, run under `witness`. */
function witnessedOutcomes(repo, lane, outcomes) {
  const file = path.join(repo.root, `outcomes-${Date.now()}-${Math.random()}.json`);
  const bin = path.join(repo.root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(repo.root, "next.json"), JSON.stringify(outcomes));
  writeFileSync(path.join(bin, "pnpm"), `#!/bin/sh\ncp '${path.join(repo.root, "next.json")}' '${file}'\nexit 1\n`, { mode: 0o755 });
  const run = repo.cli(["witness", "--worktree", repo.worktree, "--head", repo.head, "--command", lane, "--outcomes", file],
    { PATH: `${bin}${path.delimiter}${repo.baseEnv.PATH}` });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  return { file, witness: /^witness (\S+)$/m.exec(run.stdout)[1] };
}

const skipArgs = (repo, lane, timedOut, file, witness) => ["record", "--worktree", repo.worktree, "--head", repo.head, "--command", lane, "--result", "env-skip",
  "--timed-out", JSON.stringify(timedOut), "--outcomes", file, ...(witness ? ["--witness", witness] : []), "--report", repo.report];

/** Records `--result env-skip` for `lane` from a witnessed run with `outcomes` and the named `timedOut` ids. */
function envSkip(repo, lane, timedOut, outcomes) {
  const { file, witness } = witnessedOutcomes(repo, lane, outcomes);
  return repo.cli(skipArgs(repo, lane, timedOut, file, witness));
}

test("AC-5 an environmental skip is bound to the witnessed run that wrote its outcomes", TIMEOUT, (t) => {
  const lane = "pnpm test:e2e";
  const repo = lanes(t, [lane]);
  const good = [{ id: "a", status: "timeout" }, { id: "b", status: "pass" }];
  const { file, witness } = witnessedOutcomes(repo, lane, good);
  const refused = (args, why) => {
    const result = repo.cli(args);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, why);
    assert.deepEqual(repo.records(), []);
  };
  const unwitnessed = repo.cli(skipArgs(repo, lane, ["a"], file));
  assert.equal(unwitnessed.status, 0, unwitnessed.stdout + unwitnessed.stderr);
  assert.match(unwitnessed.stderr, /^Warning \[LANE_RECORD_UNWITNESSED\]: record --result env-skip of pnpm test:e2e has no --witness, so it is kept on file and never counts as a pass\./m);
  assert.match(unwitnessed.stderr, /^VIBE_POLICY_ADVISORY \{.*"code":"LANE_RECORD_UNWITNESSED".*"recorded":true/m);
  assert.deepEqual(repo.records().map(({ result, witness }) => ({ result, witness })), [{ result: "env-skip", witness: undefined }]);
  assert.match(repo.check().stdout, /^WITNESS-MISMATCH-LANE pnpm test:e2e \(it has no run witness\)$/m, "an unwitnessed env-skip never counts");
  assert.equal(readFileSync(path.join(repo.worktree, ".git", "vibe-policy-advisories.jsonl"), "utf8").trim().split("\n").length, 1);
  rmSync(path.join(repo.worktree, ".git", "vibe-lane-results.json"));
  const mine = path.join(repo.root, "mine.json");
  writeFileSync(mine, JSON.stringify([...good, { id: "c", status: "pass" }]));
  refused(skipArgs(repo, lane, ["a"], mine, witness), /outcomes differ from its witness/);
  const fixturePath = `${path.join(repo.root, "bin")}${path.delimiter}${repo.baseEnv.PATH}`;
  const bare = repo.cli(["witness", "--worktree", repo.worktree, "--head", repo.head, "--command", lane], { PATH: fixturePath });
  refused(skipArgs(repo, lane, ["a"], file, /^witness (\S+)$/m.exec(bare.stdout)[1]), /outcomes differ from its witness/);
  const other = witnessedOutcomes(repo, "pnpm test:other", good);
  refused(skipArgs(repo, lane, ["a"], other.file, other.witness), /command differs from its witness/);
  const early = repo.cli(["witness", "--worktree", repo.worktree, "--head", repo.head, "--command", lane, "--outcomes", mine], { PATH: fixturePath });
  assert.equal(early.status, 2, "outcomes written before the run are not the run's");
  assert.match(early.stderr, /--outcomes .* already exists/);
  const only = witnessedOutcomes(repo, lane, [{ id: "a", status: "timeout" }]);
  refused(skipArgs(repo, lane, ["a"], only.file, only.witness), /at least one test that passed/);
  assert.equal(repo.cli(skipArgs(repo, lane, ["a"], file, witness)).status, 0);
  assert.equal(repo.check().status, 0);
  const records = path.join(repo.worktree, ".git", "vibe-lane-results.json");
  const saved = readFileSync(records, "utf8");
  writeFileSync(records, JSON.stringify(JSON.parse(saved).map(({ recordedBy, witness: run, ...row }) => row)));
  assert.match(repo.check().stdout, /^WITNESS-MISMATCH-LANE pnpm test:e2e \(it has no run witness\)$/m, "no earlier vibe recorded an env-skip");
  // The skip's own rules hold in check too: a row edited to name another test, or repointed at a witnessed run that failed, is flagged.
  writeFileSync(records, JSON.stringify(JSON.parse(saved).map((row) => ({ ...row, envSkip: { ...row.envSkip, timedOut: ["zzz"] } }))));
  assert.match(repo.check().stdout, /^WITNESS-MISMATCH-LANE pnpm test:e2e \(zzz did not time out in this run/m);
  const failing = witnessedOutcomes(repo, lane, [...good, { id: "c", status: "fail" }]);
  const fingerprint = JSON.parse(readFileSync(failing.witness, "utf8")).outcomes;
  writeFileSync(records, JSON.stringify(JSON.parse(saved).map((row) => ({ ...row, witness: evidenceFingerprint(failing.witness), envSkip: { ...row.envSkip, outcomes: fingerprint } }))));
  assert.match(repo.check().stdout, /^WITNESS-MISMATCH-LANE pnpm test:e2e \(a deterministic failure outside the named timeouts: c\)$/m);
  writeFileSync(records, saved);
  writeFileSync(file, JSON.stringify([{ id: "a", status: "pass" }]));
  const flagged = repo.check();
  assert.equal(flagged.status, 1, flagged.stdout);
  assert.match(flagged.stdout, /^WITNESS-MISMATCH-LANE pnpm test:e2e /m);
  assert.doesNotMatch(flagged.stdout, /^ENV-SKIPPED-LANE/m, "a skip that no longer matches its run is not reported as one");
});

test("AC-5 AC-6 an environmental skip with a deterministic failure outside the named timeouts is refused", TIMEOUT, (t) => {
  const lane = "pnpm test:e2e";
  const repo = lanes(t, [lane]);
  const refused = envSkip(repo, lane, ["e2e/slow.spec.ts > loads"], [
    { id: "e2e/slow.spec.ts > loads", status: "timeout" }, { id: "e2e/form.spec.ts > saves", status: "fail" }, { id: "e2e/nav.spec.ts > opens", status: "pass" }]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /ENV-SKIP-REFUSED pnpm test:e2e: a deterministic failure outside the named timeouts: e2e\/form\.spec\.ts > saves/);
  assert.deepEqual(repo.records(), []);
  assert.match(repo.check().stdout, /^MISSING-LANE pnpm test:e2e/m);
});

test("AC-5 AC-6 an environmental skip covering only timed-out ids with every other test green is accepted", TIMEOUT, (t) => {
  const lane = "pnpm test:e2e";
  const repo = lanes(t, [lane]);
  const accepted = envSkip(repo, lane, ["e2e/slow.spec.ts > loads"], [
    { id: "e2e/slow.spec.ts > loads", status: "timeout" }, { id: "e2e/form.spec.ts > saves", status: "pass" }, { id: "e2e/nav.spec.ts > opens", status: "pass" }]);
  assert.equal(accepted.status, 0, accepted.stderr);
  const check = repo.check();
  assert.equal(check.status, 0, check.stdout);
  assert.match(check.stdout, new RegExp(`^ENV-SKIPPED-LANE pnpm test:e2e \\(timed out: e2e/slow\\.spec\\.ts > loads; the other 2 tests passed at ${repo.head.slice(0, 12)}\\)$`, "m"));
  assert.doesNotMatch(check.stdout, /MISSING-LANE/);
});

test("AC-5 the skip names exactly the timed-out ids: an unnamed timeout, a named pass or a test that did not run green is refused", () => {
  const outcomes = [{ id: "a", status: "timeout" }, { id: "b", status: "timeout" }, { id: "c", status: "pass" }];
  assert.equal(environmentalSkipProblem(["a", "b"], outcomes), null);
  assert.match(environmentalSkipProblem(["a"], outcomes), /b \(timeout\) did not/);
  assert.match(environmentalSkipProblem(["a", "c"], outcomes), /^c did not time out in this run \(pass\)$/);
  assert.match(environmentalSkipProblem(["a", "z"], outcomes), /^z did not time out in this run \(not in the run\)$/);
  assert.match(environmentalSkipProblem(["a", "b"], outcomes.slice(0, 2)), /at least one test that passed/);
  assert.match(environmentalSkipProblem([], outcomes), /names the exact timed-out test ids/);
  assert.match(environmentalSkipProblem(["a", "b"], [...outcomes, { id: "d", status: "skip" }]), /every other test must run green, but d \(skip\) did not/);
});

// Playwright 1.65.0's own JSON reports, one per run; only its machine paths are replaced.
const PLAYWRIGHT = JSON.parse(readFileSync(new URL("./fixtures/playwright-json-reports.json", import.meta.url), "utf8"));
const SLOW = "load/load.spec.mjs > sessions > loads under contention";

test("AC-5 AC-6 an environmental skip is accepted from the JSON report Playwright itself wrote in the witnessed run", TIMEOUT, (t) => {
  const lane = "pnpm test:e2e";
  const repo = lanes(t, [lane]);
  const flaky = envSkip(repo, lane, ["flaky/flaky.spec.mjs > loads under contention"], PLAYWRIGHT.flaky);
  assert.equal(flaky.status, 2, "a retried-then-passed test is neither a timeout nor green");
  assert.match(flaky.stderr, /deterministic failure .*: flaky\/flaky\.spec\.mjs > times out once, then passes/);
  const teardown = envSkip(repo, lane, ["teardown/teardown.spec.mjs > after each > a hook's assertion failed"], PLAYWRIGHT.teardown);
  assert.equal(teardown.status, 2, "a timeout whose teardown then failed an assertion is a failure");
  assert.match(teardown.stderr, /did not time out in this run \(fail\)/);
  const accepted = envSkip(repo, lane, [SLOW], PLAYWRIGHT.load);
  assert.equal(accepted.status, 0, accepted.stderr);
  const check = repo.check();
  assert.equal(check.status, 0, check.stdout);
  assert.match(check.stdout, /^ENV-SKIPPED-LANE pnpm test:e2e \(timed out: load\/load\.spec\.mjs > sessions > loads under contention; the other 2 tests passed at /m);
});

test("AC-5 a Playwright report that is malformed, partial or has a suite that never loaded is refused", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "vibe-outcomes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "results.json");
  const read = (report) => {
    writeFileSync(file, typeof report === "string" ? report : JSON.stringify(report));
    return readLaneOutcomes(file);
  };
  const load = read(PLAYWRIGHT.load);
  assert.equal(environmentalSkipProblem([SLOW], load), null);
  assert.deepEqual(load.map((item) => item.status), ["pass", "timeout", "pass"]);
  // Playwright keeps `timedOut` when an afterEach, an afterAll, a fixture's teardown or a cut-off request then fails.
  assert.deepEqual(read(PLAYWRIGHT.teardown).map((item) => `${item.id.split(" > ").at(-1)}: ${item.status}`), ["passes: pass", "a fixture's teardown failed: fail",
    "a request was cut off: fail", "a hook's assertion failed: fail", "the last hook's assertion failed: fail", "a hook timed out: timeout"]);
  assert.deepEqual(read(PLAYWRIGHT.flaky).map((item) => item.status), ["fail", "timeout", "pass"]);
  // A pending call adds its own name and the same timeout; anything wider than that one line is a failure.
  const beside = (message) => read(JSON.parse(JSON.stringify(PLAYWRIGHT.load), (key, value) =>
    (key === "errors" && value.length ? [...value, { message }] : value)))[1].status;
  for (const message of ["Error: locator.click: Test timeout of 300ms exceeded.\nCall log:\n  - waiting for locator('button')",
    "\u001b[31mError: apiRequestContext.get: Test timeout of 300ms exceeded.\u001b[39m",
    "Error: page.goto: Test timeout of 300ms exceeded.\n"]) assert.equal(beside(message), "timeout", message);
  for (const message of ["Error: expect(received).toBe(expected) // Test timeout of 300ms exceeded", "Error: expect(locator).toBeVisible() failed: Test timeout of 300ms exceeded",
    "Error: expect.toBeVisible: Test timeout of 300ms exceeded.", "Error: the page said: Test timeout of 300ms exceeded.", "AssertionError: locator.click: Test timeout of 300ms exceeded.", "Error: locator.click: Timeout 300ms exceeded.",
    "Error: Test timeout of 300ms exceeded.", "Error: lost\nTest timeout of 300ms exceeded.", "Error: Cart: Test timeout of 1ms exceeded", "Error: Cart: Test timeout of 1ms exceeded\nexpected 1 got 2",
    "Error: page.x: Test timeout of 1ms exceeded\n\nexpect(received).toBe(expected)", "Error: page.x: Test timeout of 1ms exceeded.\n\nexpect(received).toBe(expected)", "Error: locator.click: Target page, context or browser has been closed"]) {
    assert.equal(beside(message), "fail", message);
  }
  const skip = read(PLAYWRIGHT.skip);
  assert.deepEqual(skip.map((item) => item.status), ["skip", "fail", "pass"], "a test that failed once and timed out on its retry failed");
  assert.match(environmentalSkipProblem(["partial/partial.spec.mjs > times out"], read(PLAYWRIGHT.partial)),
    /deterministic failure .*Testing stopped early.*partial\/partial\.spec\.mjs > never ran/, "an unrun test is not a declared skip");
  const loaded = PLAYWRIGHT.load;
  assert.match(environmentalSkipProblem([SLOW], read({ ...loaded, errors: PLAYWRIGHT.broken.errors.slice(0, 1) })), /deterministic failure .*Cannot find module/);
  assert.match(environmentalSkipProblem(["x"], read(PLAYWRIGHT.broken)), /did not time out/);
  assert.throws(() => read({ ...loaded, stats: { ...loaded.stats, expected: 7 } }), /report is partial/);
  for (const report of [{}, { ...loaded, stats: undefined }, { ...loaded, errors: undefined }, { ...loaded, suites: [{ specs: [{ title: "a" }] }] }, "null", JSON.stringify(loaded).slice(0, 900)]) {
    assert.throws(() => read(report), /--outcomes is not a readable report/, JSON.stringify(report)?.slice(0, 60));
  }
  assert.throws(() => read([{ id: "a", status: "fail" }, { id: "a", status: "timeout" }, { id: "b", status: "pass" }]), /names a more than once/,
    "a second outcome never hides the first");
});

test("AC-5 record --result env-skip needs the timed-out ids and the run's outcomes, and they go only with it", TIMEOUT, (t) => {
  const lane = "pnpm test:e2e";
  const repo = lanes(t, [lane]);
  const { file: outcomes, witness } = witnessedOutcomes(repo, lane, [{ id: "a", status: "timeout" }, { id: "b", status: "pass" }]);
  const base = ["record", "--worktree", repo.worktree, "--head", repo.head, "--command", lane, "--report", repo.report];
  for (const extra of [["--result", "env-skip", "--outcomes", outcomes], ["--result", "env-skip", "--timed-out", '["a"]'],
    ["--result", "pass", "--timed-out", '["a"]', "--outcomes", outcomes]]) {
    const refused = repo.cli([...base, ...extra]);
    assert.equal(refused.status, 2, extra.join(" "));
    assert.match(refused.stderr, /record --result env-skip needs --timed-out <JSON list of test ids> and --outcomes <the run's test results>, and they go only with it/);
    assert.deepEqual(repo.records(), [], extra.join(" "));
  }
  assert.equal(repo.cli([...base, "--result", "env-skip", "--timed-out", '["a"]', "--outcomes", outcomes, "--witness", witness]).status, 0, "the paired form is accepted");
});

test("AC-18 lane waste: a rerun of a reused lane and the same broken-route refusal twice in a day are waste; a load refusal, a single refusal or an old log is not", (t) => {
  const gitDir = mkdtempSync(path.join(os.tmpdir(), "vibe-lane-waste-"));
  t.after(() => rmSync(gitDir, { recursive: true, force: true }));
  const now = Date.parse("2026-11-30T12:00:00Z");
  assert.deepEqual(laneWaste(gitDir, { now }), { reruns: [], retries: [] }, "no records and no logs is no waste");
  writeFileSync(path.join(gitDir, "vibe-lane-results.json"), JSON.stringify([
    { command: "pnpm lint", result: "pass", rerunOf: { reusedFrom: "c".repeat(40) } },
    { command: "pnpm unit", result: "cached" },
  ]));
  const runs = path.join(gitDir, "vibe-lane-runs");
  mkdirSync(runs);
  const log = (name, text, mtime = now) => {
    writeFileSync(path.join(runs, name), text);
    utimesSync(path.join(runs, name), mtime / 1000, mtime / 1000);
  };
  log("1.log", "REFUSED-LANE pnpm e2e: LOCAL_HEAVY_BARRED=1 in config.env bars heavy work on this machine\n");
  log("2.log", "REFUSED-LANE pnpm e2e (fleet slot exit 78: placement or admission refused)\nREFUSED-LANE pnpm unit (fleet slot exit 4: load)\nREFUSED-LANE pnpm unit (fleet slot exit 4: load)\n");
  log("3.log", "REFUSED-LANE pnpm build (fleet slot exit 74: the remote shipment failed)\n");
  log("4.log", "REFUSED-LANE pnpm build (fleet slot exit 74: the remote shipment failed)\n", now - 25 * 3_600_000);
  log("5.txt", "REFUSED-LANE pnpm build (fleet slot exit 74: the remote shipment failed)\n");
  assert.deepEqual(laneWaste(gitDir, { now }), {
    reruns: [{ command: "pnpm lint", from: "c".repeat(40) }],
    retries: [{ command: "pnpm e2e", code: 78, count: 2 }],
  });
});

test("AC-18 a result that replaces a cached record names the boundary the lane was reused from", () => {
  assert.deepEqual(rerunOf([{ result: "pass" }, { result: "cached", reusedFrom: { head: "d".repeat(40) } }]), { reusedFrom: "d".repeat(40) });
  assert.equal(rerunOf([{ result: "fail" }]), null);
  assert.equal(rerunOf([]), null);
});

test("AC-18 processStartStatus reads a process by its birth time alone, and an old record by the birth time it starts with", () => {
  const { processStartStatus } = processIdentity;
  const born = "Tue Dec  1 10:00:00 2026";
  const status = (identity, startOf = () => born) => processStartStatus(4321, identity, { startOf, signal: () => true });
  assert.equal(status(born), "live");
  assert.equal(status(`${born} node worker.mjs`), "live", "an old record holds the birth time, a space and the command");
  assert.equal(status(born, () => "Tue Dec  1 11:00:00 2026"), "dead", "a reused pid");
  assert.equal(status(`${born} node worker.mjs`, () => "Tue Dec  1 11:00:00 2026"), "dead");
  assert.equal(status(`${born}6 node`), "dead", "only an exact birth time followed by a space is the old form");
  assert.equal(status(born, () => null), "unknown");
  assert.equal(status(null), "unknown");
  assert.equal(processStartStatus(4321, born, { startOf: () => born, signal: () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); } }), "dead");
});

test("AC-18 a running lane's record and its check ask ps for the birth time only, never for a command line", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "vibe-lane-ps-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const asked = path.join(root, "asked");
  writeFileSync(path.join(root, "ps"), `#!/bin/sh\necho "$@" >> '${asked}'\necho 'Tue Dec  1 10:00:00 2026'\n`, { mode: 0o755 });
  const module = new URL("./lane-outcomes.mjs", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `const { interruptedRuns, runningRecord } = await import(${JSON.stringify(module)});
    const record = runningRecord({});
    const old = { ...record, identity: record.identity + " node worker.mjs" };
    console.log(JSON.stringify([interruptedRuns([record, old]).length, interruptedRuns([{ ...record, identity: "Mon Nov 30 09:00:00 2026" }]).length]));`],
  { encoding: "utf8", timeout: 30_000, env: { ...process.env, PATH: `${root}:${process.env.PATH}` } });
  assert.equal(child.stdout.trim(), "[0,1]", child.stderr);
  const lines = readFileSync(asked, "utf8").trim().split("\n");
  assert.equal(lines.length, 4);
  for (const line of lines) assert.match(line, /^-o lstart= -p \d+$/);
});
