import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { helperState } from "./cloud-helper-launch.mjs";
import { ISOLATED_ARGS, READ_MODEL } from "./isolated-launch.mjs";
import { pollTask, remoteTrigger, requestDigest } from "./cloud-worker.mjs";
import { ledgerPath, readLedger } from "./cloud-routines.mjs";
import { writeAtomic } from "./owned-state.mjs";

const BASE = ["--no-session-persistence", "--tools", "RemoteTrigger", "--allowedTools", "RemoteTrigger"];
const SENT = {
  list: {}, list_runs: { trigger_id: "trig_a" }, get_run_log: { session_id: "cse_a" }, get: { trigger_id: "trig_a" },
  create: { body: { name: "routine" } }, update: { trigger_id: "trig_a", body: { enabled: false } }, run: { trigger_id: "trig_a" },
};
const READS = ["list", "list_runs", "get_run_log"];
const SETTINGS_ACTIONS = ["get", "create", "update", "run"];
const events = (...items) => items.map((item) => JSON.stringify(item)).join("\n");
const use = (input) => ({ type: "assistant", message: { content: [{ type: "tool_use", name: "RemoteTrigger", id: "one", input }] } });
const answer = (content, extra = {}) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "one", content }] }, ...extra });
const DONE = { type: "result", subtype: "success", is_error: false };
const ok = (action, body = '{"data":[],"trigger":{"id":"trig_a"},"session_id":"cse_a"}') =>
  ({ status: 0, stderr: "", stdout: events(use({ action, ...SENT[action] }), answer(`HTTP 200\n${body}`), DONE) });
/** The helper ended on its own error before it called the tool. */
const refused = (result) => ({ status: 1, stderr: "", stdout: events({ type: "result", subtype: "success", is_error: true, result }) });

/** One process's helpers over a scratch home, with every launch's arguments and every notice recorded. */
function helpers(t, { settings, project, env = {} } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "cloud-helper-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = path.join(home, "checkout");
  for (const [directory, content] of [[home, settings], [cwd, project]]) {
    mkdirSync(path.join(directory, ".claude"), { recursive: true });
    if (content !== undefined) writeFileSync(path.join(directory, ".claude", "settings.json"), typeof content === "string" ? content : JSON.stringify(content));
  }
  writeAtomic(ledgerPath(home), { ...readLedger(home), intents: [{ token: "intent" }] });
  const launches = [], notices = [];
  const state = helperState((line) => notices.push(line));
  const call = (action, reply, options = {}) => remoteTrigger(action, SENT[action], { home, cwd, env, helper: state, intent: "intent", pause: () => {}, ...options,
    run(command, args, transport) {
      assert.equal(command, "claude");
      launches.push(args);
      return reply(args, transport);
    } });
  return { call, launches, notices, state };
}
const isolated = (args) => ISOLATED_ARGS.every((flag, index) => args[args.indexOf(ISOLATED_ARGS[0]) + index] === flag);
const modelOf = (args) => args.includes("--model") ? args[args.indexOf("--model") + 1] : null;

test("ISS-16226 AC-70 the three reads load no settings, hooks or connectors", (t) => {
  const f = helpers(t);
  for (const action of READS) f.call(action, () => ok(action));
  assert.equal(f.launches.length, 3);
  for (const args of f.launches) {
    assert.equal(args[args.indexOf("--setting-sources") + 1], "", args.join(" "));
    assert.ok(args.includes("--strict-mcp-config"), args.join(" "));
    assert.equal(args[0], "-p");
    assert.ok(BASE.every((flag) => args.includes(flag)));
  }
  assert.deepEqual(f.notices, []);
});

test("ISS-16226 AC-70 create, update, run and get start with the person's settings and no added argument", (t) => {
  // The settings decide whether the call is approved: defaultMode "auto" lets a headless write through, the default mode cannot.
  const f = helpers(t, { settings: { permissions: { defaultMode: "auto" }, model: "opus", effortLevel: "xhigh" } });
  f.call("list_runs", () => ok("list_runs"));
  for (const action of SETTINGS_ACTIONS) {
    f.call(action, () => ok(action));
    const args = f.launches.at(-1);
    assert.match(args[1], /^Call RemoteTrigger exactly once/);
    assert.deepEqual(args.toSpliced(1, 1), ["-p", "--no-session-persistence", "--tools", "RemoteTrigger", "--allowedTools", "RemoteTrigger",
      "--max-turns", action === "create" ? "1" : "3", "--output-format", "stream-json", "--verbose"], action);
  }
});

test("ISS-16226 AC-70 a write refused for approval is reported with that message and is not sent again", (t) => {
  const approval = "Creating, changing or running a cloud scheduled task needs your approval: it runs Claude under your claude.ai account.";
  for (const action of ["create", "update", "run"]) for (const end of [DONE, { type: "result", subtype: "error_max_turns", is_error: true }]) {
    const f = helpers(t);
    f.call("list_runs", () => ok("list_runs"));
    assert.throws(() => f.call(action, () => ({ status: end.is_error ? 1 : 0, stderr: "", stdout: events(use({ action, ...SENT[action] }), answer(approval), end) })),
      (error) => error.message.includes(approval));
    assert.equal(f.launches.length, 2, `${action} is started once`);
    assert.deepEqual(f.launches.map(isolated), [true, false]);
  }
});

test("ISS-16226 AC-70 a setup that needs its settings to connect keeps them, and is told once", (t) => {
  for (const [settings, name] of [
    [{ env: { HTTPS_PROXY: "http://user:hidden@proxy.test" } }, "env.HTTPS_PROXY"], [{ env: { https_proxy: "x" } }, "env.https_proxy"],
    [{ env: { NODE_EXTRA_CA_CERTS: "/ca.pem" } }, "env.NODE_EXTRA_CA_CERTS"], [{ env: { ANTHROPIC_BASE_URL: "https://gateway.test" } }, "env.ANTHROPIC_BASE_URL"],
    [{ env: { CLAUDE_CODE_OAUTH_TOKEN: "hidden" } }, "env.CLAUDE_CODE_OAUTH_TOKEN"], [{ env: { CLAUDE_CONFIG_DIR: "/other" } }, "env.CLAUDE_CONFIG_DIR"],
    [{ apiKeyHelper: "/bin/hidden" }, "apiKeyHelper"], [{ permissions: { deny: ["RemoteTrigger"] } }, "permissions.deny"], ["{broken", "settings.json"],
  ]) {
    for (const source of ["settings", "project"]) {
      const f = helpers(t, { [source]: settings });
      f.call("list_runs", () => ok("list_runs"));
      f.call("list_runs", () => ok("list_runs"));
      for (const args of f.launches) {
        assert.equal(args.includes("--setting-sources"), false, name);
        assert.equal(modelOf(args), null, "today's launch names no model");
      }
      assert.equal(f.notices.length, 1, name);
      assert.ok(f.notices[0].includes(name), f.notices[0]);
      assert.doesNotMatch(f.notices[0], /hidden/, "a setting's value is never printed");
    }
  }
});

test("ISS-16226 AC-70 settings that do not affect the connection, or that the process already carries, are left out", (t) => {
  const f = helpers(t, { env: { HTTPS_PROXY: "http://proxy.test" },
    settings: { env: { HTTPS_PROXY: "http://proxy.test", CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1" }, hooks: {}, enabledPlugins: {}, permissions: { deny: ["WebFetch"] } } });
  f.call("list_runs", () => ok("list_runs"));
  assert.ok(isolated(f.launches[0]));
  assert.deepEqual(f.notices, []);
});

test("ISS-16226 AC-70 a read that starts only with its settings loaded gets them, and the process remembers it", (t) => {
  for (const action of READS) {
    const f = helpers(t);
    const sends = (args) => isolated(args) ? refused("Invalid API key") : ok(action);
    f.call(action, sends);
    assert.deepEqual(f.launches.map(isolated), [true, true, false], action);
    f.call(action, sends);
    assert.equal(f.launches.length, 4);
    assert.equal(f.notices.length, 1);
  }
});

test("ISS-16226 AC-70 a failed write is never sent again", (t) => {
  for (const action of ["create", "update", "run"]) {
    for (const reply of [
      refused("Invalid API key"),
      { status: 1, stderr: "", stdout: events(use({ action, ...SENT[action] }), { type: "result", subtype: "error_during_execution", is_error: true }) },
      { status: 1, stderr: "", stdout: events(use({ action, ...SENT[action] }), answer("HTTP 500\n{}"), { type: "result", subtype: "success", is_error: true }) },
      { status: null, signal: "SIGKILL", stderr: "", stdout: "" },
      { status: null, stderr: "", stdout: "", error: Object.assign(new Error("ENOBUFS"), { code: "ENOBUFS" }) },
      { status: 1, stderr: "", stdout: events({ type: "system", subtype: "init" }) },
    ]) {
      const f = helpers(t);
      assert.throws(() => f.call(action, () => reply));
      assert.equal(f.launches.length, 1, `${action} ${JSON.stringify(reply)}`);
    }
  }
});

test("ISS-16226 AC-70 once a read worked without settings, a later failure is reported as it is", (t) => {
  const f = helpers(t);
  f.call("list_runs", () => ok("list_runs"));
  assert.throws(() => f.call("list_runs", () => refused("OAuth session expired")), /OAuth session expired/);
  assert.equal(f.launches.length, 3, "the small model, then the default one, and no launch with settings");
});

test("ISS-16226 AC-71 only the three reads name a model, and their fallback is the person's own", (t) => {
  assert.match(READ_MODEL, /^[a-z]+$/, "an alias, not a dated model id");
  const chosen = helpers(t, { settings: { model: "opus", effortLevel: "medium" }, project: { model: "sonnet" } });
  for (const action of Object.keys(SENT)) {
    chosen.call(action, () => ok(action));
    assert.equal(modelOf(chosen.launches.at(-1)), READS.includes(action) ? READ_MODEL : null, action);
    assert.equal(chosen.launches.at(-1).includes("--effort"), false);
  }
  const small = (args) => modelOf(args) === READ_MODEL ? refused("The selected model may not exist") : ok("list_runs");
  chosen.call("list_runs", small);
  assert.equal(modelOf(chosen.launches.at(-1)), "sonnet");
  assert.ok(chosen.launches.at(-1).includes("--effort"));
  const shell = helpers(t, { settings: { model: "opus" }, env: { ANTHROPIC_MODEL: "sonnet" } });
  shell.call("list_runs", small);
  assert.equal(modelOf(shell.launches[1]), null, "a model set in the environment still wins");
});

test("ISS-16226 AC-71 a refused small model falls back to the default one without losing the poll, once per process", (t) => {
  for (const options of [{}, { singleAttempt: true }]) {
    const f = helpers(t);
    const reply = (args) => modelOf(args) === READ_MODEL ? refused("The selected model may not exist") : ok("list_runs");
    assert.deepEqual(f.call("list_runs", reply, options).data, []);
    assert.deepEqual(f.launches.map(modelOf), [READ_MODEL, null]);
    assert.ok(f.launches.every(isolated));
    f.call("list_runs", reply, options);
    assert.deepEqual(f.launches.map(modelOf), [READ_MODEL, null, null]);
    assert.equal(f.notices.length, 1);
    assert.match(f.notices[0], /may not exist/);
  }
});

test("ISS-16226 AC-71 an overloaded small model costs one read, and a network blip does not bring the settings back", (t) => {
  const overloaded = refused('API Error: 529 {"type":"overloaded_error"}');
  const f = helpers(t);
  assert.deepEqual(f.call("list_runs", (args) => modelOf(args) === READ_MODEL ? overloaded : ok("list_runs")).data, []);
  f.call("list_runs", () => ok("list_runs"));
  assert.deepEqual(f.launches.map(modelOf), [READ_MODEL, null, READ_MODEL]);
  const first = helpers(t);
  first.call("list_runs", (args) => isolated(args) ? refused("API Error: Unable to connect (ECONNRESET)") : ok("list_runs"));
  first.call("list_runs", () => ok("list_runs"));
  assert.deepEqual(first.launches.map(isolated), [true, true, false, true]);
  assert.deepEqual([...f.notices, ...first.notices], []);
});

test("ISS-16226 AC-71 a refused small model is not tried again when its fallback fails too", (t) => {
  const f = helpers(t);
  const timeout = { status: null, stdout: "", stderr: "", error: Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }) };
  assert.throws(() => f.call("list_runs", (args) => modelOf(args) === READ_MODEL ? refused("The selected model may not exist") : timeout, { singleAttempt: true }),
    { code: "CLOUD_CALL_TIMEOUT" });
  f.call("list_runs", () => ok("list_runs"));
  assert.deepEqual(f.launches.map(modelOf), [READ_MODEL, null, null]);
});

test("ISS-16226 AC-71 a small model that mishandles one read costs that read only", (t) => {
  const twice = events(use({ action: "list_runs", ...SENT.list_runs }), answer("HTTP 200\n{}"), answer("HTTP 200\n{}"), DONE);
  for (const slip of [
    { status: 0, stderr: "", stdout: events(DONE) }, { status: 0, stderr: "", stdout: twice },
    { status: 0, stderr: "", stdout: events(use({ action: "list_runs", trigger_id: "trig_other" }), answer('HTTP 200\n{"data":["wrong"]}'), DONE) },
  ]) {
    const f = helpers(t);
    assert.deepEqual(f.call("list_runs", (args) => modelOf(args) === READ_MODEL ? slip : ok("list_runs")).data, []);
    f.call("list_runs", () => ok("list_runs"));
    assert.deepEqual(f.launches.map(modelOf), [READ_MODEL, null, READ_MODEL]);
    assert.deepEqual(f.notices, []);
  }
});

test("ISS-16226 AC-71 a provider answer or a timeout is not repeated on another model, and one read stays within its own time", (t) => {
  const http = helpers(t);
  assert.throws(() => http.call("list_runs", () => ({ ...ok("list_runs"), stdout: events(use({ action: "list_runs", ...SENT.list_runs }), answer("HTTP 404\n{}"), DONE) })), { httpStatus: 404 });
  assert.equal(http.launches.length, 1);
  const mute = helpers(t);
  assert.throws(() => mute.call("list_runs", () => ({ status: 2, stdout: "", stderr: "" })), /list_runs failed/);
  assert.equal(mute.launches.length, 1, "a Claude that ends without a word is not started again");
  const slow = helpers(t);
  const timeout = { status: null, stdout: "", stderr: "", error: Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }) };
  assert.throws(() => slow.call("list_runs", () => timeout, { singleAttempt: true }), { code: "CLOUD_CALL_TIMEOUT" });
  assert.equal(slow.launches.length, 1);
  const bounded = helpers(t);
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  const budgets = [];
  bounded.call("list_runs", (args, transport) => {
    budgets.push(transport.timeout);
    now += 10_000;
    return modelOf(args) === READ_MODEL ? refused("unavailable") : ok("list_runs");
  }, { timeout: 35_000, singleAttempt: true });
  assert.deepEqual(budgets, [35_000, 25_000]);
});

test("ISS-16226 AC-71 a run log far larger than a small model reads is returned whole or read again, never cut", (t) => {
  const tail = "assistant: last line of the log";
  const log = `${"x".repeat(80)}\n`.repeat(25_000) + tail;
  const json = `{"session_id":"cse_a"}\n${log}`;
  const sent = { action: "get_run_log", ...SENT.get_run_log };
  // Claude Code shows the model a 2 KB preview of a result this large; the event carries the whole reply.
  const placeholder = `<persisted-output>\nOutput too large. Full output saved to: /nonexistent/one.txt\n\nPreview (first 2KB):\n${json.slice(0, 2048)}\n</persisted-output>`;
  const whole = answer(placeholder, { tool_use_result: { status: 200, json } });
  const f = helpers(t);
  assert.equal(f.call("get_run_log", () => ({ status: 0, stderr: "", stdout: events(use(sent), whole, DONE) })).log, log);
  assert.deepEqual(f.launches.map(modelOf), [READ_MODEL]);
  // The small model stops early, before or after the result arrives: the default model reads the log again.
  const stopped = { type: "result", subtype: "error_during_execution", is_error: true, errors: ["prompt is too long"] };
  for (const stream of [events(use(sent), whole, stopped), events(use(sent), stopped)]) {
    const early = helpers(t);
    const result = early.call("get_run_log", (args) => modelOf(args) === READ_MODEL ? { status: 1, stderr: "", stdout: stream }
      : { status: 0, stderr: "", stdout: events(use(sent), whole, DONE) });
    assert.ok(result.log.endsWith(tail) && result.log.length === log.length);
    assert.deepEqual(early.launches.map(modelOf), [READ_MODEL, null]);
  }
  assert.throws(() => helpers(t).call("get_run_log", () => ({ status: 0, stderr: "", stdout: events(use(sent), answer(placeholder), DONE) })),
    { code: "CLOUD_RESULT_TOO_LARGE" }, "a preview alone is never read as the log");
});

const MINUTE = 60_000;
/** Poll one fake run that finishes at `finishAt`, recording when each read happened. */
async function pollRun({ finishAt, startedAt = 0, from = 0, request = {} }) {
  let now = from;
  const reads = [];
  const finished = await pollTask({ provider: "claude", routineId: "trig_a", runId: "run-a", taskId: "run-a", startedAt: new Date(startedAt).toISOString() },
    { repository: "closedloop-ai/claude-plugins", ...request }, { now: () => now, sleep: async (ms) => { now += ms; },
      remote: (action) => {
        if (action === "get_run_log") return { log: "done" };
        reads.push(now);
        return { data: [now >= finishAt
          ? { id: "run-a", session_id: "cse_a", status: "active", worker_status: "idle", last_event_at: new Date(finishAt).toISOString() }
          : { id: "run-a", session_id: "cse_a", status: "active", worker_status: "running" }] };
      } });
  assert.equal(finished.status, "completed");
  return { reads, gaps: reads.slice(1).map((time, index) => time - reads[index]), finishedAt: now };
}

test("ISS-16226 AC-72 polls every 30 seconds at first, then every minute, and still confirms a finish quickly", async () => {
  const long = await pollRun({ finishAt: 40 * MINUTE + 1 });
  assert.ok(long.gaps.slice(0, 19).every((gap) => gap === 30_000), "the first ten minutes keep today's pace");
  assert.equal(long.gaps.at(-2), 60_000);
  assert.equal(long.gaps.at(-1), 30_000, "a finish waiting for its second read keeps the short interval");
  assert.ok(long.finishedAt - 40 * MINUTE <= 90_000);
  assert.ok(long.reads.length < 55, `${long.reads.length} reads in 40 minutes`);
  const short = await pollRun({ finishAt: 4 * MINUTE });
  assert.ok(short.gaps.every((gap) => gap === 30_000));
});

test("ISS-16226 AC-128 a run that ends in the environment's setup is reported within two minutes, for one more log read", async () => {
  const setup = '[2026-12-26T02:23:31Z] env[error]: Setup script failed\n[2026-12-26T02:23:31Z] assistant: Setup script failed with exit code 1. Script output: Get:1';
  // cse_01H58iaftKNNUcEHG64NefZf: the setup failed after 35 s and the provider kept calling the run active for 9 minutes.
  const poll = async (log, { from = 0 } = {}) => {
    let now = from;
    const logs = [], bounds = [];
    const finished = await pollTask({ provider: "claude", routineId: "trig_a", runId: "run-a", taskId: "run-a", startedAt: new Date(0).toISOString() },
      { repository: "closedloop-ai/claude-plugins" }, { now: () => now, sleep: async (ms) => { now += ms; }, remote: (action, _, bound) => {
        now += 12_000;
        if (action === "get_run_log") { logs.push(now); bounds.push(bound); return log(now); }
        return { data: [{ id: "run-a", session_id: "cse_a", status: now >= 9 * MINUTE ? "archived" : "active", worker_status: "running" }] };
      } });
    return { finished, now, logs, bounds };
  };
  const failed = await poll(() => ({ session_id: "cse_a", log: setup }));
  assert.equal(failed.finished.status, "archived");
  assert.match(failed.finished.initError, /^Setup script failed with exit code 1\./);
  assert.ok(failed.now <= 2 * MINUTE, `${failed.now} ms`);
  assert.deepEqual(failed.bounds, [{ timeout: 90_000, retryTimeouts: false }], "a log read that hangs cannot hold the poll");
  // The log records the failure before the line with its exit code. An error without the code is never saved.
  let reads = 0;
  const partly = await poll(() => ({ session_id: "cse_a", log: (reads += 1) === 1 ? setup.split("\n")[0] : setup }));
  assert.match(partly.finished.initError, /^Setup script failed with exit code 1\./);
  assert.equal(partly.logs.length, 2);
  const quoted = '[2026-12-26T02:23:31Z] tool_result: the notes say env[error]: Setup script failed';
  for (const log of [() => ({ session_id: "cse_a", log: quoted }), () => ({ session_id: "cse_other", log: setup }), () => { throw new Error("log read failed"); }]) {
    const working = await poll(log);
    assert.ok(working.now >= 9 * MINUTE, "a run that is still working is polled to its end");
    assert.equal(working.logs.length, 1, "one early look, not a second polling loop");
  }
  assert.deepEqual((await poll(() => ({ session_id: "cse_a", log: setup }), { from: 6 * MINUTE })).logs, [], "a poll resumed later takes no early look");
});

test("ISS-16226 AC-72 a run that finishes shortly before the deadline is still read as finished", async () => {
  // Reads drift off the whole minute, so every offset of the read times is tried against every finish.
  for (let offset = 0; offset < MINUTE; offset += 10_000) for (let before = 65_000; before <= 150_000; before += 5_000) {
    await pollRun({ from: 15 * MINUTE + offset, finishAt: 100 * MINUTE - before });
    await pollRun({ from: 15 * MINUTE + offset, finishAt: 30 * MINUTE - before, request: { maxWallMs: 30 * MINUTE } });
  }
});

test("ISS-16226 AC-72 a rejoined long run starts slow, an explicit pollMs wins, and the request identity does not change", async () => {
  const rejoined = await pollRun({ from: 50 * MINUTE, finishAt: 53 * MINUTE });
  assert.equal(rejoined.gaps[0], 60_000);
  const explicit = await pollRun({ finishAt: 20 * MINUTE, request: { pollMs: 10_000 } });
  assert.ok(explicit.gaps.every((gap) => gap === 10_000));
  const request = Object.freeze({ repository: "closedloop-ai/claude-plugins", branch: "main", lanes: [{ name: "unit" }] });
  await pollRun({ finishAt: 12 * MINUTE, request });
  assert.equal(requestDigest(request), createHash("sha256").update(JSON.stringify(request)).digest("hex"), "an older release computes the same identity");
});
