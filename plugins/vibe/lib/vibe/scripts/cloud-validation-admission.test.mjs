import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { capturedJson } from "./captured-json.mjs";
import { setTimeout as sleep } from "node:timers/promises";
import { git, makeCheckout, makeHome } from "../../../../vibe/skills/vibe/scripts/test-fixtures.mjs";
import { readProcessIdentity } from "../../../shared/process-identity.mjs";
import { recoverValidationReservation, withCloudValidationAdmission } from "./cloud-validation-admission.mjs";
import { acquire, release as releaseLock } from "./e2e-lock.mjs";
import { ledgerPath, NO_EXECUTOR, readLedger, runOnStanding } from "./cloud-routines.mjs";
import {machineTestReport} from "./cloud-outcome-test-fixture.mjs";
import { BATCH_MARKER, BATCH_PATCH_MARKER, partitionPrePrPlan, prePrRequest } from "./cloud-pre-pr-batch.mjs";
import { abandonValidation, pollTask, remoteTrigger, retryValidationLaunch, sha256, validateCommit } from "./cloud-worker.mjs";
import { regularJson, writeAtomic } from "./owned-state.mjs";
import { markerlessProvider, queueFile, queueState, unreadableProvider } from "./cloud-validation-queue-test-fixture.mjs";
import "./test-slot-isolation.mjs";

function fixture(t) {
  const f = makeHome("vibe-cloud-validation-admission-");
  t.after(f.cleanup);
  const receipt = (key) => path.join(f.root, `${key}.json`);
  const execute = (key, action, options = {}) => withCloudValidationAdmission({
    home: f.home, key, receipt: receipt(key), timeoutMs: 3000, sleepMs: 5,
    identityOf: () => "mock-process-start", recover: () => "terminal", ...options,
  }, action);
  return { home: f.home, receipt, execute };
}

/** A validation request for a fresh fixture checkout, with the routine service the tests drive. */
function adoptionFixture(t, files = {}, repository = "closedloop-ai/claude-plugins") {
  const f = makeHome("vibe-cloud-validation-adopt-");
  t.after(f.cleanup);
  const worktree = path.join(f.root, "checkout");
  makeCheckout({ ...f, checkout: worktree, remoteUrl: `https://github.com/${repository}.git`, files });
  const commit = git(worktree, ["rev-parse", "HEAD"], f.home);
  const request = { commit, worktree, repository, provider: "claude", model: "claude-sonnet-5-5", branch: "proof",
    claudeEnvironment: "env_01QueueFixture", pollMs: 1000, lanes: [{ name: "unit-1", command: "node --test selected.test.mjs" }] };
  return { ...f, request };
}

function providerRunLimit(payload, message) {
  return remoteTrigger("run", payload, { run: () => ({
    status: 0, stderr: "", stdout: [
      { message: { content: [{ type: "tool_use", name: "RemoteTrigger", id: "one", input: { action: "run", ...payload } }] } },
      { message: { content: [{ type: "tool_result", tool_use_id: "one", content: "HTTP 503\n" + JSON.stringify({ error: { message } }) }] } },
    ].map((row) => JSON.stringify(row)).join("\n"),
  }) });
}

test("ten different validations reach an accepting launcher without waiting for another to finish", async (t) => {
  const f = fixture(t);
  const finished = Promise.withResolvers();
  const launched = [];
  const requests = Array.from({ length: 10 }, (_, index) => f.execute(String(index), async ({ launching }) => {
    await launching();
    launched.push(index);
    if (launched.length === 10) finished.resolve();
    await finished.promise;
  }, { wait: () => assert.fail("an independent request waited for admission") }));
  try {
    await Promise.all(requests);
    assert.equal(new Set(launched).size, 10);
  } finally {
    finished.resolve();
    await Promise.allSettled(requests);
  }
});

test("a provider launch limit is reported and only the refused request is retried", async (t) => {
  const f = adoptionFixture(t, { ".github/workflows/ci.yml":
    "on: push\njobs:\n  unit-1:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node --test ci.test.mjs\n" });
  const report = [];
  let attempted = 0;
  const refusal = "Server is temporarily limiting requests";
  const remote = (action, payload) => {
    if (["create", "update"].includes(action)) return { trigger: { id: "standing", mcp_connections: [] } };
    if (action === "run") {
      if (++attempted === 1) return providerRunLimit(payload, refusal);
      return { run_id: "run", session_id: "session" };
    }
    if (action === "list_runs") return { data: [{ id: "run", session_id: "session", status: "completed" }] };
    if (action === "get_run_log") return { log: machineTestReport(f.request, [0]) };
    assert.fail(action);
  };
  const clock = Date.parse("2026-12-03T12:00:00Z");
  const waits = [];
  const result = await validateCommit(f.request, { remote, home: f.home, executor: NO_EXECUTOR,
    now: () => clock, sleep: async (ms) => { waits.push(ms); }, stderr: (line) => report.push(line) });
  assert.equal(result.passed, true);
  assert.equal(attempted, 2);
  assert.equal(waits.length, 1);
  assert.ok(waits[0] > 0);
  assert.match(report.join("\n"), /2026-12-03T12:00:00.000Z.*Server is temporarily limiting requests/);
  const receipt = regularJson(result.receipt);
  assert.deepEqual(receipt.launchRefusals, [{ time: new Date(clock).toISOString(), message: refusal }]);
  assert.match(receipt.warnings[0], /unit-1.*ci\.yml.*recipe/);
  assert.match(report[0], /CLOUD_VALIDATION_WORKFLOW_MISMATCH/);
});

test("a proven limit releases its launch nonce, waits, and records the redacted retry", async (t) => {
  const f = makeHome("vibe-cloud-launch-limit-");
  t.after(f.cleanup);
  const events = [];
  let clock = 0;
  const report = [];
  const remote = (action, payload) => {
    if (["create", "update"].includes(action)) return { trigger: { id: "standing", mcp_connections: [] } };
    assert.equal(action, "run");
    events.push("start");
    if (clock === 0) return providerRunLimit(payload, "Server is temporarily limiting requests. API_TOKEN=private-fixture");
    return { run_id: "accepted", session_id: "cse_accepted" };
  };
  const result = await retryValidationLaunch(() => runOnStanding({
    home: f.home, remote, environment: { id: "env_fixture" }, ccr: {}, brief: "fixture", waitMs: 1000,
  }), { timeoutMs: 60_000, now: () => clock, report: (line) => report.push(line),
    launchRefused: () => events.push("release nonce"), sleep: async (ms) => { events.push("wait"); clock += ms; } });
  assert.deepEqual(events, ["start", "release nonce", "wait", "start"]);
  assert.equal(result.runId, "accepted");
  assert.deepEqual(readLedger(f.home).runs.map(({ runId }) => runId), ["accepted"]);
  assert.deepEqual(result.launchRefusals, [{ time: "1970-01-01T00:00:00.000Z",
    message: "Server is temporarily limiting requests. API_TOKEN=<redacted>" }]);
  assert.doesNotMatch(report[0], /private-fixture/);
});

test("the exact request can still recover its interrupted reservation from a previous release", async (t) => {
  const f = fixture(t);
  const key = "legacy";
  const receipt = f.receipt(key);
  const legacy = path.join(f.home, ".codex", "vibe", "cloud", "validation-queues", "legacy-account-slot", "queue.json");
  mkdirSync(path.dirname(legacy), { recursive: true });
  writeAtomic(receipt, { status: "running", runId: "existing" });
  writeAtomic(legacy, { version: 1, active: { key, receipt, token: "old-owner", phase: "launching", pid: null },
    queued: [], abandoned: [] });
  const result = await f.execute(key, () => {
    assert.notEqual(regularJson(legacy).active.token, "old-owner");
    return regularJson(receipt);
  }, { recover: () => "active" });
  assert.equal(result.runId, "existing");
  assert.equal(queueFile(f.home), legacy);
});

test("ISS-14476 cancellation and timeout do not overtake a live reservation for the same request", async (t) => {
  const f = fixture(t);
  let begin;
  let finish;
  const entered = new Promise((resolve) => { begin = resolve; });
  const hold = new Promise((resolve) => { finish = resolve; });
  const active = f.execute("first", async () => { begin(); await hold; });
  await entered;
  const abort = new AbortController();
  const second = f.execute("first", () => assert.fail("cancelled request launched"), { signal: abort.signal });
  abort.abort();
  await assert.rejects(second, /aborted/i);
  await assert.rejects(f.execute("first", () => assert.fail("timed-out request launched"), { timeoutMs: 25 }), /did not launch/);
  finish();
  await active;
  assert.equal(await f.execute("next", () => "running"), "running");
});

test("ISS-14476 a durable exact run can restore its receipt after host loss without a second launch", (t) => {
  const f = fixture(t);
  const entry = { key: "request-exact", receipt: f.receipt("restore"), metadata: { commit: "a".repeat(40), laneKeys: ["one"] } };
  const run = { requestKey: entry.key, routineId: "routine", runId: "existing", sessionId: "session" };
  const ledger = { runs: [{ ...run, requestKey: "different" }, run] };
  const seen = [];
  const remote = (action, input) => {
    seen.push([action, input]);
    return input.cursor === "page-two" ? { data: [{ id: "existing", status: "running" }] } : { data: [], next_cursor: "page-two" };
  };
  assert.equal(recoverValidationReservation(entry, { ledger, remote }), "active");
  assert.equal(regularJson(entry.receipt).requestDigest, entry.key);
  assert.deepEqual(regularJson(entry.receipt).laneKeys, ["one"]);
  assert.deepEqual(seen, [["list_runs", { trigger_id: "routine" }], ["list_runs", { trigger_id: "routine", cursor: "page-two" }]]);
  writeAtomic(entry.receipt, { ...regularJson(entry.receipt), status: "completed" });
  assert.equal(recoverValidationReservation(entry, { ledger, remote: () => assert.fail("completed requests never probe again") }), "terminal");
  assert.equal(recoverValidationReservation({ ...entry, receipt: f.receipt("unknown"), key: "not-seen" }, { ledger, remote }), "unknown");
});


test("ISS-14476 ten validate calls wait for routine visibility and start exactly once at the provider boundary", async (t) => {
  const f = makeHome("vibe-cloud-validation-fifo-");
  t.after(f.cleanup);
  const repository = "closedloop-ai/claude-plugins";
  const worktree = path.join(f.root, "checkout");
  makeCheckout({ ...f, checkout: worktree, remoteUrl: `https://github.com/${repository}.git` });
  const commit = git(worktree, ["rev-parse", "HEAD"], f.home);
  const request = { commit, worktree, repository, provider: "claude", model: "claude-sonnet-5-5", branch: "proof",
    claudeEnvironment: "env_01QueueFixture", pollMs: 1000 };
  let currentLane;
  let creations = 0;
  const launched = [];
  const runs = new Map();
  const remote = (action, payload) => {
    if (action === "create") { creations++; return { trigger: { id: "standing", mcp_connections: [] } }; }
    if (action === "update") {
      currentLane = /- (unit-[0-9]+):/.exec(payload.body.job_config.ccr.events[0].data.message.content)[1];
      return { trigger: { id: "standing", mcp_connections: [] } };
    }
    if (action === "run") {
      assert.ok(!runs.has(currentLane), "never dispatch the same request twice");
      const id = `run-${currentLane}`;
      runs.set(currentLane, { id, reads: 0 });
      launched.push(currentLane);
      return { run_id: id, session_id: currentLane };
    }
    if (action === "list_runs") {
      const data = [];
      for (const [name, run] of runs) {
        if (run.reads < 2) run.reads++;
        if (run.reads === 2) data.push({ id: run.id, status: "active", worker_status: "idle", session_id: name });
      }
      return { data };
    }
    if (action === "get_run_log") return {log:machineTestReport({...request,lanes:[{name:payload.session_id,command:"node --test selected.test.mjs"}]},[0])};
    assert.fail(action);
  };
  const first = {...request, lanes:[{name:"unit-100", command:"node --test selected.test.mjs"}]};
  const prelaunch = (action, payload) => {
    if (action === "update") throw Object.assign(new Error("update timed out"), {code:"CLOUD_CALL_TIMEOUT"});
    return remote(action, payload);
  };
  await assert.rejects(validateCommit(first, {remote:prelaunch, home:f.home, executor:NO_EXECUTOR}), /update timed out/);
  const queues = path.join(f.home, ".codex", "vibe", "cloud", "validation-queues");
  const {readdirSync} = await import("node:fs");
  assert.equal(regularJson(path.join(queues, readdirSync(queues)[0], "queue.json")).active, null);
  const results = await Promise.all(Array.from({ length: 10 }, (_, index) => {
    const lane = { name: `unit-${index}`, command: "node --test selected.test.mjs" };
    return validateCommit({ ...request, lanes: [lane] }, { remote, home: f.home, executor: NO_EXECUTOR, sleep: async () => {} });
  }));
  assert.equal(launched.length, 10);
  assert.equal(creations, 1);
  assert.ok(results.every(({ passed }) => passed));
  assert.ok([...runs.values()].every(({ reads }) => reads === 2));
});

test("a truncated polling response retries transport timeouts", () => {
  let attempts = 0;
  assert.throws(() => remoteTrigger("list_runs", {}, {pause: () => {}, run: () => {
    attempts++;
    return {stdout:"{", status:null, error:{code:"ETIMEDOUT"}};
  }}), {code:"CLOUD_CALL_TIMEOUT"});
  assert.equal(attempts, 3);
});

test("ordinary captured JSON documents reject trailing input",()=>{
  for(const suffix of ["\n{}","\n{","\ntrailing text"]) assert.throws(()=>capturedJson('{"data":[]}'+suffix));
  assert.deepEqual(capturedJson('{\n"data":[]\n}'),{data:[]});
});

test("a lost provider acknowledgement is found by retrying the exact request with its launch marker", async t => {
  const f = fixture(t);
  let clock = Date.now();
  const timed = { now: () => clock, wait: async (ms) => { clock += ms; } };
  const identity = { routineId: "standing", launchToken: "123e4567-e89b-42d3-a456-426614174000", startedAt: new Date(clock).toISOString() };
  await assert.rejects(f.execute("lost",async ({launching})=>{
    await launching(identity);
    throw Object.assign(new Error("acknowledgement lost"),{code:"CLOUD_CALL_TIMEOUT"});
  }, timed),/acknowledgement lost/);
  const remote=(action,input)=>{
    if(action==="list_runs") return {data:[
      {id:"sibling",session_id:"other",status:"completed"},
      {id:"launched",session_id:"owned",status:"completed"},
    ]};
    if(action==="get_run_log") return {log:input.session_id==="owned" ? "[2026-11-23T12:00:00Z] assistant: VIBE_VALIDATION_LAUNCH "+identity.launchToken : "VIBE_VALIDATION_LAUNCH another"};
    assert.fail(action);
  };
  assert.equal(await f.execute("lost", () => "admitted", {
    ...timed, timeoutMs: 80,
    recover: entry => recoverValidationReservation(entry, { ledger: { runs: [] }, remote }),
  }), "admitted");
  assert.equal(regularJson(f.receipt("lost")).runId,"launched");
});

// A reservation that abandon released is gone; one it kept for a live launcher whose launcher then exited is read as below.
test("ISS-14476 DT-162R recovery of a locally abandoned receipt whose reservation still holds answers from the exact provider run", t=>{
  const f=fixture(t), entry={key:"one",receipt:f.receipt("one")};
  writeAtomic(entry.receipt,{status:"abandoned",runId:"first",routineId:"standing"});
  for(const [status,want] of [["running","active"],["completed","terminal"],["cancelled","terminal"]]){
    const remote=()=>({data:[{id:"other",status:"completed"},{id:"first",status}]});
    assert.equal(recoverValidationReservation(entry,{ledger:{runs:[]},remote}),want);
  }
});

test("ISS-14476 DT-162R the same request waits for a locally abandoned run until the provider confirms termination",async t=>{
  const f=fixture(t);
  await f.execute("active",async ({launching})=>{
    await launching();
    writeAtomic(f.receipt("active"),{status:"abandoned",routineId:"standing",runId:"owned"});
  });
  let status="running", clock=0;
  const observed={
    now:()=>clock,wait:async delay=>{clock+=delay;}, timeoutMs:20,
    recover:entry=>recoverValidationReservation(entry,{ledger:{runs:[]},remote:()=>({data:[{id:"owned",status}]})}),
  };
  await assert.rejects(f.execute("active",()=>assert.fail("released before provider termination"),observed),/did not launch/);
  status="completed";
  assert.equal(await f.execute("active",()=>"admitted",observed),"admitted");
  assert.equal(regularJson(f.receipt("active")).status,"abandoned");
});

test("a verified update consumes its response header before opaque transport material",()=>{
  const invoke=body=>remoteTrigger("update",{trigger_id:"fixture"},{run:()=>({status:0,stderr:"",stdout:[
    {message:{content:[{type:"tool_use",name:"RemoteTrigger",id:"one",input:{action:"update",trigger_id:"fixture"}}]}},
    {message:{content:[{type:"tool_result",tool_use_id:"one",content:"HTTP 200\n"+body}]}},
  ].map(event=>JSON.stringify(event)).join("\n")})});
  assert.deepEqual(invoke('{"trigger":{"id":"fixture"}}\nopaque transport footer'),{trigger:{id:"fixture"}});
  assert.throws(()=>invoke('{"trigger":{}} {}\nopaque transport footer'),/did not return JSON/);
});

test("routine polling consumes the authenticated provider response header",()=>{
  const result=remoteTrigger("list_runs",{trigger_id:"fixture"},{run:()=>({status:0,stderr:"",stdout:[
    {message:{content:[{type:"tool_use",name:"RemoteTrigger",id:"one",input:{action:"list_runs",trigger_id:"fixture"}}]}},
    {message:{content:[{type:"tool_result",tool_use_id:"one",content:'HTTP 200\n{"data":[]}\nprivate transport material'}]}},
  ].map(event=>JSON.stringify(event)).join("\n")})});
  assert.deepEqual(result,{data:[]});
});

test("a bounded visibility miss retries the exact run and preserves unknown status at deadline", async () => {
  const {pollTask} = await import("./cloud-worker.mjs");
  const receipt = {provider:"claude",routineId:"standing",runId:"owned",sessionId:"session",startedAt:new Date(0).toISOString()};
  for (const reappears of [true,false]) {
    let clock=0, pages=0, logs=0;
    const remote=(action, input)=>{
      if (action==="get_run_log") { logs++; assert.equal(input.session_id,"session"); return {}; }
      assert.equal(action,"list_runs");
      assert.equal(input.trigger_id,"standing");
      pages++;
      if (reappears && pages===11) return {data:[{id:"owned",status:"completed",session_id:"session"}]};
      return {data:[{id:"sibling",status:"completed"}],next_cursor:"page-"+pages};
    };
    const result=await pollTask(receipt,{maxWallMs:5,pollMs:5},{remote,waitForVisibility:true,
      now:()=>clock,sleep:async ms=>{clock+=ms;}});
    assert.equal(result.runId,"owned");
    assert.equal(result.status,reappears?"completed":"overdue");
    assert.equal(pages,reappears?11:20);
    assert.equal(logs,reappears?1:0);
    if (!reappears) assert.equal(result.remoteStatus,"unknown");
  }
});

test("an unknown inventory at the deadline cannot become a missing run",async()=>{
  const {pollTask}=await import("./cloud-worker.mjs");
  const receipt={provider:"claude",routineId:"routine",runId:"owned",sessionId:"session",startedAt:new Date(0).toISOString()};
  let reads=0;
  const result=await pollTask(receipt,{repository:"example/widgets",maxWallMs:5,pollMs:5},{waitForVisibility:true,
    now:()=>reads++===0?4:5,sleep:async()=>{},remote:action=>{
      assert.equal(action,"list_runs");
      return {data:[{id:"sibling",status:"completed"}],next_cursor:"next"};
    }});
  assert.equal(result.status,"overdue");assert.equal(result.remoteStatus,"unknown");assert.equal(result.runId,"owned");
});

test("ISS-15038 a queued request checks launcher liveness outside the queue lock", async (t) => {
  const f = fixture(t);
  const lock = () => path.join(path.dirname(queueFile(f.home)), "queue.lock");
  // Each liveness check runs ps in production; under the lock it serialized every waiter's poll behind them. Only the
  // one waiting request polls while counting, so a lock present during a check is that request's own.
  let counting = false;
  let checks = 0;
  let underLock = 0;
  const identityOf = () => {
    if (counting) { checks++; if (existsSync(lock())) underLock++; }
    return "mock-process-start";
  };
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let running = false;
  const first = f.execute("first", async () => { running = true; await held; }, { identityOf });
  while (!running) await sleep(5);
  const waiter = f.execute("first", () => "launched", { identityOf });
  while (queueState(f.home).queued.length < 1) await sleep(5);
  // A second live queued launcher behind the waiter, so every poll checks one entry besides its own.
  const peer = { pid: process.pid, token: "test-seeding-the-queue", purpose: "cloud-validation-queue" };
  assert.equal((await acquire(lock(), peer, { waitSeconds: 5, pollMs: 1 })).acquired, true);
  writeAtomic(queueFile(f.home), { ...queueState(f.home), queued: [...queueState(f.home).queued,
    { token: "live-peer", pid: process.pid, identity: "mock-process-start", key: "live-peer", receipt: f.receipt("live-peer") }] });
  releaseLock(lock(), peer);
  counting = true;
  await sleep(100);
  counting = false;
  release();
  assert.deepEqual(await Promise.all([first, waiter]), [undefined, "launched"]);
  assert.ok(checks > 0);
  assert.equal(underLock, 0);
});

test("ISS-15038 a launched request past its queue deadline still releases its reservation through queue-lock contention", async (t) => {
  const f = fixture(t);
  const lock = () => path.join(path.dirname(queueFile(f.home)), "queue.lock");
  const peer = { pid: process.pid, token: "peer-holding-the-queue-lock", purpose: "cloud-validation-queue" };
  // The run outlasts its 8 s queue budget, then a peer holds the lock longer than the 5 s floor.
  const run = f.execute("long-run", async ({ launching }) => {
    await launching();
    await sleep(9_000);
    assert.equal((await acquire(lock(), peer, { waitSeconds: 5, pollMs: 1 })).acquired, true);
    setTimeout(() => releaseLock(lock(), peer), 6_000);
    return "finished";
  }, { timeoutMs: 8_000 });
  assert.equal(await run, "finished");
  assert.equal(queueState(f.home).active, null);
});

const LAUNCH = { routineId: "standing", launchToken: "93383742-95da-42d3-9ace-2d1fcf6dbf8e" };
const lostLaunch = (message) => Object.assign(new Error(message), { code: "CLOUD_CALL_TIMEOUT" });

test("ISS-14476 DT-149R a launching reservation whose launcher is gone is reclaimed after the launch window, never inside it", async (t) => {
  const f = fixture(t);
  let clock = Date.parse("2026-11-24T23:15:35.893Z");
  const timed = { now: () => clock, wait: async (ms) => { clock += ms; }, launchWindowMs: 60_000, sleepMs: 10_000 };
  await assert.rejects(f.execute("lost", async ({ launching }) => {
    await launching({ ...LAUNCH, startedAt: new Date(clock).toISOString() });
    throw lostLaunch("Claude RemoteTrigger run timed out on this machine after 90 s");
  }, timed), /timed out/);
  const stuck = queueState(f.home).active;
  assert.deepEqual([stuck.key, stuck.phase, stuck.pid, stuck.identity], ["lost", "launching", null, null]);
  const waiting = { ...timed, timeoutMs: 30_000, recover: () => "unknown" };
  await assert.rejects(f.execute("lost", () => assert.fail("admitted inside the launch window"), waiting), { code: "CLOUD_VALIDATION_QUEUE_TIMEOUT" });
  assert.equal(queueState(f.home).active.token, stuck.token, "inside the window the gone launcher's reservation still holds the request");
  clock += 60_000;
  assert.equal(await f.execute("lost", () => "admitted", waiting), "admitted");
  assert.deepEqual(queueState(f.home).abandoned.at(-1), { key: "lost", reason: "launcher exited during launch; no provider run was proven" });
  // A recorded launcher pid whose start time no longer matches is gone the same way.
  writeAtomic(queueFile(f.home), { ...queueState(f.home), active: { ...stuck, token: "crashed", pid: process.pid, identity: "an earlier process start" } });
  assert.equal(await f.execute("lost", () => "admitted", waiting), "admitted");
  assert.equal(queueState(f.home).abandoned.length, 2);
  assert.equal(queueState(f.home).active, null);
});

test("ISS-14476 DT-153R a launching reservation whose launcher is alive is waited on however old its launch is", async (t) => {
  const f = fixture(t);
  let clock = 0;
  const timed = { now: () => clock, wait: async (ms) => { clock += ms; }, launchWindowMs: 60_000, sleepMs: 10_000 };
  let entered;
  let finish;
  const begun = new Promise((resolve) => { entered = resolve; });
  const hold = new Promise((resolve) => { finish = resolve; });
  const live = f.execute("live", async ({ launching }) => {
    await launching({ ...LAUNCH, startedAt: new Date(clock).toISOString() });
    entered();
    await hold;
    return "live launcher finished";
  }, timed);
  await begun;
  clock += 10 * 60_000;
  let recovered = 0;
  const waiting = { ...timed, timeoutMs: 30_000, recover: () => { recovered++; return "unknown"; } };
  await assert.rejects(f.execute("live", () => assert.fail("a live launcher's reservation was reclaimed"), waiting), { code: "CLOUD_VALIDATION_QUEUE_TIMEOUT" });
  assert.equal(recovered, 0, "a live launcher is never reconciled");
  assert.equal(queueState(f.home).active.key, "live");
  finish();
  assert.equal(await live, "live launcher finished");
});

test("ISS-14476 DT-157R the same request adopts an acknowledged run at any age without marking it abandoned", async (t) => {
  const f = fixture(t);
  let clock = 0;
  const timed = { now: () => clock, wait: async (ms) => { clock += ms; }, launchWindowMs: 60_000, sleepMs: 10_000, timeoutMs: 20_000 };
  const launch = { ...LAUNCH, startedAt: new Date(0).toISOString() };
  await assert.rejects(f.execute("lost", async ({ launching }) => {
    await launching(launch);
    await launching({ ...launch, runId: "run-lost", sessionId: "cse_lost" });
    throw Object.assign(new Error("routine ledger write failed"), { launchUncertain: true });
  }, timed), /ledger write failed/);
  const stuck = queueState(f.home).active;
  assert.deepEqual([stuck.launch.runId, stuck.launch.sessionId, stuck.pid], ["run-lost", "cse_lost", null]);
  clock += 60 * 60_000;
  let provider;
  const recover = (entry) => recoverValidationReservation(entry, { ledger: { runs: [] }, remote: () => provider() });
  for (const [name, answer] of [["reports it running", () => ({ data: [{ id: "run-lost", session_id: "cse_lost", status: "running" }] })],
    ["does not list it", () => ({ data: [] })], ["cannot be read", () => unreadableProvider("list_runs")]]) {
    provider = answer;
    writeAtomic(queueFile(f.home), { ...queueState(f.home), active: stuck });
    const receipt = await f.execute("lost", () => regularJson(f.receipt("lost")), { ...timed, recover });
    assert.equal(queueState(f.home).active.key, stuck.key, `the same request holds its reservation while the provider ${name}`);
    assert.deepEqual([receipt.status, receipt.runId, receipt.sessionId, receipt.requestDigest], ["running", "run-lost", "cse_lost", "lost"], `its receipt stays running while the provider ${name}`);
  }
  assert.deepEqual(queueState(f.home).abandoned, [], "an acknowledged run is never reclaimed");
  provider = () => ({ data: [{ id: "run-lost", session_id: "cse_lost", status: "completed" }] });
  assert.equal(await f.execute("lost", () => "admitted", { ...timed, recover }), "admitted");
});

test("ISS-14476 DT-156R GR6-2 a launch whose reservation recorded a run id is never reclaimed as unproven, even when recovery writes no receipt", async (t) => {
  const f = fixture(t);
  let clock = 0;
  const timed = { now: () => clock, wait: async (ms) => { clock += ms; }, launchWindowMs: 60_000, sleepMs: 10_000, timeoutMs: 20_000 };
  const launch = { ...LAUNCH, startedAt: new Date(0).toISOString() };
  await assert.rejects(f.execute("lost", async ({ launching }) => {
    await launching(launch);
    await launching({ ...launch, runId: "run-lost", sessionId: "cse_lost" });
    throw Object.assign(new Error("routine ledger write failed"), { launchUncertain: true });
  }, timed), /ledger write failed/);
  clock += 60 * 60_000;
  await assert.rejects(f.execute("lost", () => assert.fail("a recorded run id was reclaimed"), { ...timed, recover: () => "unknown" }), { code: "CLOUD_VALIDATION_QUEUE_TIMEOUT" });
  assert.deepEqual([queueState(f.home).active.launch.runId, existsSync(f.receipt("lost")), queueState(f.home).abandoned], ["run-lost", false, []],
    "no abandoned record says no provider run was proven for a reservation that recorded one");
});

test("ISS-14476 DT-156R a gone launcher's unacknowledged launch holds at any age while the provider cannot be read, and is reclaimed past its window once every read proves nothing", async (t) => {
  const f = fixture(t);
  let clock = 0;
  const timed = { now: () => clock, wait: async (ms) => { clock += ms; }, launchWindowMs: 60_000, sleepMs: 10_000, timeoutMs: 20_000 };
  await assert.rejects(f.execute("lost", async ({ launching }) => {
    await launching({ ...LAUNCH, startedAt: new Date(0).toISOString() });
    throw lostLaunch("Claude RemoteTrigger run timed out on this machine after 90 s");
  }, timed), /timed out/);
  clock += 60 * 60_000;
  let readable = false;
  const recover = (entry) => recoverValidationReservation(entry, { ledger: { runs: [] }, remote: (action) => (readable ? markerlessProvider : unreadableProvider)(action) });
  await assert.rejects(f.execute("lost", () => assert.fail("the identical request launched again while the provider could not be read"), { ...timed, recover }), { code: "CLOUD_VALIDATION_QUEUE_TIMEOUT" });
  assert.deepEqual([queueState(f.home).active.key, queueState(f.home).abandoned], ["lost", []]);
  readable = true;
  assert.equal(await f.execute("lost", () => "admitted", { ...timed, recover }), "admitted");
  assert.deepEqual(queueState(f.home).abandoned, [{ key: "lost", reason: "launcher exited during launch; no provider run was proven" }], "a reclaimed launch carries no run or session id");
  assert.equal(existsSync(f.receipt("lost")), false);
});

test("ISS-14476 DT-160R a gone launcher's unacknowledged launch is reclaimed past its window when the routine's run inventory reaches its page limit without the launch marker", async (t) => {
  const f = fixture(t);
  let clock = 0;
  const timed = { now: () => clock, wait: async (ms) => { clock += ms; }, launchWindowMs: 60_000, sleepMs: 10_000, timeoutMs: 20_000 };
  await assert.rejects(f.execute("lost", async ({ launching }) => {
    await launching({ ...LAUNCH, startedAt: new Date(0).toISOString() });
    throw lostLaunch("Claude RemoteTrigger run timed out on this machine after 90 s");
  }, timed), /timed out/);
  clock += 60 * 60_000;
  let pages = 0;
  const remote = (action) => {
    if (action !== "list_runs") return markerlessProvider(action);
    pages++;
    return { data: [{ id: `run-${pages}`, session_id: `cse_${pages}`, status: "completed" }], next_cursor: `page-${pages + 1}` };
  };
  assert.equal(await f.execute("lost", () => "admitted", { ...timed, recover: (entry) => recoverValidationReservation(entry, { ledger: { runs: [] }, remote }) }), "admitted");
  assert.equal(pages, 10, "the inventory was read to its page limit");
  assert.deepEqual(queueState(f.home).abandoned, [{ key: "lost", reason: "launcher exited during launch; no provider run was proven" }]);
});

test("ISS-14476 DT-150R DT-151R the identical request adopts the run its gone launcher's reservation recorded, so the provider runs it once", async (t) => {
  for (const listedAtRecovery of [true, false]) {
    const f = adoptionFixture(t);
    let runs = 0;
    let lists = 0;
    let saved;
    const remote = (action) => {
      if (action === "create" || action === "update") return { trigger: { id: "standing", mcp_connections: [] } };
      if (action === "run") {
        runs++;
        // The provider accepted the run, then this launcher is lost: its routine ledger can no longer be written.
        saved = readFileSync(ledgerPath(f.home), "utf8");
        rmSync(ledgerPath(f.home));
        mkdirSync(path.join(ledgerPath(f.home), "blocked"), { recursive: true });
        return { run_id: "run-adopted", session_id: "cse_adopted" };
      }
      if (action === "list_runs") {
        lists++;
        if (lists === 1 && !listedAtRecovery) return { data: [] };
        return { data: [{ id: "run-adopted", session_id: "cse_adopted", ...(lists === 1 ? { status: "running" } : { status: "active", worker_status: "idle" }) }] };
      }
      if (action === "get_run_log") return { log: machineTestReport(f.request, [0]) };
      assert.fail(action);
    };
    await assert.rejects(validateCommit(f.request, { remote, home: f.home, executor: NO_EXECUTOR }), (error) => error.launchUncertain === true);
    const stuck = queueState(f.home).active;
    assert.deepEqual([stuck.phase, stuck.pid, stuck.launch.runId, stuck.launch.sessionId], ["launching", null, "run-adopted", "cse_adopted"],
      "the reservation holds the acknowledged run although the ledger write failed");
    rmSync(ledgerPath(f.home), { recursive: true });
    writeFileSync(ledgerPath(f.home), saved);
    // Without adoption this request would wait in the queue; the signal ends that wait as a failure.
    const result = await validateCommit(f.request, { remote, home: f.home, executor: NO_EXECUTOR, sleep: async () => {}, signal: AbortSignal.timeout(15_000) });
    assert.equal(result.passed, true);
    assert.equal(result.sessionId, "cse_adopted");
    assert.equal(runs, 1, "the provider ran the request once across both attempts");
    assert.ok(readLedger(f.home).runs.some((row) => row.runId === "run-adopted" && row.sessionId === "cse_adopted"), "adoption restores the ledger row");
    assert.equal(queueState(f.home).active, null);
  }
});

test("ISS-14476 DT-150R the identical request adopts an acknowledged run the provider does not list yet, inside the launch window", async (t) => {
  const f = fixture(t);
  let clock = 0;
  const timed = { now: () => clock, wait: async (ms) => { clock += ms; }, launchWindowMs: 60_000, sleepMs: 10_000, timeoutMs: 20_000 };
  const launch = { ...LAUNCH, startedAt: new Date(0).toISOString() };
  await assert.rejects(f.execute("same", async ({ launching }) => {
    await launching(launch);
    await launching({ ...launch, runId: "run-same", sessionId: "cse_same" });
    throw Object.assign(new Error("routine ledger write failed"), { launchUncertain: true });
  }, timed), /ledger write failed/);
  const recover = (entry) => recoverValidationReservation(entry, { ledger: { runs: [] }, remote: () => ({ data: [] }) });
  let launched = 0;
  const resumed = await f.execute("same", async ({ launching }) => {
    if (!existsSync(f.receipt("same"))) { launched++; await launching(launch); }
    return regularJson(f.receipt("same"));
  }, { ...timed, recover });
  assert.equal(launched, 0, "the adopted run is never launched again");
  assert.deepEqual([resumed.runId, resumed.sessionId, resumed.status, resumed.requestDigest], ["run-same", "cse_same", "running", "same"]);
  assert.equal(clock, 0, "adoption does not wait for the provider to list the run");
});

test("ISS-14476 DT-151R a RemoteTrigger run whose local claude times out after the provider's one HTTP 200 result returns that run", () => {
  const sent = { action: "run", trigger_id: "trig_018sJF4fkuDrC9wNx6jRP5fQ" };
  const json = JSON.stringify({ conversation_id: "", session_id: "cse_01H58iaevxqUroz3b7Nsha9m" });
  const use = { type: "assistant", message: { content: [{ type: "tool_use", name: "RemoteTrigger", id: "one", input: sent }] } };
  const answered = (content, extra = {}) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "one", content }] }, ...extra });
  const timedOut = (events) => () => ({ status: null, signal: "SIGTERM", stderr: "", stdout: events.map((event) => JSON.stringify(event)).join("\n"),
    error: Object.assign(new Error("spawnSync claude ETIMEDOUT"), { code: "ETIMEDOUT" }) });
  const run = (events) => remoteTrigger("run", { trigger_id: sent.trigger_id }, { run: timedOut(events) });
  assert.equal(run([use, answered(`HTTP 200\n${json}`)]).session_id, "cse_01H58iaevxqUroz3b7Nsha9m");
  const placeholder = "<persisted-output>\nOutput too large (57.5KB). Full output saved to: /nonexistent/toolu_one.txt\n\nPreview (first 2KB):\nHTTP 200\n" + json.slice(0, 40) + "\n</persisted-output>";
  assert.equal(run([use, answered(placeholder, { tool_use_result: { status: 200, json } })]).session_id, "cse_01H58iaevxqUroz3b7Nsha9m");
  assert.throws(() => run([use, answered(placeholder)]), { code: "CLOUD_RESULT_TOO_LARGE" }, "a preview alone is never read as the run");
  assert.throws(() => run([use]), { code: "CLOUD_CALL_TIMEOUT" }, "no tool result yet is still a timeout");
  assert.throws(() => run([]), { code: "CLOUD_CALL_TIMEOUT" });
  assert.throws(() => run([use, answered(`HTTP 200\n${json}`), answered(`HTTP 200\n${json}`)]), { code: "CLOUD_CALL_TIMEOUT" }, "two results are never one acknowledgement");
  assert.throws(() => run([use, answered('HTTP 500\n{"error":"overloaded"}')]), (error) => error.code !== "CLOUD_CALL_TIMEOUT" && /500|overloaded/.test(error.message));
  const echo = { ...use, message: { content: [{ ...use.message.content[0], input: { ...sent, trigger_id: "trig_other" } }] } };
  assert.throws(() => run([echo, answered(`HTTP 200\n${json}`)]), /unexpected action/);
  const again = { type: "assistant", message: { content: [{ type: "tool_use", name: "RemoteTrigger", id: "two", input: sent }] } };
  assert.equal(run([use, answered(`HTTP 200\n${json}`), again]).session_id, "cse_01H58iaevxqUroz3b7Nsha9m",
    "a second call still unanswered at the timeout is not an execution, as in an untimed call");
});

test("ISS-14476 DT-155R a timeout after one tool result stays CLOUD_CALL_TIMEOUT for every action but run, with its retries and the poll's resume hint", async (t) => {
  const f = makeHome("vibe-cloud-call-timeout-");
  t.after(f.cleanup);
  // A create is sent only with its intent on record in the routine ledger.
  writeAtomic(ledgerPath(f.home), { ...readLedger(f.home), intents: [{ token: "intent-x" }] });
  const oneResult = (input) => [
    { type: "assistant", message: { content: [{ type: "tool_use", name: "RemoteTrigger", id: "one", input }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "one", content: 'HTTP 200\n{"data":[{"id":"run-x","status":"running"}]}' }] } },
  ].map((event) => JSON.stringify(event)).join("\n");
  const timedOut = (input, counted) => () => { counted.calls++; return { status: null, signal: "SIGTERM", stderr: "", stdout: oneResult(input),
    error: Object.assign(new Error("spawnSync claude ETIMEDOUT"), { code: "ETIMEDOUT" }) }; };
  const payloads = [["list_runs", { trigger_id: "trig_x" }, 3], ["get_run_log", { session_id: "cse_x" }, 3], ["update", { trigger_id: "trig_x", body: {} }, 3],
    ["get", { trigger_id: "trig_x" }, 1], ["list", {}, 1], ["create", { body: {} }, 1]];
  for (const [action, payload, calls] of payloads) {
    const counted = { calls: 0 };
    assert.throws(() => remoteTrigger(action, payload, { run: timedOut({ action, ...payload }, counted), pause: () => {}, home: f.home, intent: "intent-x" }),
      { code: "CLOUD_CALL_TIMEOUT" }, action);
    assert.equal(counted.calls, calls, `${action} is called ${calls} time(s)`);
  }
  const counted = { calls: 0 };
  const remote = (action, payload) => remoteTrigger(action, payload, { run: timedOut({ action, ...payload }, counted), pause: () => {} });
  await assert.rejects(pollTask({ provider: "claude", routineId: "trig_x", runId: "run-x", startedAt: new Date().toISOString() }, { repository: "closedloop-ai/claude-plugins" },
    { remote, sleep: async () => {} }), { code: "CLOUD_POLL_TIMEOUT", message: /run run-x may still be running in the cloud\. To resume, run the same cloud-worker\.mjs command/ });
  assert.equal(counted.calls, 3);
});

/** The validation receipt `validate` and `abandon` read for this request: in the checkout's Git directory, named by commit and request key. */
const gitDirReceipt = (request, key) => path.join(request.worktree, ".git", `cloud-validate-${request.commit.slice(0, 12)}-${key.slice(0, 12)}.json`);
/** A file path with its directory resolved, so a temporary directory's symlinked and real forms compare equal. */
const resolved = (file) => path.join(realpathSync(path.dirname(file)), path.basename(file));

test("collection reads an acknowledged shard with or without its saved receipt and never dispatches", async (t) => {
  for (const condition of ["no launch", "lost receipt", "saved receipt"]) {
    const f = adoptionFixture(t, {}, "sample/collection-kit");
    const { request } = f;
    const key = sha256(JSON.stringify(request));
    const receipt = resolved(gitDirReceipt(request, key));
    const environment = { id: request.claudeEnvironment };
    const launch = { routineId: "standing", runId: "observed-run", sessionId: "observed-session",
      environmentId: environment.id, startedAt: new Date().toISOString() };
    const metadata = { commit: request.commit, environment, laneKeys: [sha256(request.lanes[0].command)] };
    if (condition === "lost receipt") await assert.rejects(withCloudValidationAdmission({
      home: f.home, key, receipt, metadata, timeoutMs: 3000, recover: () => "unknown",
    }, async ({ launching }) => {
      await launching(launch);
      throw Object.assign(new Error("the receipt could not be written"), { launchUncertain: true });
    }), /receipt could not be written/);
    if (condition === "saved receipt") writeAtomic(receipt, {
      ...metadata, ...launch, taskId: launch.runId, requestDigest: key, status: "running",
    });
    const calls = [];
    const remote = (action) => {
      calls.push(action);
      if (action === "list_runs") return { data: [{ id: launch.runId, session_id: launch.sessionId, status: "completed" }] };
      if (action === "get_run_log") return { log: machineTestReport(request, [0]) };
      assert.fail(`unexpected provider action ${action}`);
    };
    const result = await validateCommit(request, { collect: true, remote, home: f.home, executor: NO_EXECUTOR, stderr: () => {} });
    if (condition === "no launch") {
      assert.match(result.firstError, /no saved dispatch receipt/);
      assert.deepEqual(calls, []);
      assert.ok(!existsSync(receipt));
    } else {
      assert.equal(result.passed, true, condition);
      assert.equal(result.sessionId, launch.sessionId);
      assert.ok(calls.includes("get_run_log"));
      assert.equal(regularJson(receipt).runId, launch.runId);
    }
  }
});

test("ISS-14476 DT-152R DT-159R abandon releases the queue reservation of a request whose launch wrote no receipt, by its request key, and writes no receipt", async (t) => {
  const f = adoptionFixture(t);
  const key = sha256(JSON.stringify(f.request));
  const receipt = gitDirReceipt(f.request, key);
  const admit = (action) => withCloudValidationAdmission({ home: f.home, key, receipt,
    timeoutMs: 3000, sleepMs: 5, recover: () => "unknown" }, action);
  await assert.rejects(admit(async ({ launching }) => {
    await launching({ ...LAUNCH, startedAt: new Date().toISOString() });
    throw lostLaunch("Claude RemoteTrigger run timed out on this machine after 90 s");
  }), /timed out/);
  const stuck = queueState(f.home).active;
  const asked = await abandonValidation(f.request, { home: f.home });
  assert.equal(asked.confirmRequired, true);
  assert.deepEqual([asked.wouldChange.active.token, asked.wouldChange.active.key, asked.wouldChange.active.phase, asked.wouldChange.releases], [stuck.token, key, "launching", stuck.token]);
  assert.equal(queueState(f.home).active.token, stuck.token, "without --confirm nothing changes");
  const done = await abandonValidation(f.request, { confirm: true, home: f.home });
  assert.deepEqual([done.status, done.released.token, done.active], ["abandoned", stuck.token, null]);
  assert.equal(existsSync(receipt), false, "abandon of a launch no provider run acknowledged writes no receipt, so the request can launch again");
  assert.equal(queueState(f.home).active, null);
  assert.deepEqual(queueState(f.home).abandoned.at(-1), { key, reason: "abandoned locally; its launch wrote no receipt" });
  await assert.rejects(abandonValidation(f.request, { confirm: true, home: f.home }), /no cloud task exists to poll and no queue reservation holds this request/);
  // A launcher that is still alive keeps its reservation.
  writeAtomic(queueFile(f.home), { ...queueState(f.home), active: { ...stuck, pid: process.pid, identity: readProcessIdentity(process.pid) } });
  await assert.rejects(abandonValidation(f.request, { confirm: true, home: f.home }), /still holds this reservation/);
  assert.equal(queueState(f.home).active.token, stuck.token);
  // The path checked above is the receipt abandon reads: once it exists, abandon takes the receipt path.
  writeAtomic(receipt, { status: "running", requestDigest: key });
  assert.equal(resolved((await abandonValidation(f.request, { home: f.home })).wouldChange.receipt), resolved(receipt));
});

test("ISS-14476 DT-152R DT-158R abandon releases a receipt-less reservation that recorded an acknowledged run at once, keeps its session id and marks that run abandoned in the routine ledger", async (t) => {
  const f = adoptionFixture(t);
  const key = sha256(JSON.stringify(f.request));
  const receipt = gitDirReceipt(f.request, key);
  const launch = { ...LAUNCH, startedAt: new Date().toISOString() };
  await assert.rejects(withCloudValidationAdmission({ home: f.home, key, receipt,
    timeoutMs: 3000, sleepMs: 5, recover: () => "unknown" }, async ({ launching }) => {
    await launching(launch);
    await launching({ ...launch, runId: "run-acknowledged", sessionId: "cse_acknowledged" });
    throw Object.assign(new Error("routine ledger write failed"), { launchUncertain: true });
  }), /ledger write failed/);
  const stuck = queueState(f.home).active;
  // The routine ledger row the launch wrote before its reservation could not be finished.
  writeAtomic(ledgerPath(f.home), { ...readLedger(f.home), runs: [{ runId: "run-acknowledged", sessionId: "cse_acknowledged", routineId: "standing", requestKey: key, status: "started" }] });
  const asked = await abandonValidation(f.request, { home: f.home });
  assert.deepEqual([asked.confirmRequired, asked.wouldChange.releases, asked.wouldChange.marksRunAbandoned], [true, stuck.token, "run-acknowledged"]);
  assert.deepEqual([queueState(f.home).active.token, readLedger(f.home).runs[0].status], [stuck.token, "started"], "without --confirm nothing changes");
  const done = await abandonValidation(f.request, { confirm: true, home: f.home });
  assert.deepEqual([done.status, done.released.launch.runId, done.active], ["abandoned", "run-acknowledged", null]);
  assert.deepEqual(queueState(f.home).abandoned.at(-1), { key, reason: "abandoned locally; its launch wrote no receipt", sessionId: "cse_acknowledged" });
  assert.equal(readLedger(f.home).runs[0].status, "abandoned", "the routine ledger marks the run abandoned, as the receipt path does");
  assert.equal(existsSync(receipt), false, "the release writes no receipt");
});

for (const [name, count] of [["whole", 2], ["sharded", 13]]) {
  test(`ISS-16226 criterion 42 abandon finds the reservation of a ${name} pre-PR batch from its original request file`, async (t) => {
    const tests = Array.from({ length: count }, (_, index) => `plugins/shelf/book-${index}.test.mjs`).reverse();
    const f = adoptionFixture(t, { ...Object.fromEntries(tests.map(file => [file, "// selected fixture\n"])),
      ".github/workflows/ci.yml": `on: push\njobs:\n  node-tests:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node --test ${tests.join(" ")}\n` });
    const base = f.request.commit;
    git(f.request.worktree, ["commit", "--allow-empty", "-m", "candidate"], f.home);
    const commit = git(f.request.worktree, ["rev-parse", "HEAD"], f.home);
    const tree = git(f.request.worktree, ["rev-parse", "HEAD^{tree}"], f.home);
    const { lanes: _lanes, ...rest } = f.request;
    const request = { ...rest, commit, batch: { tree, base: { release: "1.0.0", commit: base }, tests } };
    const { plan } = prePrRequest(request, { tree, tracked: new Set(tests), baseExists: true });
    const shards = partitionPrePrPlan(plan);
    assert.equal(shards.length, name === "whole" ? 1 : 3);
    // What `validate` submits for the last shard. Its reservation is keyed by this, not by the request file.
    const { tests: selected, sourceReaders, reverts, edition, shard } = shards.at(-1);
    const submitted = { ...request, batch: { ...request.batch, tests: selected, sourceReaders, reverts, edition, shard },
      streamMarkers: [BATCH_MARKER, BATCH_PATCH_MARKER] };
    const key = sha256(JSON.stringify(submitted));
    await assert.rejects(withCloudValidationAdmission({ home: f.home, key, receipt: gitDirReceipt(submitted, key),
      timeoutMs: 3000, sleepMs: 5, recover: () => "unknown" }, async ({ launching }) => {
      await launching({ ...LAUNCH, startedAt: new Date().toISOString() });
      throw lostLaunch("launcher stopped before its receipt");
    }), /stopped before its receipt/);
    const stuck = queueState(f.home).active;
    assert.equal(stuck.key, key);
    // Another batch of the same commit releases nothing.
    const other = { ...request, batch: { ...request.batch, tests: tests.slice(0, 1) } };
    await assert.rejects(abandonValidation(other, { confirm: true, home: f.home }), /no queue reservation holds this request/);
    const asked = await abandonValidation(request, { home: f.home });
    assert.equal(asked.confirmRequired, true);
    assert.deepEqual(asked.wouldChange.attempts.map(attempt => attempt.wouldChange.releases), [stuck.token]);
    assert.equal(queueState(f.home).active.token, stuck.token, "without --confirm nothing changes");
    const done = await abandonValidation(request, { confirm: true, home: f.home });
    assert.deepEqual([done.status, done.attempts.map(attempt => attempt.released.token)], ["abandoned", [stuck.token]]);
    assert.equal(queueState(f.home).active, null);
    await assert.rejects(abandonValidation(request, { confirm: true, home: f.home }), /no queue reservation holds this request/);
  });
}

/**
 * A validation request whose acknowledged run lost its launcher (the reservation holds runId, pid null), with its routine
 * ledger row, after real recovery wrote the run's receipt while the provider listed nothing.
 */
async function recoveredLostRun(t) {
  const f = adoptionFixture(t);
  const key = sha256(JSON.stringify(f.request));
  const receipt = gitDirReceipt(f.request, key);
  let clock = 0;
  const admit = (requestKey, file, action, options = {}) => withCloudValidationAdmission({ home: f.home, key: requestKey,
    receipt: file, now: () => clock, wait: async (ms) => { clock += ms; }, launchWindowMs: 60_000, sleepMs: 10_000, timeoutMs: 20_000, ...options }, action);
  const launch = { ...LAUNCH, startedAt: new Date(0).toISOString() };
  await assert.rejects(admit(key, receipt, async ({ launching }) => {
    await launching(launch);
    await launching({ ...launch, runId: "run-lost", sessionId: "cse_lost" });
    throw Object.assign(new Error("routine ledger write failed"), { launchUncertain: true });
  }), /ledger write failed/);
  writeAtomic(ledgerPath(f.home), { ...readLedger(f.home), runs: [{ ...launch, runId: "run-lost", sessionId: "cse_lost", requestKey: key, status: "started" }] });
  clock += 60 * 60_000;
  const recover = (entry) => recoverValidationReservation(entry, { ledger: readLedger(f.home), remote: () => ({ data: [] }) });
  const next = (action) => admit(key, receipt, action, { recover });
  await next(() => regularJson(receipt));
  const stuck = queueState(f.home).active;
  assert.deepEqual([stuck.key, stuck.pid, stuck.launch.runId, regularJson(receipt).status, regularJson(receipt).runId], [key, null, "run-lost", "running", "run-lost"],
    "recovery wrote the acknowledged run's receipt and the reservation still holds the exact request");
  const options = (confirm) => ({ confirm, home: f.home, remote: () => ({ data: [] }), executor: NO_EXECUTOR, stderr: () => {} });
  return { f, key, receipt, stuck, next, abandon: (confirm = false) => abandonValidation(f.request, options(confirm)) };
}

test("ISS-14476 DT-161R an acknowledged run with a receipt that the provider no longer lists, then abandon, leaves the queue active at null", async (t) => {
  const { f, key, receipt, stuck, next, abandon } = await recoveredLostRun(t);
  const asked = await abandon();
  assert.deepEqual([asked.confirmRequired, resolved(asked.wouldChange.receipt), asked.wouldChange.from, asked.wouldChange.to, asked.wouldChange.releases, asked.wouldChange.marksRunAbandoned],
    [true, resolved(receipt), "running", "abandoned", stuck.token, "run-lost"]);
  assert.deepEqual([queueState(f.home).active.token, regularJson(receipt).status, readLedger(f.home).runs[0].status], [stuck.token, "running", "started"], "without --confirm nothing changes");
  const done = await abandon(true);
  assert.equal(queueState(f.home).active, null, "abandon on the receipt path releases this request's reservation");
  assert.deepEqual([done.status, done.runId, done.released.token, done.active], ["abandoned", "run-lost", stuck.token, null]);
  assert.deepEqual(queueState(f.home).abandoned.at(-1), { key, reason: "abandoned locally with its receipt", sessionId: "cse_lost" });
  assert.deepEqual([regularJson(receipt).status, readLedger(f.home).runs[0].status], ["abandoned", "abandoned"], "the receipt and the routine ledger record the abandon");
  assert.equal(await next(() => "admitted"), "admitted", "the next request is admitted while the provider still lists nothing");
});

test("ISS-14476 DT-162R abandon with a receipt marks it while a live launcher keeps the reservation, and abandon again once that launcher is gone releases it", async (t) => {
  const { f, key, receipt, stuck, next, abandon } = await recoveredLostRun(t);
  writeAtomic(queueFile(f.home), { ...queueState(f.home), active: { ...stuck, pid: process.pid, identity: readProcessIdentity(process.pid) } });
  const asked = await abandon();
  assert.deepEqual([asked.wouldChange.to, asked.wouldChange.keepsReservation, asked.wouldChange.releases], ["abandoned", stuck.token, undefined], "a live launcher's reservation is not offered for release");
  const marked = await abandon(true);
  assert.deepEqual([marked.status, marked.released, queueState(f.home).active.token], ["abandoned", undefined, stuck.token], "a live launcher keeps its reservation");
  assert.deepEqual([regularJson(receipt).status, readLedger(f.home).runs[0].status, queueState(f.home).abandoned], ["abandoned", "abandoned", []]);
  // That launcher exits with its receipt abandoned: the same request still holds until the provider ends it.
  writeAtomic(queueFile(f.home), { ...queueState(f.home), active: stuck });
  await assert.rejects(next(() => assert.fail("admitted behind a locally abandoned run")), { code: "CLOUD_VALIDATION_QUEUE_TIMEOUT" });
  const done = await abandon(true);
  assert.deepEqual([done.status, done.released.token, queueState(f.home).active], ["abandoned", stuck.token, null], "abandon again releases the gone launcher's reservation");
  assert.deepEqual(queueState(f.home).abandoned.at(-1), { key, reason: "abandoned locally with its receipt", sessionId: "cse_lost" });
  assert.equal(await next(() => "admitted"), "admitted");
});

test("ISS-14476 DT-163R abandon with a terminal receipt keeps its end state, releases the gone launcher's reservation and marks no run abandoned", async (t) => {
  const { f, key, receipt, stuck, abandon } = await recoveredLostRun(t);
  writeAtomic(receipt, { ...regularJson(receipt), status: "completed" });
  const asked = await abandon();
  assert.deepEqual([asked.wouldChange.to, asked.wouldChange.releases, asked.wouldChange.marksRunAbandoned], ["completed", stuck.token, undefined]);
  const done = await abandon(true);
  assert.deepEqual([done.status, done.released.token, queueState(f.home).active], ["completed", stuck.token, null]);
  assert.deepEqual(queueState(f.home).abandoned.at(-1), { key, reason: "abandoned locally with its receipt", sessionId: "cse_lost" });
  assert.deepEqual([regularJson(receipt).status, readLedger(f.home).runs[0].status], ["completed", "completed"], "the sweep reconciles the finished run without marking it abandoned");
});

test("ISS-14476 DT-165R abandon, then an identical rerun, launches a different provider session", async (t) => {
  const { f, receipt, next, abandon } = await recoveredLostRun(t);
  const originalQueue = queueFile(f.home);
  await abandon(true);
  assert.equal(queueState(f.home).active, null);
  let launches = 0;
  const remote = (action) => {
    if (action === "update" || action === "create") return { trigger: { id: "standing", mcp_connections: [] } };
    if (action === "run") { launches++; return { run_id: "fresh-run", session_id: "fresh-session" }; }
    if (action === "list_runs") return { data: [{ id: "fresh-run", session_id: "fresh-session", status: "failed" }] };
    if (action === "get_run_log") return { log: "tool_result: CLOUD_HOST_UNAVAILABLE: fixture failure" };
    assert.fail(action);
  };
  await assert.rejects(validateCommit(f.request, { remote, home: f.home, executor: NO_EXECUTOR, sleep: async () => {} }), /fresh-session.*fixture failure/);
  assert.equal(launches, 1);
  const queues = path.dirname(path.dirname(originalQueue));
  assert.equal(readdirSync(queues).length, 2, "the new attempt has a separate reservation");
  assert.ok(readdirSync(queues).every(dir => regularJson(path.join(queues, dir, "queue.json")).active === null),
    "the new terminal run released its reservation");
  assert.equal(regularJson(receipt).status, "abandoned");
  assert.equal(await next(() => "admitted"), "admitted", "the same request reservation can be reacquired after the rerun while the provider still lists nothing");
});

test("ISS-14476 DT-165R a request that launched, polled a receipt abandoned during its poll, or finds its abandoned receipt running again at exit, still holds its request reservation on exit", async (t) => {
  const f = fixture(t);
  writeAtomic(f.receipt("polled"), { status: "running", routineId: "standing", runId: "run-polled" });
  await f.execute("polled", async () => { writeAtomic(f.receipt("polled"), { ...regularJson(f.receipt("polled")), status: "abandoned" }); });
  assert.deepEqual([queueState(f.home).active?.key, queueState(f.home).active?.phase, queueState(f.home).active?.pid], ["polled", "running", null],
    "a poll whose receipt was abandoned during it holds until the provider ends the run");
  writeAtomic(queueFile(f.home), { ...queueState(f.home), active: null });
  writeAtomic(f.receipt("polled"), { status: "abandoned", routineId: "standing", runId: "run-old" });
  await f.execute("polled", async ({ launching }) => { await launching(); });
  assert.deepEqual([queueState(f.home).active?.key, queueState(f.home).active?.phase, queueState(f.home).active?.pid], ["polled", "running", null],
    "a request that launched holds although its receipt still says abandoned");
  writeAtomic(queueFile(f.home), { ...queueState(f.home), active: null });
  writeAtomic(f.receipt("polled"), { status: "abandoned", routineId: "standing", runId: "run-old" });
  await f.execute("polled", async () => { writeAtomic(f.receipt("polled"), { ...regularJson(f.receipt("polled")), status: "running", runId: "run-new" }); });
  assert.deepEqual([queueState(f.home).active?.key, queueState(f.home).active?.phase, queueState(f.home).active?.pid], ["polled", "running", null],
    "a request admitted onto an abandoned receipt that names a running run at exit holds until the provider ends it");
});
