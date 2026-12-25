// @vibe-test-reads plugins/vibe/
// @vibe-test-reads plugins/vibe-closedloop-provider/
// @vibe-test-reads plugins/vibe-core/
// @vibe-test-reads tools/vibe-workers/src/
// @vibe-test-reads tools/shared/
// @vibe-test-reads .github/workflows/ci.yml
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { findPythonLaunches, findSessionLaunches, findShellLaunches, launchProblems, shellLaunches, type Listed, type Use } from "./session-launches.js";

/**
 * Every place vibe and its provider start a Claude or Codex session by themselves. A new one needs an entry. One that
 * repeats, or only fetches a mechanical answer, must use the shared isolated launch (`lib/vibe/scripts/isolated-launch.mjs`)
 * and its small model: status reads that loaded the person's settings once cost $14 to $48 per cloud run.
 *
 * `tools/vibe-bench` is not listed: it is a development benchmark that never ships in a plugin.
 */
const LAUNCHES: Listed[] = [
  { site: "plugins/vibe/lib/vibe/scripts/cloud-worker.mjs#remoteTriggerOnce", agent: "claude", uses: [
    { why: "reads a cloud run's state and log, and lists routines, while the run is awaited", repeats: true, mechanical: true, model: "small", settings: "none" },
    { why: "creates, updates and runs the cloud routine; the person's approval mode decides whether that is allowed", repeats: false, mechanical: false,
      model: "the person's", settings: "approval", onceFor: "one launch of a cloud run" },
    { why: "gets one routine, to check it before a launch or prove that it was removed", repeats: false, mechanical: true, model: "the person's",
      settings: "approval", onceFor: "one routine being checked, never while waiting for a run" },
  ] },
  { site: "plugins/vibe/lib/vibe/scripts/cloud-routines.mjs#chromeRemoval", agent: "claude", uses: [
    { why: "removes the cloud routines vibe recorded, in the person's signed-in browser", repeats: false, mechanical: false, model: "Claude's default",
      settings: "none", onceFor: "one group of routines to remove; a failed routine waits 30 minutes, doubling to a day" }] },
  { site: "plugins/vibe/lib/vibe/scripts/cloud-worker.mjs#followupClaude", agent: "claude", uses: [
    { why: "sends a requested follow-up message to a finished cloud session", repeats: false, mechanical: false, model: "the cloud session's",
      settings: "loaded", onceFor: "one follow-up message" }] },
  { site: "plugins/vibe/lib/vibe/scripts/cloud-worker.mjs#startCodex", agent: "codex", launches: 2, uses: [
    { why: "starts the requested Codex cloud run; the second launch is the same one without streaming", repeats: false, mechanical: false, model: "named in the request",
      settings: "loaded", onceFor: "one requested run" }] },
  { site: "plugins/vibe/lib/vibe/scripts/tested-head.mjs#(top level)", agent: "claude", uses: [
    { why: "runs the plugin evals a person asked for", repeats: false, mechanical: false, model: "named by the evals", settings: "loaded" }] },
  { site: "plugins/vibe/evals/codex/run.py#exec_args", agent: "codex", uses: [
    { why: "runs one Codex eval a person asked for, or grades its answer", repeats: false, mechanical: false, model: "named by the evals", settings: "loaded" }] },
  { site: "plugins/vibe/lib/handoff/scripts/codex-review-runtime.mjs#followUpManagedReviewer", agent: "codex", uses: [
    { why: "asks a finished reviewer one follow-up question", repeats: false, mechanical: false, model: "the reviewer's", settings: "loaded" }] },
  { site: "plugins/vibe/skills/cl-sweep/scripts/cli-worker-session.mjs#runTurn", agent: "codex", uses: [
    { why: "runs one turn of a sweep's ticket worker", repeats: false, mechanical: false, model: "named in the session record", settings: "loaded" }] },
  { site: "plugins/vibe/skills/cl-sweep/scripts/native-app-server-orchestrator.mjs#establishFirstTurn", agent: "codex", uses: [
    { why: "starts a sweep session's first turn", repeats: false, mechanical: false, model: "named in the session record", settings: "loaded" }] },
  { site: "plugins/vibe/skills/cl-sweep/scripts/native-app-server-orchestrator.mjs#startDurableTurn", agent: "codex", uses: [
    { why: "starts a sweep session's next turn", repeats: false, mechanical: false, model: "named in the session record", settings: "loaded" }] },
  { site: "plugins/vibe/skills/codex-fleet-monitor/scripts/claude-usage.mjs#probeUsage", agent: "claude", uses: [
    { why: "reads the account's usage for the monitor, every 10 minutes", repeats: true, mechanical: true, model: "small", settings: "none" }] },
  { site: "plugins/vibe/skills/codex-fleet-monitor/scripts/recover.mjs#resumeSession", agent: "codex", uses: [
    { why: "continues a writer whose turn failed, was cut off by a restart, or passed its own question's deadline", repeats: false, mechanical: false,
      model: "the writer's", settings: "loaded", onceFor: "one stopped turn; a failing one is retried only as often as the backoff list is long" }] },
  { site: "plugins/vibe/skills/fleet-orchestrator/scripts/claude-session.mjs#runQueue", agent: "claude", uses: [
    { why: "runs a fleet writer's turn", repeats: false, mechanical: false, model: "named for the writer", settings: "loaded", onceFor: "one queued brief" }] },
  { site: "plugins/vibe/skills/fleet-orchestrator/scripts/codex-session.mjs#startTurn", agent: "codex", uses: [
    { why: "starts a fleet writer's turn", repeats: false, mechanical: false, model: "named for the writer", settings: "loaded", onceFor: "one brief" }] },
  { site: "plugins/vibe/skills/vibe/scripts/precedent-check.mjs#runClaude", agent: "claude", uses: [
    { why: "looks at the reference product in the person's browser for one product question", repeats: false, mechanical: false, model: "the person's", settings: "loaded" }] },
  { site: "tools/vibe-workers/src/claude-worker.ts#runWorker", agent: "claude", uses: [
    { why: "runs one turn of a vibe worker", repeats: false, mechanical: false, model: "the worker's own", settings: "loaded" }] },
];

const root = fileURLToPath(new URL("../../..", import.meta.url));
const OWNERS = ["plugins/vibe", "plugins/vibe-closedloop-provider", "plugins/vibe-core", "tools/vibe-workers/src", "tools/shared"];
/** Bundles built from a source that is scanned, vendored code, type declarations and tests. */
const SKIPPED = /\/dist\/|\/vendor\/|\.min\.js$|\.d\.[cm]?ts$|(?:\.test|-test-fixture|-test-support|-fixture)[.s-]|(?:^|\/)(?:tests?|fixtures?)\/|\/test_\w+\.py$|\/conftest\.py$/;
const listed = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "--", ...OWNERS], { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).split("\n");
const sources = [...new Set(listed)].filter((file) => file && !SKIPPED.test(file) && existsSync(`${root}/${file}`));
const texts = (pattern: RegExp) => new Map(sources.filter((file) => pattern.test(file)).map((file) => [file, readFileSync(`${root}/${file}`, "utf8")]));
// Parsed while the file loads: reading every source takes longer than one test may.
const scripts = texts(/\.[cm]?[jt]s$/);
const found = [...findSessionLaunches(scripts), ...findPythonLaunches(texts(/\.py$/)), ...findShellLaunches(texts(/\.(?:ba|z)?sh$/))];

const launchesIn = (files: Record<string, string>) => findSessionLaunches(new Map(Object.entries(files)));
const CHILD = 'import { spawn, spawnSync, execFile, exec } from "node:child_process";\n';
const use = (more: Partial<Use> = {}): Use => ({ why: "test", repeats: false, mechanical: false, model: "the person's", settings: "loaded", ...more });

describe("ISS-16226 AC-74 sessions vibe starts by itself", () => {
  it("finds exactly the listed launches in vibe, its provider and their TypeScript sources", () => {
    expect(scripts.size).toBeGreaterThan(300);
    expect(launchProblems(found, LAUNCHES)).toEqual([]);
  });

  it("fails on a launch that is not listed", () => {
    const added = launchesIn({ "a.mjs": `${CHILD}export function tidy() { spawnSync("claude", ["-p", "tidy up"]); }` });
    expect(launchProblems([...found, ...added], LAUNCHES)).toEqual([expect.stringContaining("a.mjs#tidy (line 2) starts a claude session and is not on the list")]);
  });

  it("fails on a second launch inside a listed function, and on an entry whose launch is gone", () => {
    const entry: Listed = { site: "a.mjs#tidy", agent: "claude", uses: [use()] };
    const two = launchesIn({ "a.mjs": `${CHILD}export function tidy() { spawnSync("claude", ["-p", "a"]); spawnSync("claude", ["-p", "b"]); }` });
    expect(launchProblems(two, [entry])).toEqual(["a.mjs#tidy is listed with 1 claude launch(es) and has 2."]);
    expect(launchProblems([], [entry])).toEqual(["a.mjs#tidy is listed with 1 claude launch(es) and has 0."]);
  });

  it("fails on a repeating launch that loads the person's settings, however its entry describes it", () => {
    const poll = launchesIn({ "a.mjs": `${CHILD}function read() { return spawnSync("claude", ["-p", "status"]); }\nexport function wait() { while (read().status) {} }` });
    expect(poll.map(({ site, loops }) => [site, loops])).toEqual([["a.mjs#read", true]]);
    const entry = (more: Partial<Use>): Listed[] => [{ site: "a.mjs#read", agent: "claude", uses: [use(more)] }];
    expect(launchProblems(poll, entry({}))).toEqual([expect.stringContaining("starts inside a loop")]);
    expect(launchProblems(poll, entry({ repeats: true }))).toEqual([expect.stringContaining("repeats, so it must use the shared isolated launch")]);
    expect(launchProblems(poll, entry({ repeats: true, settings: "approval" }))).toEqual([expect.stringContaining("repeats, so it must use the shared isolated launch")]);
    expect(launchProblems(poll, entry({ repeats: true, settings: "none", model: "small" }))).toEqual([
      expect.stringContaining("does not use the shared isolated launch"), expect.stringContaining("does not name it")]);
    expect(launchProblems(poll, entry({ mechanical: true, onceFor: "one read" }))).toEqual([expect.stringContaining("only fetches a mechanical answer")]);
  });

  it.each([
    ["a timer that starts it again", "function poll() { spawnSync('claude', ['-p', 'x']); setTimeout(poll, 1000); }"],
    ["a timer around a call", "function poll() { spawnSync('claude', ['-p', 'x']); setTimeout(() => poll(), 1000); }"],
    ["a call of itself", "function poll() { spawnSync('claude', ['-p', 'x']); return poll(); }"],
    ["an exit handler", "function poll() { spawn('claude', ['-p', 'x']).on('exit', poll); }"],
    ["a caller that calls itself", "function read() { spawnSync('claude', ['-p', 'x']); } function wait() { read(); setTimeout(wait, 1000); }"],
  ])("sees that a launch repeats through %s", (_name, code) => {
    expect(launchesIn({ "a.mjs": `${CHILD}${code}` }).map(({ loops }) => loops)).toEqual([true]);
  });

  it("does not call two callers of one launch a repeat", () => {
    const code = "function read() { spawnSync('claude', ['-p', 'x']); } function a() { read(); } function b() { read(); } export function both() { a(); b(); }";
    expect(launchesIn({ "a.mjs": `${CHILD}${code}` }).map(({ loops }) => loops)).toEqual([false]);
  });

  it.each(["[]", '["--model", "opus"]'])("does not count isolation that only one branch has, with the other being %s", (other) => {
    const shared = "plugins/vibe/lib/vibe/scripts/isolated-launch.mjs";
    const code = `${CHILD}import { ISOLATED_ARGS, READ_MODEL } from "./isolated-launch.mjs";\nexport const go = (safe) => spawn("claude", ["-p", "x", ...(safe ? [...ISOLATED_ARGS, "--model", READ_MODEL] : ${other})]);`;
    expect(launchesIn({ [shared]: scripts.get(shared) ?? "", "plugins/vibe/lib/vibe/scripts/a.mjs": code })).toEqual([expect.objectContaining({ isolated: false, smallModel: false })]);
  });

  it("accepts a repeating launch through the shared isolated launch, also from a timer", () => {
    const shared = "plugins/vibe/lib/vibe/scripts/isolated-launch.mjs";
    const timed = launchesIn({ [shared]: scripts.get(shared) ?? "", "plugins/vibe/lib/vibe/scripts/a.mjs":
      `${CHILD}import { ISOLATED_ARGS, READ_MODEL } from "./isolated-launch.mjs";\nfunction read() { spawn("claude", ["-p", "status", ...ISOLATED_ARGS, "--model", READ_MODEL]); }\nsetInterval(read, 1000);` });
    expect(timed).toEqual([expect.objectContaining({ loops: true, isolated: true, smallModel: true })]);
    expect(launchProblems(timed, [{ site: timed[0]!.site, agent: "claude", uses: [use({ repeats: true, mechanical: true, settings: "none", model: "small" })] }])).toEqual([]);
  });

  it.each([
    ["a variable", { "a.mjs": `${CHILD}const program = "claude"; const args = ["-p", "x"]; spawn(program, args);` }],
    ["an environment fallback", { "a.mjs": `${CHILD}spawn(process.env.CLAUDE_BIN || "claude", ["-p", "x"]);` }],
    ["a path", { "a.mjs": `${CHILD}import path from "node:path"; spawn(path.join(home, ".local/bin", "claude"), ["-p", "x"]);` }],
    ["a lookup function", { "a.mjs": `${CHILD}const bin = () => { return process.env.X ?? "claude"; }; spawn(bin(), ["-p", "x"]);` }],
    ["a renamed import", { "a.mjs": 'import { spawn as go } from "child_process"; go("claude", ["-p", "x"]);' }],
    ["a namespace import", { "a.mjs": 'import * as cp from "node:child_process"; const go = cp["spawnSync"]; go("claude", ["-p", "x"]);' }],
    ["require", { "a.cjs": 'const { spawnSync: go } = require("child_process"); go("claude", ["-p", "x"]);' }],
    ["promisify", { "a.mjs": `${CHILD}import { promisify } from "node:util"; const go = promisify(execFile); await go("claude", ["-p", "x"]);` }],
    ["an argument builder", { "a.mjs": `${CHILD}function args(text) { return ["-p", text]; } spawn("claude", args("x"));` }],
    ["a default parameter", { "a.mjs": `${CHILD}export function look({ claude = "claude", run = spawnSync } = {}) { run(claude, ["-p", "x"]); }` }],
    ["a helper that takes the command", { "run.mjs": `${CHILD}export function run(command, args) { return spawnSync(command, args); }`, "a.mjs": 'import { run } from "./run.mjs"; run("claude", ["-p", "x"]);' }],
    ["a helper that takes the arguments", { "a.mjs": `${CHILD}function ask(args) { spawnSync("claude", args); } function version() { ask(["--version"]); } ask(["-p", "x"]);` }],
    ["a helper behind a helper", { "a.mjs": `${CHILD}const low = (options) => spawnSync(options.bin, options.args); const mid = (bin, args) => low({ bin, args }); mid("claude", ["-p", "x"]);` }],
    ["an injected runner", { "a.mjs": 'export function look(run) { run("claude", ["-p", "x"]); }' }],
    ["a shell string", { "a.mjs": `${CHILD}exec(\`cd \${dir} && claude -p "x"\`);` }],
    ["a shell argument", { "a.mjs": `${CHILD}spawn("bash", ["-c", "nohup claude -p x &"]);` }],
    ["a wrapper program", { "a.mjs": `${CHILD}spawn("env", ["-u", "HOME", "claude", "-p", "x"]);` }],
    ["arguments nobody can read", { "a.mjs": `${CHILD}spawn("claude", JSON.parse(text));` }],
    ["a table of programs", { "a.mjs": `${CHILD}const BIN = { claude: "claude", git: "git" }; export const go = (name) => spawnSync(BIN[name], ["-p", "x"]);` }],
    ["a later assignment", { "a.mjs": `${CHILD}let bin = "node"; if (process.env.X) bin = "claude"; spawnSync(bin, ["-p", "x"]);` }],
    ["a first assignment after the declaration", { "a.mjs": `${CHILD}let bin; bin = "claude"; spawnSync(bin, ["-p", "x"]);` }],
    ["a class field", { "a.ts": `${CHILD}class Runner { bin = "claude"; go() { spawnSync(this.bin, ["-p", "x"]); } }` }],
    ["a constructor default", { "a.mjs": `${CHILD}class Runner { constructor(bin = "claude") { this.bin = bin; } go() { spawnSync(this.bin, ["-p", "x"]); } }` }],
    ["a destructured command", { "a.mjs": `${CHILD}const [cmd, ...args] = ["claude", "-p", "x"]; spawnSync(cmd, args);` }],
    ["a whole command passed to a helper", { "a.mjs": `${CHILD}const run = (command) => { const [cmd, ...args] = command; spawnSync(cmd, args); }; run(["claude", "-p", "x"]); run(["claude", "auth", "status"]);` }],
    ["an indexed command", { "a.mjs": `${CHILD}const run = (command) => spawnSync(command[0], command.slice(1)); run(["claude", "-p", "x"]); run(["claude", "auth", "status"]);` }],
    ["its package name", { "a.mjs": `${CHILD}spawnSync("npx", ["-y", "@anthropic-ai/claude-code@latest", "-p", "x"]);` }],
    ["a time limit program", { "a.mjs": `${CHILD}spawnSync("gtimeout", ["60", "claude", "-p", "x"]);` }],
    ["a terminal multiplexer", { "a.mjs": `${CHILD}spawnSync("tmux", ["new-session", "-d", "claude -p x"]);` }],
    ["a script given on standard input", { "a.mjs": `${CHILD}spawnSync("bash", ["-s"], { input: "cd /tmp && claude -p x" });` }],
    ["the agent SDK", { "a.ts": 'import { query } from "@anthropic-ai/claude-agent-sdk"; query({ prompt: "x" });' }],
  ])("finds a launch hidden behind %s", (_name, files) => {
    expect(launchesIn(files).map(({ agent }) => agent)).toEqual(["claude"]);
  });

  it("finds a Codex turn started through its App Server, by name or by constant", () => {
    expect(launchesIn({ "a.mjs": 'const Method = { Turn: "turn/start" }; export const go = (client) => client.request(Method.Turn, {});' })).toHaveLength(1);
    expect(launchesIn({ "a.mjs": 'export const go = (socket) => socket.send(JSON.stringify({ id: 1, method: "turn/start" }));' })).toHaveLength(1);
  });

  it("does not count calls that start no session, or names that only appear in text", () => {
    expect(launchesIn({ "a.mjs": `${CHILD}// spawn("claude", ["-p"])\nconst runtime = "claude"; console.log(runtime, ["-p"]);
      spawnSync("claude", ["--version"]); spawnSync("claude", ["auth", "status"]); spawnSync("codex", ["exec", "--help"]); spawn("codex", ["app-server"]);
      spawnSync("codex", ["-c", "a=b", "plugin", "list"]); spawnSync("git", ["log", "claude"]);
      spawnSync("node", ["check.mjs", "--runtime", "claude", "--now"]);` })).toEqual([]);
  });

  it("reads shell scripts and Python the same way", () => {
    expect(shellLaunches('BIN=${CLAUDE_BIN:-claude}\nif true; then "$BIN" -p "x" # claude -p\nfi').map(({ line }) => line)).toEqual([2]);
    expect(shellLaunches('out=$(cd /tmp && codex exec "x")')).toHaveLength(1);
    expect(shellLaunches('case "$1" in\n  codex|claude) command -v claude ;;\nesac\necho "claude -p"\ncat <<END\nclaude -p x\nEND\ncodex plugin list')).toEqual([]);
    for (const script of ['ssh host "claude -p x"', "ssh host claude -p x", "bash <<EOF\ncd /tmp\nclaude -p x\nEOF", "ls | xargs claude -p", 'eval "claude -p x"', ': "${CLAUDE:=claude}"\n"$CLAUDE" -p x']) {
      expect.soft(shellLaunches(script), script).toHaveLength(1);
    }
    for (const line of ['run([os.environ.get("CLAUDE_BIN", "claude"), "-p", "x"])', 'run([os.getenv("X") or "claude", "-p"])', 'BIN = shutil.which("claude")\nrun([BIN, "-p", "x"])',
      'run(["env", "claude", "-p", "x"])', 'run(["bash", "-c", "claude -p x"])', 'run(f"cd {folder} && claude -p x", shell=True)', 'run([os.environ["CLAUDE_BIN"], "-p"])']) {
      expect.soft(findPythonLaunches(new Map([["a.py", `import os, shutil\nfrom subprocess import run\n${line}`]])).length, line).toBeGreaterThan(0);
    }
    const python = findPythonLaunches(new Map([["a.py", 'import subprocess\nBIN = "claude"\ndef args(claude_binary):\n    return [claude_binary, "-p"]\ndef go():\n    subprocess.run(args(BIN))\n    subprocess.run([BIN, "-p"])\n    subprocess.run("claude -p x", shell=True)'],
      ["b.py", 'import subprocess\nprint("claude")\nsubprocess.run(["codex", "plugin", "list"])\nsubprocess.run(["ps", "claude"])\nsubprocess.run(["node", "check.mjs", "--runtime", "codex", "--now"])']]));
    expect(python.map(({ site }) => site)).toEqual(["a.py#args", "a.py#go", "a.py#go"]);
  });

  it("runs in pull request checks for every change", () => {
    const workflow = parse(readFileSync(`${root}/.github/workflows/ci.yml`, "utf8")) as { on: { pull_request: Record<string, unknown> | null }; jobs: Record<string, { if?: string; strategy?: { matrix?: unknown } }> };
    expect(Object.keys(workflow.on)).toContain("pull_request");
    expect(Object.keys(workflow.on.pull_request ?? {}).filter((key) => key.startsWith("paths"))).toEqual([]);
    const jobs = Object.values(workflow.jobs).filter(({ strategy }) => JSON.stringify(strategy?.matrix ?? {}).includes("vibe-workers"));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.if).toBeUndefined();
  });
});
