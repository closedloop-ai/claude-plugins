import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {machineTestReport} from "./cloud-outcome-test-fixture.mjs";
import { currentClaudeIdentity } from "./cloud-account-pin.mjs";
import { confirmCloudEnvironment } from "./cloud-validation-environment.mjs";
import { checkCloudSetup } from "./cloud-environment.mjs";
import { ledgerPath, NO_EXECUTOR, readLedger, recordEnvironmentPin, runOnStanding } from "./cloud-routines.mjs";
import { createStreamDir, remoteTriggerPrompt } from "./cloud-trigger-stream.mjs";
import { writeAtomic } from "./owned-state.mjs";
import { remoteTrigger, validateCommit } from "./cloud-worker.mjs";
import { git, makeCheckout, makeHome } from "../../../../vibe/skills/vibe/scripts/test-fixtures.mjs";

const ACCOUNT = "a0a01111-1111-4111-a111-111111111111";
const SWITCHED = "b0b02222-2222-4222-b222-222222222222";
const ORG = "c0c03333-3333-4333-a333-333333333333";
const ENV = "env_01LxFsf5RAQbZ2Yuuv7Bx4x8";
const OTHER = "env_01DDp7GK2XnFsuEnwRx26ehW";
const request = { claudeEnvironment: ENV };
const pin = { environmentId: ENV, accountUuid: ACCOUNT, organizationUuid: ORG };
const routine = (id, environment) => ({ id, job_config: { ccr: { environment_id: environment } } });

test("ISS-14476 validates observed account and exact environment instead of accepting a stale pin", async (t) => {
  const { home, cleanup } = makeHome("vibe-account-pin-");
  t.after(cleanup);
  await recordEnvironmentPin({ home, ...pin });
  assert.equal(readLedger(home).environmentPin.accountUuid, ACCOUNT);
  const commit = "a".repeat(40);
  const checks = { workspace: true, nonRoot: true, ports: true, chromium: true, chromium1254:true, gitUtc: true,
    zsh: true, uv: true, python313: true, node24: true, pnpm: true, display: true };
  confirmCloudEnvironment({ home, pin, environmentId: ENV, tool: { commit, ref: "refs/heads/fixture" }, sessionId: "session",
    completed: true, outcome: { name: "cloud-capabilities", exitCode: 0, stdoutTail: "CLOUD_HOST_RUNTIME " + JSON.stringify({ commit, checks }) } });
  const current = { uuid: ACCOUNT, organizationUuid: ORG };
  const check = (data, account = current, environment = request) =>
    checkCloudSetup(environment, { home, account, environmentPin: pin, remote: () => ({ data }) });
  assert.equal(check([routine("owned", ENV), routine("other", OTHER)]).ok, true);
  assert.equal(check([]).checks.find(({ check }) => check === "environment-use").ok, null);
  const unused = check([routine("other", OTHER)]);
  assert.equal(unused.ok, false);
  assert.equal(unused.checks.find(({ check }) => check === "environment-use").ok, false);
  assert.match(unused.checks.find(({ check }) => check === "environment-use").detail, /Re-pin.*this account/);
  let lookedUp = 0;
  const switched = checkCloudSetup(request, { account: { ...current, uuid: SWITCHED }, environmentPin: pin,
    remote: () => { lookedUp += 1; return { data: [routine("wrong", ENV)] }; } });
  assert.equal(switched.ok, false);
  assert.match(switched.checks.find(({ check }) => check === "account-pin").detail, /differs from the recorded pin/);
  assert.equal(lookedUp, 0);
  assert.equal(check([routine("other", OTHER)], current, { claudeEnvironment: OTHER }).ok, false);
  const fallback = checkCloudSetup(request, {
    home, account: current, environmentPin: pin, standing: { id: "old" },
    remote: (action) => action === "get" ? { trigger: routine("old", OTHER) } : { data: [routine("owned", ENV)] },
  });
  assert.equal(fallback.ok, true);
});

test("ISS-14476 accepts OAuth UUID only for the active Claude profile", () => {
  const home = "/fixture-home";
  const verified = {
    loggedIn: true, authMethod: "claude.ai", storedClaudeAiLogin: true,
    configDirectory: path.join(home, ".claude"), email: "fixture@example.invalid",
  };
  const run = (status) => () => ({ status: 0, stdout: JSON.stringify(status) });
  const profile = { accountUuid: ACCOUNT, emailAddress: verified.email };
  assert.deepEqual(currentClaudeIdentity({ home, run: run(verified), profile: (file) => {
    assert.equal(file, path.join(home, ".claude.json"));
    return profile;
  } }), { accountUuid: ACCOUNT });
  assert.throws(() => currentClaudeIdentity({ home, run: run(verified), profile: () => ({ ...profile, emailAddress: "different@example.invalid" }) }),
    /current|active Claude login/);
  assert.throws(() => currentClaudeIdentity({ home, run: run({ ...verified, loggedIn: false }), profile: () => profile }),
    /CLOUD_ACCOUNT_UNVERIFIED/);
});

/**
 * The Claude stream of a create whose tool input Claude Code could not parse, as captured from a denied local
 * `claude -p` run of the real create prompt: the model closed the input with one brace too many.
 */
function rejectedCreateStream(sent) {
  const raw = `${JSON.stringify(sent).replace('{"action":"create","body":', '{"action": "create", "body": ')}}`;
  return [
    { type: "system", subtype: "init", model: "claude-opus-5-5", permissionMode: "default", tools: ["RemoteTrigger"] },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_rejected", name: "RemoteTrigger", input: { __unparsedToolInput: { raw, len: raw.length } }, caller: { type: "direct" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_rejected", is_error: true,
      content: `<tool_use_error>InputValidationError: RemoteTrigger was called with input that could not be parsed as JSON.\nYou sent (first 200 of ${raw.length} bytes): ${raw.slice(0, 200)}\nCommon causes: unescaped backslashes in file paths (use / or \\\\), unescaped control characters, or truncated output. Retry with valid JSON.</tool_use_error>` }] },
      tool_use_result: `InputValidationError: JSON parse failed (${raw.length} bytes)` },
    { type: "result", subtype: "error_max_turns", is_error: true, num_turns: 2, terminal_reason: "max_turns", errors: ["Reached maximum number of turns (1)"] },
  ].map((event) => JSON.stringify(event)).join("\n");
}

const APPROVAL_TEXT = "Creating, changing or running a cloud scheduled task needs your approval: it runs Claude under your claude.ai account.";
/** The stream Claude Code 2.1.357 printed for a call nobody could approve, cut to the fields vibe reads. */
function approvalStream(sent, terminal) {
  return [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_denied", name: "RemoteTrigger", input: sent }] } },
    { type: "user", message: { content: [{ type: "tool_result", content: APPROVAL_TEXT, is_error: true, tool_use_id: "toolu_denied" }] }, tool_use_result: `Error: ${APPROVAL_TEXT}` },
    { ...terminal, permission_denials: [{ tool_name: "RemoteTrigger", tool_use_id: "toolu_denied", tool_input: sent }] },
  ].map((event) => JSON.stringify(event)).join("\n");
}

function cloudFixture(t, { refused = false, duplicate = false, rejected = 0, listTimesOut = false, person = {} } = {}) {
  const fixture = makeHome("vibe-confirm-create-");
  t.after(fixture.cleanup);
  const worktree = path.join(fixture.root, "repo");
  const repository = "closedloop-ai/claude-plugins";
  makeCheckout({ ...fixture, checkout: worktree, remoteUrl: `https://github.com/${repository}.git` });
  const commit = git(worktree, ["rev-parse", "HEAD"], fixture.home);
  const calls = [];
  let runCount = 0;
  let creates = 0;
  let activeRequest;
  const remote = (action, body, options = {}) => remoteTrigger(action, body, {
    ...options, home: fixture.home, run: (_command, args) => {
      const sent = JSON.parse(args[1].split("complete tool input:")[1].split("Do not call")[0]);
      const maxTurns = Number(args[args.indexOf("--max-turns") + 1]);
      calls.push({ action, maxTurns, sent, intents: readLedger(fixture.home).intents.map(({ token }) => token) });
      if (action === person.refuses) return action === "create"
        ? { status: 1, stdout: approvalStream(sent, { type: "result", subtype: "error_max_turns", is_error: true }), stderr: "" }
        : { status: 0, stdout: approvalStream(sent, { type: "result", subtype: "success", is_error: false }), stderr: "" };
      if (action === "create" && (creates += 1) <= rejected) return { status: 1, stdout: rejectedCreateStream(sent), stderr: "" };
      let value;
      let head = "HTTP 200";
      let tail = "";
      if (action === "create") {
        head = refused ? "HTTP 400" : "HTTP 200 CREATE_TRIGGER_OUTCOME_CREATED";
        value = refused ? { error: { code: "environment_not_found" } } : { trigger: { id: "standing-fixture", mcp_connections: [] } };
      } else if (action === "list" && refused) {
        if (listTimesOut) return { status: null, error: Object.assign(new Error("list timed out"), { code: "ETIMEDOUT" }), stdout: "", stderr: "" };
        value = { data: [routine("other-fixture", OTHER)] };
      } else if (action === "update") {
        // At the precise update boundary, create already exists durably without its intent.
        assert.equal(readLedger(fixture.home).standing?.id, "standing-fixture");
        assert.deepEqual(readLedger(fixture.home).intents, []);
        value = { trigger: { id: "standing-fixture", mcp_connections: [] } };
      } else if (action === "run") {
        runCount += 1;
        value = { run_id: `run-${runCount}`, session_id: `session-${runCount}` };
      } else if (action === "list_runs") {
        value = { data: [{ id: `run-${runCount}`, status: "active", worker_status: "idle", session_id: `session-${runCount}` }] };
      } else if (action === "get_run_log") {
        value = { session_id: `session-${runCount}` };
        tail = "\n" + machineTestReport(activeRequest,[0]);
      } else {
        assert.fail("unexpected fixture operation " + action);
      }
      const turnLimitReached = action === "create" || (action === "list" && maxTurns === 1);
      const terminal = turnLimitReached ? { type: "result", subtype: "error_max_turns", is_error: true, num_turns: 3 }
        : { type: "result", subtype: "success", is_error: false };
      const events = [
        { type: "assistant", message: { content: [{ type: "tool_use", name: "RemoteTrigger", id: "verified", input: sent }] } },
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "verified", content: head + "\n" + JSON.stringify(value) + tail }] } },
        terminal,
      ];
      if (duplicate && action === "create") events.splice(2, 0, events[1]);
      return { status: turnLimitReached ? 1 : 0, stdout: events.map(JSON.stringify).join("\n"), stderr: "" };
    },
  });
  const validate = (name = "unit") => {
    activeRequest={ worktree, repository, provider: "claude", model: "claude-sonnet-5-5", commit, branch: "main",
      claudeEnvironment: ENV, lanes: [{ name, command: "node --test selected.test.mjs" }], pollMs: 1000 };
    return validateCommit(activeRequest,{ remote, executor: NO_EXECUTOR, sleep: async () => {}, home: fixture.home });
  };
  return { ...fixture, calls, validate };
}

test("ISS-14476 adopts a verified create after agent max-turn and reuses it for the next validation", async (t) => {
  const f = cloudFixture(t);
  assert.equal((await f.validate()).passed, true);
  assert.equal((await f.validate("second-unit")).passed, true);
  assert.deepEqual(f.calls.filter(({ action }) => action === "create").map(({ maxTurns }) => maxTurns), [1]);
  assert.deepEqual(f.calls.filter(({ action }) => action === "run").map(({ sent }) => sent.trigger_id),
    ["standing-fixture", "standing-fixture"]);
  assert.equal(readLedger(f.home).standing?.id, "standing-fixture");
  assert.deepEqual(readLedger(f.home).intents, []);
});

test("ISS-14476 clears a confirmed environment refusal and never retries the create agent", async (t) => {
  const f = cloudFixture(t, { refused: true });
  await assert.rejects(f.validate(), new RegExp(`environment_not_found.*Re-pin the environment for this account.*${OTHER}`, "s"));
  assert.deepEqual(f.calls.map(({ action, maxTurns }) => [action, maxTurns]), [["create", 1], ["list", 1]],
    "the refusal allows one read-only lookup and never resends create");
  assert.deepEqual(readLedger(f.home).intents, []);
  assert.equal(readLedger(f.home).standing, null);
});

for (const [action, before] of [["create", []], ["update", ["create"]], ["run", ["create", "update"]]]) {
  test(`ISS-16226 AC-80 ${action} refused for approval keeps Claude Code's text, says who decides and holds nothing back`, async (t) => {
    const person = { refuses: action };
    const f = cloudFixture(t, { person });
    await assert.rejects(f.validate(), (error) => {
      assert.equal(error.code, "CLOUD_APPROVAL_REFUSED");
      assert.notEqual(error.launchUncertain, true, "nothing holds the slot for a run that never started");
      for (const part of [APPROVAL_TEXT, "Nothing started.", "The person's Claude settings decide this", "show them this message", '"Approval to launch" in vibe\'s references/cloud.md']) {
        assert.ok(error.message.includes(part), `${part}\n${error.message}`);
      }
      return true;
    });
    assert.deepEqual(f.calls.map((call) => call.action), [...before, action], "one try and no retry");
    assert.deepEqual(readLedger(f.home).intents, []);
    // Once the person allows it, the same request starts at once.
    person.refuses = null;
    assert.equal((await f.validate()).passed, true);
  });
}

test("ISS-16226 AC-80 a call Claude Code did run is never reported as refused for approval", (t) => {
  const { home, cleanup } = makeHome("vibe-approval-");
  t.after(cleanup);
  const sent = { action: "run", trigger_id: "trig_a" };
  const denied = approvalStream(sent, { type: "result", subtype: "success", is_error: false }).split("\n");
  const ran = [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_ran", name: "RemoteTrigger", input: sent }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_ran", content: 'HTTP 200\n{"run_id":"run-1"}' }] } },
  ].map((event) => JSON.stringify(event));
  const run = (lines) => () => remoteTrigger("run", { trigger_id: "trig_a" }, { home, run: () => ({ status: 0, stdout: lines.join("\n"), stderr: "" }) });
  assert.throws(run(denied), { code: "CLOUD_APPROVAL_REFUSED" });
  assert.throws(run([...denied.slice(0, 2), ...ran, denied[2]]), (error) => error.code !== "CLOUD_APPROVAL_REFUSED");
  assert.throws(run([...denied.slice(0, 2), ran[0], denied[2]]), (error) => error.code !== "CLOUD_APPROVAL_REFUSED");
});

test("ISS-14476 leaves an ambiguous duplicate create result for intent reconciliation", async (t) => {
  const f = cloudFixture(t, { duplicate: true });
  await assert.rejects(f.validate(), /RemoteTrigger create failed/);
  assert.deepEqual(f.calls.map(({ action }) => action), ["create"]);
  assert.equal(readLedger(f.home).standing, null);
  assert.equal(readLedger(f.home).intents.length, 1);
});

const tokenOf = (sent) => sent.body.job_config.ccr.events[0].data.message.content;
const keptStreams = (home) => {
  const dir = createStreamDir(home);
  return existsSync(dir) ? readdirSync(dir).sort().map((name) => JSON.parse(readFileSync(path.join(dir, name), "utf8"))) : [];
};

test("ISS-14874 ROUTINE-2 ROUTINE-3 ROUTINE-4 a create Claude Code refused before running drops its intent, keeps its stream and sends one fresh create that becomes the standing routine", async (t) => {
  const f = cloudFixture(t, { rejected: 1 });
  assert.equal((await f.validate()).passed, true);
  const creates = f.calls.filter(({ action }) => action === "create");
  assert.deepEqual(creates.map(({ maxTurns }) => maxTurns), [1, 1], "each create keeps its single turn");
  const [first, second] = creates.map(({ sent }) => tokenOf(sent));
  assert.match(first, /^VIBE_ROUTINE_TOKEN [0-9a-f-]{36}$/);
  assert.notEqual(second, first, "the fresh create carries a new intent token");
  assert.equal(creates[1].intents.length, 1, "the refused create's intent was dropped before the fresh one was recorded");
  assert.equal(`VIBE_ROUTINE_TOKEN ${creates[1].intents[0]}`, second);
  assert.deepEqual(readLedger(f.home).intents, []);
  assert.equal(readLedger(f.home).standing?.id, "standing-fixture");
  const [kept, ...more] = keptStreams(f.home);
  assert.deepEqual(more, [], "only the failed create keeps a stream");
  assert.equal(`VIBE_ROUTINE_TOKEN ${kept.intent}`, first);
  assert.equal(kept.exitStatus, 1);
  assert.ok(kept.lines.some((line) => line.includes("<tool_use_error>InputValidationError: RemoteTrigger was called with input that could not be parsed as JSON.")));
  assert.ok(kept.lines.some((line) => line.includes('"__unparsedToolInput"')));
});

test("ISS-14874 ROUTINE-3 a second refusal before running is thrown after exactly two creates and leaves no intent", async (t) => {
  const f = cloudFixture(t, { rejected: 2 });
  await assert.rejects(f.validate(), /Claude Code refused the RemoteTrigger create input before running it, so nothing reached the routine service.*\[stream kept at .*create-streams/s);
  assert.deepEqual(f.calls.map(({ action, maxTurns }) => [action, maxTurns]), [["create", 1], ["create", 1]]);
  assert.deepEqual(readLedger(f.home).intents, []);
  assert.equal(readLedger(f.home).standing, null);
  assert.equal(keptStreams(f.home).length, 2);
});

test("ISS-14874 ROUTINE-3 ROUTINE-4 a real refusal still sends one create and keeps its stream, and a created routine keeps none", async (t) => {
  const refused = cloudFixture(t, { refused: true, listTimesOut: true });
  await assert.rejects(refused.validate(), /environment_not_found/);
  assert.deepEqual(refused.calls.map(({ action, maxTurns }) => [action, maxTurns]), [["create", 1], ["list", 1]],
    "even a timed-out lookup leaves the 4xx create at one attempt");
  assert.deepEqual(readLedger(refused.home).intents, []);
  const [kept, ...more] = keptStreams(refused.home);
  assert.deepEqual(more, []);
  assert.ok(kept.lines.some((line) => line.includes("environment_not_found")));
  const created = cloudFixture(t);
  assert.equal((await created.validate()).passed, true);
  assert.deepEqual(keptStreams(created.home), []);
});

test("ISS-14874 ROUTINE-2 only a stream whose every call was refused unparsed, with none unanswered, is classed as not run", (t) => {
  const { home, cleanup } = makeHome("vibe-not-run-");
  t.after(cleanup);
  const token = "intent-fixture";
  mkdirSync(path.dirname(ledgerPath(home)), { recursive: true });
  writeFileSync(ledgerPath(home), JSON.stringify({ ...readLedger(home), intents: [{ token, name: "vibe cloud worker", requestedAt: new Date().toISOString(), pid: process.pid }] }));
  const sent = { action: "create", body: { name: "vibe cloud worker" } };
  const rejected = rejectedCreateStream(sent).split("\n");
  const created = (id) => [
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "RemoteTrigger", input: sent }] } }),
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: 'HTTP 200 CREATE_TRIGGER_OUTCOME_CREATED\n{"trigger":{"id":"trig_made"}}' }] } }),
  ];
  const create = (stdout, extra = {}) => () => remoteTrigger("create", { body: sent.body }, { home, intent: token, run: () => ({ status: 1, stdout, stderr: "", ...extra }) });
  assert.throws(create(rejected.join("\n")), { code: "CLOUD_TOOL_NOT_EXECUTED" });
  // A refused call followed by one that ran reached the service: it stays an unproven create for intent reconciliation.
  assert.throws(create([...rejected.slice(0, 3), ...created("toolu_ran"), rejected[3]].join("\n")),
    (error) => error.code !== "CLOUD_TOOL_NOT_EXECUTED" && /RemoteTrigger create failed.*CREATE_TRIGGER_OUTCOME_CREATED/.test(error.message));
  // A call with no answer may still have run.
  const unanswered = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_open", name: "RemoteTrigger", input: sent }] } });
  assert.throws(create([...rejected.slice(0, 3), unanswered, rejected[3]].join("\n")), (error) => error.code !== "CLOUD_TOOL_NOT_EXECUTED" && /RemoteTrigger create/.test(error.message));
  // A process error (here its output overflowed) leaves the stream unproven.
  assert.throws(create(rejected.join("\n"), { error: Object.assign(new Error("spawnSync claude ENOBUFS"), { code: "ENOBUFS" }) }), (error) => error.code !== "CLOUD_TOOL_NOT_EXECUTED");
  assert.throws(create(rejected.join("\n"), { status: null, error: Object.assign(new Error("spawnSync claude ETIMEDOUT"), { code: "ETIMEDOUT" }) }), { code: "CLOUD_CALL_TIMEOUT" });
  // A tool error on an input that did parse is not this rejection.
  const parsedError = rejected.map((line) => {
    const event = JSON.parse(line);
    const use = event.message?.content?.[0];
    if (use?.type === "tool_use") use.input = sent;
    return JSON.stringify(event);
  });
  assert.ok(parsedError[1].includes('"input":{"action":"create"'), "the fixture's call now carries a parsed input");
  assert.throws(create(parsedError.join("\n")), (error) => error.code !== "CLOUD_TOOL_NOT_EXECUTED");
});

test("ISS-14874 ROUTINE-1 the RemoteTrigger prompt gives the tool input indented, one key per line", () => {
  assert.equal(remoteTriggerPrompt({ action: "get", trigger_id: "trig_1" }),
    'Call RemoteTrigger exactly once with this complete tool input:\n\n{\n  "action": "get",\n  "trigger_id": "trig_1"\n}\n\nDo not call any other tool or take any other action.');
});


test("ISS-14476 switches the standing routine ledger only on an explicit account re-pin", async (t) => {
  const fixture = makeHome("vibe-account-repin-");
  t.after(fixture.cleanup);
  const { home } = fixture;
  await recordEnvironmentPin({ home, environmentId: ENV, accountUuid: ACCOUNT });
  const actions = [];
  const remote = (action) => {
    actions.push(action);
    if (action === "create" || action === "update") return { trigger: { id: "original-standing", mcp_connections: [] } };
    if (action === "run") return { run_id: "known-run" };
    assert.fail("unexpected remote operation " + action);
  };
  const start = (uuid, id = ENV) => runOnStanding({ home, remote, account: () => uuid, environment: { id },
    ccr: { environment_id: id }, brief: "harmless fixture", waitMs: 1000 });
  await start(ACCOUNT);
  await assert.rejects(() => start(SWITCHED), /differs from the recorded pin/);
  await assert.rejects(() => start(ACCOUNT, OTHER), /differs from the recorded pin/);
  assert.deepEqual(actions, ["create", "update", "run"]);
  await recordEnvironmentPin({ home, environmentId: OTHER, accountUuid: SWITCHED });
  const switched = readLedger(home);
  assert.equal(switched.standing, null);
  assert.equal(switched.environmentAccounts[ACCOUNT].standing.id, "original-standing");
  await recordEnvironmentPin({ home, environmentId: ENV, accountUuid: ACCOUNT });
  const restored = readLedger(home);
  assert.equal(restored.standing.id, "original-standing");
  assert.equal(restored.runs[0].runId, "known-run");
  assert.equal(restored.environmentAccounts[SWITCHED].standing, null);
});

test("the check command derives the live account itself and fails a changed or unverifiable account instead of skipping it", async (t) => {
  const { chmodSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const { home, root, cleanup } = makeHome("vibe-check-account-");
  t.after(cleanup);
  const PINNED = "11111111-1111-4111-8111-111111111111", OTHER = "22222222-2222-4222-8222-222222222222", ENV = "env_01ALDURMXf2BZUpvBm512QbA";
  await recordEnvironmentPin({ home, environmentId: ENV, accountUuid: PINNED, organizationUuid: ORG });
  const bin = path.join(root, "bin");
  mkdirSync(bin, { recursive: true });
  const fake = (status) => {
    writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nif [ "$1" = auth ]; then ${status}; fi\nexit 1\n`);
    chmodSync(path.join(bin, "claude"), 0o755);
  };
  const request = path.join(root, "request.json");
  writeFileSync(request, JSON.stringify({ claudeEnvironment: ENV }));
  const check = () => {
    const result = spawnSync(process.execPath, [new URL("./cloud-worker.mjs", import.meta.url).pathname, "check", "--request", request],
      { encoding: "utf8", cwd: root, env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, VIBE_CLOUD_CLAUDE_ENV: ENV } });
    return { status: result.status, row: JSON.parse(result.stdout).checks.find((entry) => entry.check === "account-pin"), raw: result.stdout + result.stderr };
  };
  fake(`printf '%s' '{"loggedIn":true,"authMethod":"claude.ai","storedClaudeAiLogin":true,"accountUuid":"${OTHER}","orgId":"${ORG}"}'; exit 0`);
  const changed = check();
  assert.equal(changed.status, 1, changed.raw);
  assert.equal(changed.row?.ok, false);
  assert.equal(changed.row?.code, "CLOUD_ACCOUNT_PIN_MISMATCH");
  fake("exit 1");
  const unverified = check();
  assert.equal(unverified.status, 1, unverified.raw);
  assert.equal(unverified.row?.ok, false, "an unreadable login is a failed check, never a skipped one");
  assert.equal(unverified.row?.code, "CLOUD_ACCOUNT_UNVERIFIED");
  fake(`printf '%s' '{"loggedIn":true,"authMethod":"claude.ai","storedClaudeAiLogin":true,"accountUuid":"${PINNED}","orgId":"${ORG}"}'; exit 0`);
  assert.equal(check().row?.ok, true, "the pinned account and environment match");
});

test("ISS-14023 the same account cannot dispatch from the wrong organization", async (t) => {
  const { home, cleanup } = makeHome("vibe-cloud-organization-");
  t.after(cleanup);
  const organizationUuid = "11111111-1111-4111-8111-111111111111";
  const other = "22222222-2222-4222-8222-222222222222";
  await recordEnvironmentPin({ home, environmentId: ENV, accountUuid: ACCOUNT, organizationUuid });
  let called = false;
  await assert.rejects(runOnStanding({ home, environment: { id: ENV }, ccr: {}, brief: "read only",
    account: () => ({ accountUuid: ACCOUNT, organizationUuid: other }),
    remote: () => { called = true; throw new Error("provider must not be called"); } }),
    /CLOUD_ACCOUNT_PIN_MISMATCH.*organization/i);
  assert.equal(called, false);
  assert.equal(readLedger(home).environmentPin.organizationUuid, organizationUuid);
  const state = readLedger(home);
  writeFileSync(ledgerPath(home), JSON.stringify({ ...state, standing: { id: "original" } }));
  await recordEnvironmentPin({ home, environmentId: ENV, accountUuid: ACCOUNT, organizationUuid: other });
  assert.equal(readLedger(home).standing, null, "another organization cannot reuse the standing routine");
  await recordEnvironmentPin({ home, environmentId: ENV, accountUuid: ACCOUNT, organizationUuid });
  assert.equal(readLedger(home).standing.id, "original", "re-pinning restores only that organization's routine");
});

// ISS-15038: every launch on a machine runs its one standing routine, and a routine may start 30 runs an hour; past that
// the provider fails the run. The thirty-first launch waits for the window when it can, and otherwise says why.
test("ISS-15038 a routine that started 41 runs in the last hour still launches: the platform's own refusal is the only limit", async (t) => {
  const fixture = makeHome("vibe-routine-hourly-");
  t.after(fixture.cleanup);
  const { home } = fixture;
  await recordEnvironmentPin({ home, environmentId: ENV, accountUuid: ACCOUNT });
  const clock = Date.parse("2026-11-24T03:18:20Z");
  let runs = 0;
  const actions = [], slept = [];
  const remote = (action) => {
    actions.push(action);
    if (action === "create" || action === "update") return { trigger: { id: "standing", mcp_connections: [] } };
    if (action === "run") return { run_id: `run-${++runs}` };
    assert.fail("unexpected remote operation " + action);
  };
  const start = () => runOnStanding({ home, remote, account: () => ACCOUNT, environment: { id: ENV }, ccr: { environment_id: ENV },
    brief: "harmless fixture", waitMs: 60_000, now: () => clock, sleep: async (ms) => { slept.push(ms); } });
  await start();
  const ledger = readLedger(home);
  // A real ledger hour: 41 runs on one standing routine between 02:18 and 03:18Z on 2026-11-24, 37 of them completed.
  ledger.runs = Array.from({ length: 41 }, (_, index) => ({ ...ledger.runs[0], runId: `past-${index}`, sessionId: `past-${index}`,
    startedAt: new Date(clock - (41 - index) * 87_000).toISOString(), status: index < 37 ? "completed" : "started" }));
  writeAtomic(ledgerPath(home), ledger);
  actions.length = 0;
  const started = await start();
  assert.equal(started.runId, "run-2");
  assert.deepEqual(actions, ["update", "run"]);
  assert.deepEqual(slept, [], "no launch waits on a count of earlier runs");
});

test("ISS-15038 a run the platform refuses as rate-limited surfaces the documented hourly cap and when to retry", async (t) => {
  const fixture = makeHome("vibe-routine-rate-");
  t.after(fixture.cleanup);
  const { home } = fixture;
  await recordEnvironmentPin({ home, environmentId: ENV, accountUuid: ACCOUNT });
  const remote = (action) => {
    if (action === "create" || action === "update") return { trigger: { id: "standing", mcp_connections: [] } };
    if (action === "run") throw Object.assign(new Error("RemoteTrigger run failed: HTTP 429 Too Many Requests"), { httpStatus: 429 });
    assert.fail("unexpected remote operation " + action);
  };
  await assert.rejects(runOnStanding({ home, remote, account: () => ACCOUNT, environment: { id: ENV }, ccr: { environment_id: ENV },
    brief: "harmless fixture", waitMs: 60_000 }), (error) => error.code === "CLOUD_ROUTINE_HOURLY_LIMIT" && error.launchUncertain !== true
    && /^CLOUD_ROUTINE_HOURLY_LIMIT: Claude refused the run as rate-limited \(HTTP 429\)\. A routine may start 30 runs an hour \(https:\/\/code\.claude\.com\/docs\/en\/routines, "Usage and limits"\); no run started\. Retry the same request after the hour's oldest run ages out$/.test(error.message));
  assert.equal(readLedger(home).runs.length, 0, "a refused run is never recorded as started");
});
