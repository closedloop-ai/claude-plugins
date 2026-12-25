import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runOwnedCommand, stopTree, withStopSignal } from "./owned-command.mjs";
import { git, makeHome } from "../../vibe/scripts/test-fixtures.mjs";
import { withVerifyStorybook } from "../../vibe/scripts/verify-storybook-process.mjs";

const GATE = new URL("./frozen-render-gate.mjs", import.meta.url).href;
const OWNED = new URL("./owned-command.mjs", import.meta.url).href;
const SLOT_LOCK = fileURLToPath(new URL("../../fleet-orchestrator/scripts/slot-lock.sh", import.meta.url));
const STORY = "apps/storybook/stories/first.stories.tsx";

/** The gate over a small repository whose package manager is a script that never finishes, started as its own process. */
function gateFixture(t, { bootstrapped, select = `() => [${JSON.stringify(STORY)}]` }) {
  const { root, home, cleanup } = makeHome("vibe-frozen-stop-");
  const repo = path.join(root, "repo");
  const locks = path.join(root, "locks");
  const bin = path.join(root, "bin");
  for (const dir of [path.dirname(path.join(repo, STORY)), path.join(repo, "apps/storybook/.storybook"), locks, bin]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(repo, STORY), "export default { title: 'X' };\n");
  writeFileSync(path.join(repo, "apps/storybook/.storybook/main.ts"), "export default {};\n");
  writeFileSync(path.join(repo, "apps/storybook/.storybook/preview.tsx"), "export default {};\n");
  writeFileSync(path.join(repo, "pnpm-lock.yaml"), "");
  git(root, ["init", "--quiet", "--initial-branch=main", repo], home);
  git(repo, ["add", "-A"], home);
  git(repo, ["commit", "--quiet", "-m", "base"], home);
  // Its child keeps running unless the whole tree is stopped.
  writeFileSync(path.join(bin, "pnpm"), `#!/bin/sh\necho "$$" >>"${root}/running"\nsleep 300 &\necho "$!" >>"${root}/running"\nwait\n`, { mode: 0o700 });
  const runner = path.join(root, "runner.mjs");
  writeFileSync(runner, `import { writeFileSync } from "node:fs";
import { frozenGate } from ${JSON.stringify(GATE)};
import { withStopSignal } from ${JSON.stringify(OWNED)};
try {
  await withStopSignal((signal) => frozenGate({ repo: ${JSON.stringify(repo)}, base: "HEAD", out: ${JSON.stringify(path.join(root, "out"))},
    changeLog: ${JSON.stringify(path.join(root, "changes.md"))}, signal }, {
    layout: () => ({ value: {} }), record: () => null, moves: () => ({ moves: [] }), select: ${select},
    launch: () => () => { throw new Error("no browser in this test"); }${bootstrapped ? ', bootstrap: () => ({ status: "OK" })' : ""} }));
} catch (error) { console.log(error.message); process.exitCode = error.exitCode ?? 1; }
`);
  const env = { ...process.env, HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH}`, SLOT_LOCK_DIR: locks, SLOT_LOCK_POLL_SECONDS: "1", FLEET_HOME: home };
  for (const key of ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "HEAVY_SLOTS", "LOCAL_HEAVY_BARRED"]) delete env[key];
  const children = [];
  const start = (command, args) => {
    const child = spawn(command, args, { env, cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    child.output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { child.output += chunk; });
    child.closed = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    children.push(child);
    return child;
  };
  /** The live processes of this fixture; every command line it starts names its temporary folder. */
  const processes = () => spawnSync("ps", ["-Aww", "-o", "pid=,command="], { encoding: "utf8" }).stdout.split("\n")
    .filter((line) => line.includes(root) && !line.includes("(sh)")).map((line) => ({ pid: Number(line.trim().split(/\s+/, 1)[0]), command: line.trim() }));
  const recordedRunning = () => (existsSync(path.join(root, "running")) ? readFileSync(path.join(root, "running"), "utf8").trim().split("\n").map(Number) : []);
  t.after(async () => {
    // A stopped slot holder ends its own command; a killed one would leave it running.
    for (const child of children) child.kill("SIGTERM");
    await Promise.all(children.map((child) => child.closed));
    for (const pid of [...processes().map((entry) => entry.pid), ...recordedRunning().filter(alive)]) {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
    cleanup();
  });
  const bases = () => { try { return readdirSync(path.join(home, ".codex/vibe/frozen-base")).filter((name) => !name.includes(".removing-")); } catch { return []; } };
  const registered = () => git(repo, ["worktree", "list", "--porcelain"], home).split("\n").filter((line) => line.startsWith("worktree ")).length;
  const waiting = () => readdirSync(locks).filter((name) => name.endsWith(".wait"));
  return { root, locks, start, gate: () => start(process.execPath, [runner]), processes, recordedRunning, bases, registered, waiting };
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function until(condition, what, detail = () => "") {
  for (const deadline = Date.now() + 30_000; Date.now() < deadline; await delay(50)) if (condition()) return;
  assert.fail(`timed out waiting for ${what}: ${detail()}`);
}

test("stopping the gate while it waits for a heavy slot ends its waiter and removes its base worktree", async (t) => {
  const f = gateFixture(t, { bootstrapped: true });
  const holder = f.start("bash", [SLOT_LOCK, "--slots", "1", "heavy", "holder", "sleep", "300"]);
  await until(() => existsSync(path.join(f.locks, "heavy-1.lock", "pid")), "the slot holder", () => holder.output);
  const gate = f.gate();
  await until(() => f.waiting().length === 1, "the slot wait", () => gate.output);
  assert.equal(f.bases().length, 1);
  assert.equal(f.registered(), 2);

  gate.kill("SIGTERM");
  const ended = await gate.closed;
  assert.deepEqual(f.waiting(), [], "the waiter leaves the queue");
  assert.deepEqual(f.processes().filter(({ command }) => command.includes("storybook")), [], "no waiter is left without a parent");
  assert.deepEqual(f.bases(), []);
  assert.equal(f.registered(), 1, "the base worktree is no longer registered");
  assert.equal(holder.exitCode, null, "another owner's slot is untouched");
  assert.ok(existsSync(path.join(f.locks, "heavy-1.lock")));
  assert.deepEqual(ended, { code: 143, signal: null });
  assert.match(gate.output, /stopped by SIGTERM/);
});

for (const [stage, bootstrapped, name, code] of [["build", true, "SIGINT", 130], ["bootstrap", false, "SIGHUP", 129]]) {
  test(`stopping the gate during its ${stage} ends the whole command and removes its base worktree`, async (t) => {
    const f = gateFixture(t, { bootstrapped });
    const gate = f.gate();
    // The build runs one package manager process per checkout, the bootstrap one; each records itself and its child.
    await until(() => f.recordedRunning().length === (bootstrapped ? 4 : 2), `the ${stage}`, () => gate.output);
    assert.equal(f.bases().length, 1);

    gate.kill(name);
    const ended = await gate.closed;
    assert.deepEqual(f.recordedRunning().filter(alive), [], "nothing it started still runs");
    assert.deepEqual(readdirSync(f.locks).filter((entry) => entry.endsWith(".lock") || entry.endsWith(".wait")), [], "its slot is free");
    assert.deepEqual(f.bases(), []);
    assert.equal(f.registered(), 1);
    assert.deepEqual(ended, { code, signal: null });
  });
}

test("a stop while the gate selects stories, without an asynchronous step, still ends it with the signal's code", async (t) => {
  const f = gateFixture(t, { bootstrapped: true, select: '() => { writeFileSync("selecting", ""); for (const end = Date.now() + 1500; Date.now() < end;); return []; }' });
  const gate = f.gate();
  await until(() => existsSync(path.join(f.root, "selecting")), "the selection", () => gate.output);
  gate.kill("SIGTERM");
  assert.deepEqual(await gate.closed, { code: 143, signal: null });
  assert.match(gate.output, /stopped by SIGTERM/);
});

test("a stop during the server phase stops the server first and then ends the run with the signal's code", async () => {
  const signals = new EventEmitter();
  const events = [];
  const running = withStopSignal((signal) => {
    signal.addEventListener("abort", () => events.push("run stopped"));
    return withVerifyStorybook("fake", 6127, () => new Promise(() => {}), { signalEmitter: signals, startOwned: async () => ({ pid: 2_147_480_002 }),
      waitReady: async () => {}, stopOwnedSync: () => events.push("server stopped"), stopOwned: async () => {}, setExitCode: () => {} });
  }, { emitter: signals });
  await delay(20);
  signals.emit("SIGHUP");
  await assert.rejects(running, (error) => error.message === "stopped by SIGHUP" && error.exitCode === 129);
  assert.deepEqual(events, ["server stopped", "run stopped"]);
  assert.equal(signals.eventNames().length, 0, "no listener is left behind");
});

test("a command that ignores SIGTERM is killed after the grace time", async () => {
  const controller = new AbortController();
  // It ends by itself after about 20 s, far beyond the grace time.
  const command = spawn("sh", ["-c", "trap '' TERM; i=0; while [ $i -lt 400 ]; do i=$((i + 1)); sleep 0.05; done"], { stdio: "ignore" });
  const ended = new Promise((resolve) => command.once("exit", (code, signal) => resolve(signal)));
  await delay(200);
  await stopTree(command, 300);
  assert.equal(await ended, "SIGKILL");

  const stopped = runOwnedCommand("sleep", ["20"], { signal: controller.signal, stdio: "ignore" });
  controller.abort(new Error("stop now"));
  await assert.rejects(stopped, /stop now/);
});

test("only processes still under the recorded birth time are signalled", async () => {
  const signals = [];
  const child = { pid: 100, exitCode: null, signalCode: null };
  const lists = [
    [[100, 1, "mon"], [101, 100, "mon"], [102, 101, "mon"], [900, 1, "mon"]],
    // 101 has exited and its number now belongs to a stranger with a child of its own; 102 lost its parent.
    [[101, 1, "tue"], [103, 101, "tue"], [102, 1, "mon"], [900, 1, "mon"]],
    [[101, 1, "tue"], [103, 101, "tue"], [900, 1, "mon"]],
  ];
  const processes = () => {
    if (lists.length < 3) child.exitCode = 0;
    return new Map(lists.shift().map(([pid, parent, started]) => [pid, { parent, started }]));
  };
  await stopTree(child, 50, { processes, kill: (pid, name) => signals.push([pid, name]) });
  assert.deepEqual(signals, [[102, "SIGTERM"], [101, "SIGTERM"], [100, "SIGTERM"], [102, "SIGKILL"]]);
});

test("a process list that fails once ends neither the stop nor the wait for what still runs", async () => {
  const signals = [];
  const child = { pid: 100, exitCode: null, signalCode: null };
  const both = [[100, 1, "mon"], [101, 100, "mon"]];
  const lists = [null, both, null, [[101, 1, "mon"]], []];
  const processes = () => {
    if (lists.length === 3) child.exitCode = 0;
    const list = lists.shift();
    return list && new Map(list.map(([pid, parent, started]) => [pid, { parent, started }]));
  };
  await stopTree(child, 2_000, { processes, kill: (pid, name) => signals.push([pid, name]) });
  assert.deepEqual(signals, [[101, "SIGTERM"], [100, "SIGTERM"]], "the child is not ended before its own children are known");
  assert.equal(lists.length, 0, "it waits until the child's own child is gone");
});

test("with a process list that stays unreadable only the command itself is signalled", async () => {
  const signals = [];
  const child = { pid: 100, exitCode: null, signalCode: null };
  await stopTree(child, 200, { processes: () => null, kill: (pid, name) => { signals.push([pid, name]); child.signalCode = name; } });
  assert.deepEqual(signals, [[100, "SIGTERM"]]);
});

test("a run that finishes keeps its result, and one that is not stopped keeps its own error", async () => {
  assert.equal(await withStopSignal(async () => "done"), "done");
  await assert.rejects(withStopSignal(async () => { throw new Error("its own"); }), /its own/);
  const listed = await runOwnedCommand("sh", ["-c", "echo out; exit 3"], { stdio: ["ignore", "pipe", "ignore"] });
  assert.deepEqual(listed, { status: 3, signal: null, stdout: "out\n" });
  assert.equal((await runOwnedCommand("no-such-command-here", [], { stdio: "ignore" })).error.code, "ENOENT");
});
