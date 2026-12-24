import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as routines from "./cloud-routines.mjs";
import * as environmentConfig from "./cloud-environment.mjs";
import { findRun, recoverValidationReservation, releaseValidationReservation, withCloudValidationAdmission } from "./cloud-validation-admission.mjs";
import { answered, launchLines, listedRun, logText, runsText } from "./cloud-validation-queue-test-fixture.mjs";
import { remoteTrigger, retryValidationLaunch } from "./cloud-worker.mjs";
import { release, tryAcquire } from "./e2e-lock.mjs";

const identity = { accountUuid: "8df1cce1-cdf0-4055-a4a3-6bf28f9ba361", email: "operator@example.invalid" };
const environment = { id: "env_Test" };
const routineName = slot => `vibe cloud worker · ${identity.email} · ${environment.id} · ${slot}`;

/** The provider lists a finished run as active with an idle worker. */
const finishRun = run => Object.assign(run, { status: "active", worker_status: "idle" });

async function fixture(t, size = 2) {
  const home = mkdtempSync(path.join(os.tmpdir(), "vibe-routine-pool-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  await routines.recordEnvironmentPin({ home, environmentId: environment.id, accountUuid: identity.accountUuid });
  const remoteRoutines = new Map();
  const refusals = new Map();
  const launches = [];
  const connectors = [];
  let createCount = 0;
  const remote = (action, { trigger_id: id, session_id: sessionId, body }) => {
    switch (action) {
      case "create": {
        assert.ok(routines.readLedger(home).intents.some(intent => intent.name === body.name), "intent precedes create");
        const trigger = { ...body, id: `routine-${++createCount}`, mcp_connections: [...connectors], runs: [] };
        remoteRoutines.set(trigger.id, trigger);
        return { trigger };
      }
      case "get": {
        if (!remoteRoutines.has(id)) throw Object.assign(new Error("routine removed"), { httpStatus: 404 });
        return { trigger: remoteRoutines.get(id) };
      }
      case "update": {
        const trigger = Object.assign(remoteRoutines.get(id), body, body.clear_mcp_connections ? { mcp_connections: [] } : {});
        return { trigger };
      }
      case "run": {
        const trigger = remoteRoutines.get(id);
        launches.push(id);
        if (refusals.has(id)) throw refusals.get(id);
        const run = { id: `provider-run-${trigger.runs.length}`, session_id: `session-${id}-${trigger.runs.length}`, status: "active", worker_status: "busy" };
        trigger.runs.unshift(run);
        return { run_id: run.id, session_id: run.session_id };
      }
      case "list_runs": return { data: remoteRoutines.get(id)?.runs ?? [] };
      case "get_run_log": return answered(action, { session_id: sessionId }, logText(sessionId, ["assistant: an unrelated finished run"]));
      default: throw new Error(`unexpected ${action}`);
    }
  };
  const pool = { ...identity, size };
  const start = (key, options = {}) => routines.runOnStanding({
    home, environment, remote, pool, account: () => identity.accountUuid, requestKey: key,
    ccr: { environment_id: environment.id }, brief: "Validate the pinned checkout", waitMs: 1000, ...options,
  });
  const providerRun = run => findRun(remote, run.routineId, run.runId);
  const finish = run => { finishRun(providerRun(run)); return routines.markRun(home, run.runId, "completed", 1000, run.routineId); };
  return { home, remoteRoutines, refusals, launches, connectors, start, finish, remote, pool, providerRun };
}

test("sets no routine limit by default and reads one from fleet config or the environment", async (t) => {
  const f = await fixture(t);
  const env = { HOME: f.home, FLEET_HOME: f.home };
  assert.equal(environmentConfig.resolveClaudeRoutinePoolSize({ env }), Infinity);
  writeFileSync(path.join(f.home, "config.env"), "CLOUD_CLAUDE_ROUTINE_POOL_SIZE=2\n");
  assert.equal(environmentConfig.resolveClaudeRoutinePoolSize({ env }), 2);
  assert.equal(environmentConfig.resolveClaudeRoutinePoolSize({ env: { ...env, VIBE_CLOUD_CLAUDE_ROUTINE_POOL_SIZE: "1" } }), 1);
  assert.throws(() => environmentConfig.resolveClaudeRoutinePoolSize({ env: { ...env, VIBE_CLOUD_CLAUDE_ROUTINE_POOL_SIZE: "0" } }), /positive integer/);
});

test("ISS-16226 AC-69 a launch that needs a connector uses or adds a routine that holds it, and a missing one never adds more than one", async (t) => {
  for (const adopted of [false, true]) {
    const f = await fixture(t, Infinity);
    const old = await f.start("validate-1");
    await f.finish(old);
    if (adopted) {
      const file = routines.ledgerPath(f.home);
      const ledger = JSON.parse(readFileSync(file, "utf8"));
      ledger.pool[0].connectors = null;
      writeFileSync(file, JSON.stringify(ledger));
    }
    f.connectors.push({ name: "tracker", connector_uuid: "c", url: "https://connector.invalid" });
    const allowlist = ["tracker"];
    const first = await f.start("connector-1", { allowlist });
    assert.notEqual(first.routineId, old.routineId);
    // A launch without connectors still reuses the old routine, and a second connector run beside the first adds one.
    const plain = await f.start("validate-2");
    assert.equal(plain.routineId, old.routineId);
    const second = await f.start("connector-2", { allowlist });
    assert.equal(f.remoteRoutines.size, 3);
    for (const run of [first, plain, second]) await f.finish(run);
    assert.ok([first.routineId, second.routineId].includes((await f.start("connector-3", { allowlist })).routineId));
    for (const key of ["absent-1", "absent-2", "absent-3"]) {
      await assert.rejects(f.start(key, { allowlist: ["absent"] }), /approved connector absent was not attached to the account; run refused/);
    }
    assert.equal(f.remoteRoutines.size, 4, "one create proves the account lacks the connector");
  }
});

test("ISS-16226 AC-69 a connector added after a refusal works once the recorded absence is an hour old", async (t) => {
  const age = f => {
    const file = routines.ledgerPath(f.home);
    const ledger = JSON.parse(readFileSync(file, "utf8"));
    for (const row of [...ledger.pool, ledger.standing]) if (row) row.createdAt = new Date(Date.now() - 61 * 60_000).toISOString();
    writeFileSync(file, JSON.stringify(ledger));
  };
  const allowlist = ["tracker"];
  for (const options of [{ allowlist }, { allowlist, pool: undefined }]) {
    const f = await fixture(t, Infinity);
    for (const key of ["absent-1", "absent-2"]) await assert.rejects(f.start(key, options), /run refused\. Connect it .* launch again after \w+ \d+, \d{4}, .*, when vibe looks for it again$/);
    const before = f.remoteRoutines.size;
    f.connectors.push({ name: "tracker", connector_uuid: "c", url: "https://connector.invalid" });
    age(f);
    const run = await f.start("connected", options);
    assert.equal(f.remoteRoutines.size, before + 1);
    assert.deepEqual(f.remoteRoutines.get(run.routineId).mcp_connections.map(({ name }) => name), allowlist);
  }
  // Each look adds a routine, so a connector that stays absent is looked for once more after an hour, then daily.
  for (const options of [{ allowlist }, { allowlist, pool: undefined }]) {
    const f = await fixture(t, Infinity);
    await assert.rejects(f.start("absent-1", options), /run refused/);
    age(f);
    await assert.rejects(f.start("absent-2", options), /run refused/);
    const looked = f.remoteRoutines.size;
    age(f);
    await assert.rejects(f.start("absent-3", options), /run refused\. Connect it .* launch again after \w+ \d+, \d{4}, .*, when vibe looks for it again$/);
    assert.equal(f.remoteRoutines.size, looked, "a third hourly launch adds no routine");
  }
  // A sized pool cannot replace its routines again and again, so its refusal names the setting to remove.
  const sized = await fixture(t, 2);
  await sized.finish(await sized.start("plain"));
  await assert.rejects(sized.start("absent-1", { allowlist }), /CLOUD_ROUTINE_POOL_BUSY/);
  age(sized);
  const count = () => routines.readLedger(sized.home).removal.length;
  const retired = count();
  await assert.rejects(sized.start("absent-2", { allowlist }), /remove CLOUD_CLAUDE_ROUTINE_POOL_SIZE from fleet config, or unset VIBE_CLOUD_CLAUDE_ROUTINE_POOL_SIZE/);
  age(sized);
  await assert.rejects(sized.start("absent-3", { allowlist }), /remove CLOUD_CLAUDE_ROUTINE_POOL_SIZE from fleet config/);
  assert.equal(count(), retired);
});

test("ISS-14766 AC1 AC3 AC6 two active routines preserve their own run and a third waits for one to finish", async (t) => {
  const f = await fixture(t);
  const [a, b] = await Promise.all([f.start("a"), f.start("b")]);
  assert.notEqual(a.routineId, b.routineId);
  assert.equal(f.providerRun(a).session_id, a.sessionId);
  assert.equal(f.providerRun(b).session_id, b.sessionId);
  await assert.rejects(f.start("c"), { code: "CLOUD_ROUTINE_POOL_BUSY" });
  finishRun(f.providerRun(a));
  await routines.markRun(f.home, a.runId, "completed", 1000, a.routineId);
  assert.equal(routines.readLedger(f.home).runs.find(run => run.routineId === b.routineId).status, "started");
  assert.equal((await f.start("c")).routineId, a.routineId);
});

test("ISS-14766 AC4 AC6 receipt-less abandon releases only its routine", async (t) => {
  const f = await fixture(t);
  const a = await f.start("a");
  const b = await f.start("b");
  const receipt = path.join(f.home, "no-receipt.json");
  await assert.rejects(withCloudValidationAdmission({ home: f.home, key: "abandon", receipt, timeoutMs: 1000 }, async ({ launching }) => {
    await launching({ ...a, launchToken: "acknowledged" });
    throw Object.assign(new Error("lost receipt"), { launchUncertain: true });
  }), /lost receipt/);
  await releaseValidationReservation({ home: f.home, key: "abandon", receiptFile: receipt, confirm: true,
    markRun: (runId, routineId) => routines.markRun(f.home, runId, "abandoned", 1000, routineId) });
  assert.ok(routines.readLedger(f.home).removal.some(entry => entry.id === a.routineId));
  await assert.rejects(f.start("replacement"), { code: "CLOUD_ROUTINE_POOL_BUSY" });
  const removed = [];
  await routines.sweepRemovals({ home: f.home, remote: f.remote, account: () => identity.accountUuid,
    executor: entries => {
      for (const { id } of entries) {
        removed.push(id);
        f.remoteRoutines.delete(id);
      }
    } });
  assert.deepEqual(removed, [a.routineId]);
  const replacement = await f.start("replacement");
  assert.notEqual(replacement.routineId, a.routineId);
  assert.notEqual(replacement.routineId, b.routineId);
  assert.equal(f.remoteRoutines.get(replacement.routineId).name, routineName(1));
  assert.equal(routines.pendingCount(routines.readLedger(f.home)), 0);
  assert.equal(f.providerRun(b).session_id, b.sessionId);
});

test("ISS-14766 AC4 AC6 an unacknowledged crashed launch is reclaimed without releasing a live peer", async (t) => {
  const f = await fixture(t);
  const a = await f.start("a");
  const b = await f.start("b");
  finishRun(f.providerRun(a));
  await routines.markRun(f.home, a.runId, "completed", 1000, a.routineId);
  const receipt = path.join(f.home, "crashed.json");
  await assert.rejects(withCloudValidationAdmission({ home: f.home, key: "crashed", receipt, timeoutMs: 1000,
    now: () => Date.now() - 20 * 60_000 }, async ({ launching }) => {
    await launching({ routineId: a.routineId, launchToken: "missing-provider-launch", startedAt: new Date(Date.now() - 20 * 60_000).toISOString() });
    throw Object.assign(new Error("crashed before acknowledgement"), { launchUncertain: true });
  }), /crashed before acknowledgement/);
  const recover = entry => recoverValidationReservation(entry, { ledger: routines.readLedger(f.home), remote: f.remote });
  const reused = await withCloudValidationAdmission({ home: f.home, key: "crashed", receipt, timeoutMs: 1000, recover }, () => f.start("crashed"));
  assert.equal(reused.routineId, a.routineId);
  assert.equal(f.providerRun(b).session_id, b.sessionId);
});

test("ISS-14766 AC5 AC6 creation and adoption use the verified account, environment and slot", async (t) => {
  const f = await fixture(t);
  const a = await f.start("a");
  assert.equal(f.remoteRoutines.get(a.routineId).name, routineName(1));
  f.remoteRoutines.set("legacy", { id: "legacy", name: "vibe cloud worker", job_config: { ccr: { environment_id: environment.id } } });
  await routines.adoptStanding({ home: f.home, remote: f.remote, id: "legacy", pool: f.pool, account: () => identity.accountUuid });
  assert.equal(f.remoteRoutines.get("legacy").name, routineName(2));
  await assert.rejects(f.start("foreign", { pool: { ...f.pool, accountUuid: "a".repeat(36) } }), /account/);
  const ledger = routines.readLedger(f.home);
  ledger.pool[0].accountUuid = "bf9b7f60-77af-4eb9-9ceb-a743e5912894";
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  await assert.rejects(f.start("foreign-record"), /belongs to another account/);
  assert.equal(f.launches.length, 1);
});

test("ISS-14766 AC3 AC4 an identical retry adopts the exact acknowledged run while the peer stays active", async (t) => {
  const f = await fixture(t);
  const peer = await f.start("peer");
  const receipt = path.join(f.home, "identical.json");
  const recover = entry => recoverValidationReservation(entry, { ledger: routines.readLedger(f.home), remote: f.remote });
  const options = { home: f.home, key: "identical", receipt, timeoutMs: 1000, recover };
  await assert.rejects(withCloudValidationAdmission(options, ({ launching }) =>
    f.start("identical", { beforeRun: launching, async afterRun(ack) {
      await launching(ack);
      writeFileSync(receipt, JSON.stringify({ ...ack, provider: "claude", status: "running", requestDigest: "identical" }));
      throw new Error("launcher stopped after acknowledgement");
    } })), /stopped after acknowledgement/);
  const adopted = await withCloudValidationAdmission(options, () => JSON.parse(readFileSync(receipt, "utf8")));
  assert.equal(f.launches.length, 2);
  assert.notEqual(adopted.routineId, peer.routineId);
  assert.equal(f.providerRun(adopted).session_id, adopted.sessionId);
  assert.equal(f.providerRun(peer).session_id, peer.sessionId);
});

test("ISS-14766 AC6 a one-slot pool waits and a routine limit rotates a two-slot pool before backing off", async (t) => {
  const one = await fixture(t, 1);
  const only = await one.start("only");
  await assert.rejects(one.start("waiting"), { code: "CLOUD_ROUTINE_POOL_BUSY" });
  finishRun(one.providerRun(only));
  await routines.markRun(one.home, only.runId, "completed", 1000, only.routineId);
  assert.equal((await one.start("waiting")).routineId, only.routineId);
  const two = await fixture(t);
  const first = await two.start("first");
  finishRun(two.providerRun(first));
  await routines.markRun(two.home, first.runId, "completed", 1000, first.routineId);
  two.refusals.set(first.routineId, Object.assign(new Error("This scheduled task has been fired too many times in the past hour"), { httpStatus: 429 }));
  assert.notEqual((await two.start("next")).routineId, first.routineId);
  assert.deepEqual(two.launches.slice(0, 2), [first.routineId, first.routineId]);
});

test("an account-wide hourly refusal does not rotate routines", async (t) => {
  const f = await fixture(t);
  const a = await f.start("first");
  finishRun(f.providerRun(a));
  await routines.markRun(f.home, a.runId, "completed", 1000, a.routineId);
  f.refusals.set(a.routineId, Object.assign(new Error("account API fires hourly rate limit exceeded"), { httpStatus: 429 }));
  await assert.rejects(f.start("next"), /account API fires/);
  assert.equal(f.remoteRoutines.size, 1);
});

test("a mixed pool reports each blocked slot and launches once after a run ends", async (t) => {
  const f = await fixture(t, 3);
  const [occupied, cooling, unresolved] = [await f.start("occupied"), await f.start("cooling"), await f.start("unresolved")];
  const ledger = routines.readLedger(f.home);
  const retryAt = Date.now() + 60_000;
  ledger.pool.find(row => row.id === cooling.routineId).retryAfter = retryAt;
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  const remote = (action, input) => {
    if (action === "list_runs" && input.trigger_id === unresolved.routineId) return { data: [] };
    return f.remote(action, input);
  };
  const slots = [
    { slot: 1, status: "occupied", runId: occupied.runId },
    { slot: 2, status: "cooling-down", retryAt: new Date(retryAt).toISOString() },
    { slot: 3, status: "unresolved", runId: unresolved.runId },
  ];
  const reports = [];
  const lists = [];
  const transport = (action, input, options) => {
    if (action === "list_runs") lists.push(input.trigger_id);
    return remote(action, input, options);
  };
  const next = await retryValidationLaunch(inspection => f.start("next", { remote: transport, inspection }), {
    timeoutMs: 60_000, report: line => reports.push(line), sleep: async () => {
      assert.equal(reports.length, 1, "the next round sees the completed run");
      assert.equal(f.launches.length, 3, "the refusal launched no new run");
      f.providerRun(occupied).worker_status = "idle";
    },
  });
  assert.equal(next.routineId, occupied.routineId);
  assert.deepEqual(f.launches, [occupied.routineId, cooling.routineId, unresolved.routineId, occupied.routineId]);
  assert.equal(next.launchRefusals.length, 1);
  assert.deepEqual(lists, [occupied.routineId, unresolved.routineId, occupied.routineId]);
  assert.deepEqual(next.launchRefusals[0].slots, slots);
  assert.match(reports[0], /^CLOUD_ROUTINE_POOL_BUSY .*slot 1 occupied \(run [^)]+\), slot 2 cooling-down until .*slot 3 unresolved \(run [^)]+\)/);
});

test("an incomplete provider list holds the lost create slot until cleanup can reconcile it", async (t) => {
  const f = await fixture(t, 1);
  let lost;
  let visible = false;
  const remote = (action, input) => {
    if (action === "create") {
      lost = f.remote(action, input).trigger;
      throw new Error("connection lost after creation");
    }
    if (action === "list") return { data: visible ? [lost] : [], has_more: !visible };
    return f.remote(action, input);
  };
  await assert.rejects(f.start("lost", { remote }), /connection lost/);
  const sweep = () => routines.sweepRemovals({ home: f.home, remote, account: () => identity.accountUuid,
    executor: routines.NO_EXECUTOR, now: () => Date.now() + 20 * 60_000 });
  for (let attempt = 0; attempt < 6; attempt += 1) await sweep();
  assert.equal(routines.readLedger(f.home).intents.length, 1);
  await assert.rejects(f.start("next"), { code: "CLOUD_ROUTINE_POOL_BUSY" });
  visible = true;
  await sweep();
  assert.equal((await f.start("next")).routineId, lost.id);
  assert.equal(f.remoteRoutines.size, 1);
});

test("a validate sweep proves and hands an abandoned slot to the Chrome executor while the standing run is active", async (t) => {
  const f = await fixture(t, 1);
  const standing = await f.start("standing", { pool: null });
  const abandoned = await f.start("abandoned");
  await routines.markRun(f.home, abandoned.runId, "abandoned", 1000, abandoned.routineId);
  const checked = [];
  const handed = [];
  const swept = await routines.sweepRemovals({ home: f.home, pool: f.pool, environment,
    account: () => identity.accountUuid, stderr: () => {},
    remote(action, input) {
      if (action === "get") checked.push(input.trigger_id);
      return f.remote(action, input);
    },
    executor: entries => {
      handed.push(...entries);
      if (checked.includes(abandoned.routineId)) f.remoteRoutines.delete(abandoned.routineId);
    },
  });
  assert.deepEqual(handed.map(({ id }) => id), [abandoned.routineId]);
  assert.deepEqual(swept, { pending: 0, proved: [abandoned.routineId] });
  assert.equal(routines.readLedger(f.home).standing.id, standing.routineId);
});

test("a waiting sweep takes its ledger turn before a later validation", async (t) => {
  const f = await fixture(t);
  const abandoned = await f.start("abandoned");
  await routines.markRun(f.home, abandoned.runId, "abandoned", 1000, abandoned.routineId);

  const order = [];
  const lock = routines.routineLockDir(f.home);
  const owner = { pid: process.pid, token: "earlier-ledger-owner" };
  assert.equal(tryAcquire(lock, owner).acquired, true);
  t.after(() => release(lock, owner));
  const sweep = routines.sweepRemovals({ home: f.home, pool: f.pool, environment,
    account: () => identity.accountUuid, remote: f.remote, stderr: () => {},
    executor(entries) {
      order.push("sweep");
      for (const { id } of entries) f.remoteRoutines.delete(id);
    },
  });
  // Let the sweep contend for the occupied lock before releasing it. Start the late
  // validation in the same turn, while the earlier sweep is waiting to retry.
  await Promise.resolve();
  release(lock, owner);
  const validation = f.start("later-validation", {
    remote(action, input) {
      if (action === "create") order.push("validation");
      return f.remote(action, input);
    },
  });
  const overtook = routines.readLedger(f.home).launchClaims.length > 0;
  const [swept] = await Promise.all([sweep, validation]);
  assert.equal(overtook, false, "a late validation overtook a waiting sweep for the ledger");
  assert.deepEqual(order, ["sweep", "validation"]);
  assert.deepEqual(swept, { pending: 0, proved: [abandoned.routineId] });
});

test("a waiting sweep frees slots while two validations write the ledger and retry", async (t) => {
  const f = await fixture(t, 4);
  const abandoned = [await f.start("abandoned-a"), await f.start("abandoned-b")];
  await f.start("occupied-a");
  await f.start("occupied-b");
  for (const run of abandoned) await routines.markRun(f.home, run.runId, "abandoned", 1000, run.routineId);
  const ids = abandoned.map(({ routineId }) => routineId);
  const retry = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const peers = [];
  const handed = [];
  let waitingCount = 0;
  const launch = key => {
    let waits = 0;
    return retryValidationLaunch(() => f.start(key), {
      timeoutMs: 10_000,
      report(line) { assert.match(line, /CLOUD_ROUTINE_POOL_BUSY/); },
      async sleep() {
        assert.equal(++waits, 1, "the sweep should free a slot before the next attempt");
        if (++waitingCount === 2) waiting.resolve();
        await retry.promise;
      },
    });
  };
  try {
    const swept = await routines.sweepRemovals({ home: f.home, pool: f.pool, environment, waitMs: 0,
      account: () => identity.accountUuid, stderr: () => {},
      remote(action, input) {
        assert.equal(existsSync(routines.routineLockDir(f.home)), false, "provider reads run outside the ledger lock");
        if (action === "get" && peers.length === 0) {
          // Each launch writes its claim synchronously before yielding to probe the occupied slot.
          peers.push(launch("validation-a"), launch("validation-b"));
          assert.deepEqual(routines.readLedger(f.home).launchClaims.map(claim => claim.slot.slot).sort(), [3, 4]);
        }
        return f.remote(action, input);
      },
      async executor(entries) {
        handed.push(...entries.map(({ id }) => id));
        await Promise.race([waiting.promise, ...peers]);
        assert.equal(waitingCount, 2);
        assert.equal(existsSync(routines.routineLockDir(f.home)), false, "the executor runs outside the ledger lock");
        for (const { id } of entries) f.remoteRoutines.delete(id);
      },
    });
    assert.deepEqual(handed, ids);
    assert.deepEqual(swept, { pending: 0, proved: ids });
    retry.resolve();
    const resumed = await Promise.all(peers);
    assert.deepEqual(resumed.map(({ routineId }) => routineId).sort(), ["routine-5", "routine-6"]);
  } finally {
    retry.resolve();
    await Promise.allSettled(peers);
  }
});

test("a failed validate sweep reports the first error line beside its pending count", async (t) => {
  const f = await fixture(t, 1);
  const run = await f.start("abandoned");
  await routines.markRun(f.home, run.runId, "abandoned", 1000, run.routineId);
  const lines = [];
  const outcome = await routines.sweepRemovals({ home: f.home, pool: f.pool, environment,
    remote: f.remote, executor: routines.NO_EXECUTOR, stderr: line => lines.push(line),
    account() { throw new Error("account verification unavailable\nprivate details"); },
  });
  assert.deepEqual(outcome, { pending: 1, proved: [] });
  assert.deepEqual(lines, [routines.pendingLine(1) + "; account verification unavailable"]);
});

for (const status of ["completed", "failed", "imported", "abandoned"]) {
  test(`a ${status} receipt releases the removal held by a stale started ledger run`, async (t) => {
    const f = await fixture(t, 1);
    const run = await f.start("expired-poller");
    await routines.markRun(f.home, run.runId, "abandoned", 1000, run.routineId);
    const ledger = routines.readLedger(f.home);
    Object.assign(ledger.runs[0], { status: "started", maxWallMs: 600_000 });
    writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
    execFileSync("git", ["init", "-q", f.home]);
    const file = path.join(f.home, ".git", "cloud-validate-0123456789ab-0123456789ab.json");
    const receipt = { ...run, provider: "claude", status };
    const handed = [];
    const sweep = () => routines.sweepRemovals({ home: f.home, worktree: f.home, pool: f.pool, environment,
      remote: f.remote, account: () => identity.accountUuid, stderr: () => {},
      executor: entries => { handed.push(...entries.map(({ id }) => id)); },
    });
    writeFileSync(file, JSON.stringify({ ...receipt, sessionId: "different-session" }));
    await sweep();
    assert.deepEqual(handed, []);
    assert.equal(routines.readLedger(f.home).runs[0].status, "started");
    writeFileSync(file, JSON.stringify(receipt));
    await sweep();
    assert.deepEqual(handed, [run.routineId]);
    assert.equal(routines.readLedger(f.home).runs[0].status, status);
  });
}

test("validate reports the reserved slot's active run or removal attempts while waiting", async (t) => {
  const f = await fixture(t, 1);
  const run = await f.start("held");
  await routines.markRun(f.home, run.runId, "abandoned", 1000, run.routineId);
  const ledger = routines.readLedger(f.home);
  const held = ledger.runs[0];
  Object.assign(held, { status: "started", maxWallMs: 600_000 });
  Object.assign(ledger.removal[0], { attempts: 2, lastError: "browser unavailable" });
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  const reports = [];
  await assert.rejects(retryValidationLaunch(() => f.start("waiting"), {
    timeoutMs: 1000, report: line => reports.push(line), sleep: async () => {
      if (reports.length > 1) throw new Error("observed both notices");
      await routines.markRun(f.home, run.runId, "completed", 1000, run.routineId);
    },
  }), /observed both notices/);
  const deadline = new Date(Date.parse(held.startedAt) + held.maxWallMs).toISOString();
  assert.ok(reports[0].includes(`slot 1 removal waiting for a run in flight until ${deadline} (run ${run.runId})`));
  assert.match(reports[1], /slot 1 removal pending after 2 attempt\(s\): browser unavailable/);
});

test("a size-three caller cannot retire a size-four caller's idle fourth slot", async (t) => {
  const f = await fixture(t, 4);
  for (const key of ["first", "second", "third"]) await f.start(key);
  const fourth = await f.start("fourth");
  f.providerRun(fourth).worker_status = "idle";
  await routines.markRun(f.home, fourth.runId, "completed", 1000, fourth.routineId);
  const smallPool = { ...f.pool, size: 3 };
  const swept = await routines.sweepRemovals({ home: f.home, pool: smallPool, environment,
    remote: f.remote, account: () => identity.accountUuid, executor: routines.NO_EXECUTOR, stderr: () => {},
  });
  assert.deepEqual(swept, { pending: 0, proved: [] });
  assert.ok(routines.readLedger(f.home).pool.some(({ id, slot }) => id === fourth.routineId && slot === 4));
  await assert.rejects(f.start("small", { pool: smallPool }), { code: "CLOUD_ROUTINE_POOL_BUSY" });
  assert.equal((await f.start("large")).routineId, fourth.routineId);
});

// Model abandoned launchers without relying on a real account, clock delay or queue process.
function reserve(f, ledger, slot, index, { status = "completed", acknowledged = true, receipt = true } = {}) {
  const key = `validation-${index}`;
  const routineId = `routine-${slot}`;
  const runId = `run-${index}`;
  const launch = { routineId, launchToken: `launch-${index}`, startedAt: new Date().toISOString(),
    ...(acknowledged ? { runId, sessionId: `session-${index}` } : {}) };
  const file = path.join(f.home, key + ".json");
  const entry = { key, token: key, phase: "launching", receipt: file, launch };
  const dir = path.join(f.home, ".codex", "vibe", "cloud", "validation-queues", key);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "queue.json"), JSON.stringify({ version: 1, active: entry, queued: [], abandoned: [] }));
  if (acknowledged) {
    if (receipt) writeFileSync(file, JSON.stringify({ ...launch, status: "running", requestDigest: key }));
    ledger.runs.push({ ...launch, requestKey: key, status });
    f.remoteRoutines.get(routineId).runs.push({ id: runId, session_id: launch.sessionId, status: "completed" });
  }
}

function seededPool(f) {
  const ledger = routines.readLedger(f.home);
  for (let slot = 1; slot <= f.pool.size; slot++) {
    const id = `routine-${slot}`;
    ledger.pool.push({ ...identity, environmentId: environment.id, id, slot, connectors: [] });
    f.remoteRoutines.set(id, { id, name: routineName(slot), runs: [], mcp_connections: [] });
  }
  return ledger;
}

function countRecovery(f) {
  const calls = [];
  const remote = (action, input, options) => {
    if (["list_runs", "get_run_log"].includes(action)) {
      assert.equal(existsSync(routines.routineLockDir(f.home)), false);
      calls.push({ action, id: input.trigger_id ?? input.session_id, options });
    }
    return f.remote(action, input);
  };
  return { remote, calls };
}

test("ISS-16211 starts on a clean slot without provider recovery for fourteen dead reservations", async t => {
  const f = await fixture(t, 6);
  const ledger = seededPool(f);
  for (let n = 0; n < 14; n++) {
    reserve(f, ledger, n < 7 ? 1 : 2, n, { acknowledged: n !== 6, receipt: n % 2 === 0 });
  }
  ledger.runs.push({ routineId: "routine-2", runId: "not-visible", status: "started" });
  ledger.pool[2].retryAfter = Date.now() + 60_000;
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  const { remote, calls } = countRecovery(f);
  const lines = [];
  const run = await f.start("clean", { remote, report: line => lines.push(line) });
  assert.equal(run.routineId, "routine-4");
  t.diagnostic(`list_runs=${calls.filter(c => c.action === "list_runs").length} get_run_log=${calls.filter(c => c.action === "get_run_log").length}`);
  assert.deepEqual(calls, []);
  assert.equal(lines.length, 4);
  for (const slot of [1,2,3]) assert.equal(lines.filter(line => line.includes(`slot ${slot} `)).length, 1);
  assert.ok(lines.includes("Cloud routine slot 2 skipped: slot 4 is free"), lines.join("\n"));
});

test("ISS-16211 checks a routine once and remembers proven terminal reservations", async t => {
  const f = await fixture(t, 1);
  const ledger = seededPool(f);
  for (let n = 0; n < 4; n++) reserve(f, ledger, 1, n, { status: "started", receipt: n % 2 === 0 });
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  const { remote, calls } = countRecovery(f);
  const first = await f.start("first", { remote });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, "list_runs");
  assert.ok(calls[0].options.timeout > 0 && calls[0].options.timeout <= 35_000);
  await routines.markRun(f.home, first.runId, "completed", 1000, first.routineId);
  const trimmed = routines.readLedger(f.home);
  trimmed.runs = [];
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(trimmed));
  await f.start("again", { remote });
  assert.equal(calls.length, 1);
});

test("ISS-16211 a missing id and a different launch token hold slots despite old terminal rows", async t => {
  const f = await fixture(t, 2);
  const ledger = seededPool(f);
  reserve(f, ledger, 1, 0, { acknowledged: false });
  reserve(f, ledger, 2, 1);
  ledger.runs[0].launchToken = "other-launch";
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  const { remote, calls } = countRecovery(f);
  await assert.rejects(f.start("ambiguous", { remote }), error => {
    assert.deepEqual(error.slots.map(({ status }) => status), ["unresolved", "unresolved"]);
    return true;
  });
  assert.deepEqual(calls, []);
  assert.deepEqual(f.launches, []);
});

test("ISS-16211 a failed listing is shared and an absent run on a partial page holds its slot", async t => {
  const f = await fixture(t, 2);
  const ledger = seededPool(f);
  for (let n = 0; n < 4; n++) reserve(f, ledger, n < 2 ? 1 : 2, n, { status: "started" });
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  const lists = [];
  const remote = (action, { trigger_id, cursor }, options) => {
    assert.equal(action, "list_runs");
    assert.equal(options.singleAttempt, true);
    lists.push([trigger_id, cursor]);
    if (trigger_id === "routine-1") throw new Error("provider unavailable");
    return { data: [], next_cursor: "later-page", has_more: true };
  };
  await assert.rejects(f.start("unproven", { remote }), { code: "CLOUD_ROUTINE_POOL_BUSY" });
  assert.deepEqual(lists, [["routine-1", undefined], ["routine-2", undefined], ["routine-2", "later-page"]]);
  assert.deepEqual(f.launches, []);
});

test("ISS-16211 a stalled probe cannot consume the second slot’s provider budget or retry the helper", async t => {
  const f = await fixture(t, 3);
  const ledger = seededPool(f);
  for (let index = 0; index < 3; index++) reserve(f, ledger, index + 1, index, { status: "started" });
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const listed = [];
  const remote = (action, payload, options) => {
    assert.equal(action, "list_runs");
    return remoteTrigger(action, payload, { ...options, home: f.home,
      pause() { assert.fail("a slot check must not back off and retry"); },
      run(command, args, transport) {
        listed.push(payload.trigger_id);
        assert.equal(args[args.indexOf("--max-turns") + 1], "1");
        assert.equal(transport.timeout, 35_000);
        assert.equal(transport.killSignal, "SIGKILL");
        now += transport.timeout;
        return { status: null, stdout: "", stderr: "", error: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) };
      } });
  };
  await assert.rejects(f.start("stalled", { remote }), { code: "CLOUD_ROUTINE_POOL_BUSY" });
  assert.deepEqual(listed, ["routine-1", "routine-2"]);
  assert.deepEqual(f.launches, []);
});

test("ISS-16211 a terminal receipt without a nonce and a terminal nonce-bound ledger row settle locally", async t => {
  const f = await fixture(t, 1);
  const ledger = seededPool(f);
  reserve(f, ledger, 1, 0, { status: "started" });
  reserve(f, ledger, 1, 1, { receipt: false });
  const receipt = path.join(f.home, "validation-0.json");
  const { launchToken, ...saved } = JSON.parse(readFileSync(receipt, "utf8"));
  assert.ok(launchToken);
  writeFileSync(receipt, JSON.stringify({ ...saved, status: "completed" }));
  const queue = path.join(f.home, ".codex", "vibe", "cloud", "validation-queues", "validation-1", "queue.json");
  const reservation = JSON.parse(readFileSync(queue, "utf8"));
  delete reservation.active.launch.runId;
  writeFileSync(queue, JSON.stringify(reservation));
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  const { remote, calls } = countRecovery(f);
  await f.start("exact", { remote });
  assert.deepEqual(calls, []);
  assert.equal(routines.readLedger(f.home).runs.find(run => run.runId === "run-0").status, "completed");
  assert.equal(JSON.parse(readFileSync(queue, "utf8")).active.poolTerminal.runId, "run-1");
});

function expiredReservation(f, ledger, slot, index) {
  reserve(f, ledger, slot, index, { acknowledged: false });
  const file = path.join(f.home, ".codex", "vibe", "cloud", "validation-queues", `validation-${index}`, "queue.json");
  const state = JSON.parse(readFileSync(file, "utf8"));
  state.active.launch.startedAt = new Date(Date.now() - 20 * 60_000).toISOString();
  writeFileSync(file, JSON.stringify(state));
  return () => JSON.parse(readFileSync(file, "utf8")).active;
}

test("ISS-16211 retry rounds recover after a timeout and start with the first unserved routine", async t => {
  const f = await fixture(t, 3);
  const ledger = seededPool(f);
  for (let slot = 1; slot <= 3; slot++) reserve(f, ledger, slot, slot, { status: "started" });
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const calls = [];
  const remote = (action, payload, options) => {
    if (action !== "list_runs") return f.remote(action, payload);
    calls.push(payload.trigger_id);
    if (calls.length <= 2) { clock += options.timeout; throw new Error("timeout"); }
    return f.remote(action, payload);
  };
  const inspection = routines.poolInspection();
  await assert.rejects(f.start("first", { remote, inspection }), { code: "CLOUD_ROUTINE_POOL_BUSY" });
  assert.equal((await f.start("after", { remote, inspection })).routineId, "routine-3");
  assert.deepEqual(calls, ["routine-1", "routine-2", "routine-3"]);

  const one = await fixture(t, 1);
  const single = seededPool(one);
  reserve(one, single, 1, 1, { status: "started" });
  writeFileSync(routines.ledgerPath(one.home), JSON.stringify(single));
  const retry = routines.poolInspection();
  let listings = 0;
  const flaky = (action, payload) => {
    if (action === "list_runs" && ++listings === 1) throw new Error("first call timed out");
    return one.remote(action, payload);
  };
  await assert.rejects(one.start("failed", { remote: flaky, inspection: retry }), { code: "CLOUD_ROUTINE_POOL_BUSY" });
  assert.equal((await one.start("healthy", { remote: flaky, inspection: retry })).routineId, "routine-1");
  assert.equal(listings, 2);
});

test("ISS-16211 finds a known run on page two and never guesses a different receipt's run", async t => {
  const f = await fixture(t, 1);
  const ledger = seededPool(f);
  reserve(f, ledger, 1, 1, { status: "started" });
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  const file = path.join(f.home, "validation-1.json");
  const receipt = JSON.parse(readFileSync(file, "utf8"));
  const cursors = [];
  const remote = (action, payload) => {
    if (action !== "list_runs") return f.remote(action, payload);
    cursors.push(payload.cursor);
    return payload.cursor ? f.remote(action, payload) : { data: [], next_cursor: "two" };
  };
  for (const wrong of [{ routineId: "other" }, { runId: "other" }]) {
    writeFileSync(file, JSON.stringify({ ...receipt, ...wrong, status: "completed" }));
    await assert.rejects(f.start("mismatch", { remote }), { code: "CLOUD_ROUTINE_POOL_BUSY" });
  }
  writeFileSync(file, JSON.stringify(receipt));
  assert.equal((await f.start("page-two", { remote })).routineId, "routine-1");
  assert.deepEqual(cursors, [undefined, "two"]);
});

test("ISS-16211 only a complete token search across pages and rounds releases a dead reservation", async t => {
  const f = await fixture(t, 1);
  const ledger = seededPool(f);
  const active = expiredReservation(f, ledger, 1, 0);
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const calls = [];
  const remote = (action, payload) => {
    if (!["get_run_log", "list_runs"].includes(action)) return f.remote(action, payload);
    assert.equal(existsSync(routines.routineLockDir(f.home)), false);
    clock += 30_000;
    if (action === "get_run_log") { calls.push(payload.session_id); return f.remote(action, payload); }
    const page = Number(payload.cursor ?? 1);
    calls.push(page);
    return answered(action, payload, runsText([listedRun(`s-${page}`)], page < 3 ? String(page + 1) : null));
  };
  const inspection = routines.poolInspection();
  // Two list pages, then the third and one log, then two logs, then three boundary checks.
  for (let round = 0; round < 4; round++) {
    await assert.rejects(f.start("pending", { remote, inspection }), { code: "CLOUD_ROUTINE_POOL_BUSY" });
    assert.ok(active());
  }
  assert.equal((await f.start("proven", { remote, inspection })).routineId, "routine-1");
  assert.deepEqual(calls, [1, 2, 3, "s-1", "s-2", "s-3", 3, 2, 1]);
  assert.equal(active(), null);
});

test("ISS-16211 partial or mismatched log evidence and an incomplete dispatch inventory hold the slot", async t => {
  const f = await fixture(t, 1);
  const ledger = seededPool(f);
  const active = expiredReservation(f, ledger, 1, 0);
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  for (const header of [null, { truncated: true }, { next_cursor: "more" }, { has_more: true }, { events_fetched: 53 }, { events_shown: 0 },
    { events_fetched: undefined }, { events_shown: undefined }, { stated: 13 }, { stated: 15 }, { stated: 0 }, { session_id: "other" }, { run_id: "other" }]) {
    const calls = [];
    const remote = (action, payload) => {
      calls.push(action);
      if (action === "list_runs") return answered(action, payload, runsText([listedRun("cse_r")]));
      if (action === "get_run_log") return header && answered(action, payload, logText("cse_r", ["assistant: only the beginning"], header));
      return f.remote(action, payload);
    };
    await assert.rejects(f.start("partial", { remote }), { code: "CLOUD_ROUTINE_POOL_BUSY" });
    assert.ok(active());
    assert.deepEqual(calls, ["list_runs", "get_run_log"]);
  }
  const dispatch = await fixture(t, 1);
  const other = seededPool(dispatch);
  other.pool[0].unacknowledgedAt = Date.now() - 20 * 60_000;
  writeFileSync(routines.ledgerPath(dispatch.home), JSON.stringify(other));
  await assert.rejects(dispatch.start("partial", { remote: () => ({ data: [], has_more: true }) }), { code: "CLOUD_ROUTINE_POOL_BUSY" });
  assert.deepEqual(dispatch.launches, []);
});

test("ISS-16211 an intervening selector discards the prior claimant's cursor", async t => {
  const f = await fixture(t, 1);
  const ledger = seededPool(f);
  reserve(f, ledger, 1, 0, { status: "started" });
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  const first = routines.poolInspection();
  const other = routines.poolInspection();
  const cursors = [];
  const remote = (action, payload) => {
    if (action !== "list_runs") return f.remote(action, payload);
    cursors.push(payload.cursor ?? "head");
    if (payload.cursor) throw new Error("page unavailable");
    return { data: [], next_cursor: "tail" };
  };
  for (const inspection of [first, other, first]) {
    await assert.rejects(f.start("pending", { remote, inspection }), { code: "CLOUD_ROUTINE_POOL_BUSY" });
  }
  assert.deepEqual(cursors, ["head", "tail", "head", "tail", "head", "tail"]);

  const round = first.round(1);
  const cached = round.read({ slot: 1, id: "r" }, "claim-a", "binding", [], true, [], () => ({ data: [] }));
  assert.equal(cached.complete, true);
  assert.equal(round.read({ slot: 1, id: "r" }, "claim-b", "binding", [], true, [], () => assert.fail("stale claim")), null);
});

test("ISS-16211 a changed intermediate page invalidates the dead reservation's absence proof", async t => {
  const f = await fixture(t, 1);
  const ledger = seededPool(f);
  const active = expiredReservation(f, ledger, 1, 0);
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  const cursors = [];
  let firstLog = true;
  const remote = (action, payload) => {
    if (action === "get_run_log") {
      if (firstLog) { firstLog = false; throw new Error("retry log"); }
      return f.remote(action, payload);
    }
    if (action !== "list_runs") return f.remote(action, payload);
    const page = Number(payload.cursor ?? 1);
    const changed = page === 2 && cursors.includes(2);
    cursors.push(page);
    return { data: [{ id: changed ? "changed" : "r" + page, session_id: "s" + page, status: "completed" }],
      ...(page < 3 ? { next_cursor: String(page + 1) } : {}) };
  };
  const inspection = routines.poolInspection();
  for (let round = 0; round < 2; round++) await assert.rejects(f.start("partial", { remote, inspection }), { code: "CLOUD_ROUTINE_POOL_BUSY" });
  assert.deepEqual(cursors, [1, 2, 3, 3, 2]);
  assert.ok(active());
  assert.deepEqual(f.launches, []);
});

test("ISS-16211 an active run's log cannot prove absence after it completes", async t => {
  const f = await fixture(t, 1);
  const ledger = seededPool(f);
  const active = expiredReservation(f, ledger, 1, 0);
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  const calls = [];
  let ended = false;
  const remote = (action, payload) => {
    if (action === "list_runs") { calls.push(action); return answered(action, payload, runsText([listedRun("r", { worker: ended ? "idle" : "running" })])); }
    if (action === "get_run_log") { calls.push(action); return answered(action, payload, logText("r", launchLines("launch-0"))); }
    return f.remote(action, payload);
  };
  const inspection = routines.poolInspection();
  await assert.rejects(f.start("pending", { remote, inspection }), { code: "CLOUD_ROUTINE_POOL_BUSY" });
  ended = true;
  await f.start("settled", { remote, inspection });
  assert.deepEqual(calls, ["list_runs", "list_runs", "get_run_log"]);
  assert.equal(active().poolTerminal.runId, "r");
});

/** Real provider answers that take `ms` each on a mocked clock. `logs` maps a run to its launch token or its log text. */
function timedReads(t, f, ms, { logs = {}, fail = () => false } = {}) {
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const reads = [];
  const remote = (action, payload) => {
    if (!["list_runs", "get_run_log"].includes(action)) return f.remote(action, payload);
    const id = payload.trigger_id ?? payload.session_id;
    reads.push(id);
    clock += ms;
    if (fail(id)) throw new Error("provider read failed");
    if (action === "list_runs") return answered(action, payload, runsText(f.remoteRoutines.get(id).runs.map(({ session_id: _absent, ...run }) => run)));
    if (!logs[id]) return f.remote(action, payload);
    return answered(action, payload, logs[id].startsWith("HTTP") ? logs[id] : logText(id, launchLines(logs[id])));
  };
  return { reads, remote, clock: () => clock, advance: passed => { clock += passed; } };
}

const endedRuns = (routineId, count) => Array.from({ length: count }, (_, n) =>
  listedRun(`cse_${routineId}_${n}`));

test("ISS-16226 criterion 40: a slot the round never reached reads not checked yet, with the next retry time", async t => {
  const f = await fixture(t, 3);
  const ledger = seededPool(f);
  for (let slot = 1; slot <= 3; slot++) reserve(f, ledger, slot, slot, { status: "started" });
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  const { remote, reads, clock } = timedReads(t, f, 34_000, { fail: id => id !== "routine-3" });
  const lines = [];
  let observed;
  const started = await retryValidationLaunch(inspection => f.start("next", { remote, inspection, report() {} }), {
    timeoutMs: 600_000, report: line => lines.push(line), sleep: async () => { observed ??= clock(); },
  });
  const retryAt = new Date(observed + 30_000).toISOString();
  assert.deepEqual(started.launchRefusals[0].slots, [
    { slot: 1, status: "unresolved", runId: "run-1" },
    { slot: 2, status: "unresolved", runId: "run-2" },
    { slot: 3, status: "not checked yet", runId: "run-3", retryAt },
  ]);
  assert.ok(lines[0].includes(`slot 3 not checked yet, next retry ${retryAt}`), lines[0]);
  assert.equal(started.routineId, "routine-3");
  assert.deepEqual(reads, ["routine-1", "routine-2", "routine-3"]);
});

test("ISS-16226 criterion 40: a slot not reached before the deadline promises no retry", async t => {
  const f = await fixture(t, 3);
  const ledger = seededPool(f);
  for (let slot = 1; slot <= 3; slot++) reserve(f, ledger, slot, slot, { status: "started" });
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  const { remote, advance } = timedReads(t, f, 34_000, { fail: () => true });
  await assert.rejects(retryValidationLaunch(inspection => f.start("next", { remote, inspection, report() {} }), {
    timeoutMs: 95_000, report() {}, sleep: async ms => advance(ms),
  }), error => {
    assert.deepEqual(error.slots[2], { slot: 3, status: "not checked yet", runId: "run-3" });
    assert.doesNotMatch(error.message, /next retry/);
    return true;
  });
});

test("ISS-16226 criterion 41: a finished run frees its slot in the first round, before a slot with a long history", async t => {
  const f = await fixture(t, 2);
  const ledger = seededPool(f);
  expiredReservation(f, ledger, 1, 1);
  f.remoteRoutines.get("routine-1").runs = endedRuns("routine-1", 30);
  reserve(f, ledger, 2, 2, { status: "started" });
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  const { remote, reads } = timedReads(t, f, 6_000);
  assert.equal((await f.start("next", { remote })).routineId, "routine-2");
  assert.deepEqual(reads, ["routine-2"]);
});

test("ISS-16226 criterion 41: slots that need one read cannot starve a long history", async t => {
  const f = await fixture(t, 3);
  const ledger = seededPool(f);
  const active = expiredReservation(f, ledger, 1, 1);
  f.remoteRoutines.get("routine-1").runs = endedRuns("routine-1", 1);
  for (const slot of [2, 3]) reserve(f, ledger, slot, slot, { status: "started" });
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  const { remote, reads } = timedReads(t, f, 30_000, { fail: id => ["routine-2", "routine-3"].includes(id) });
  const inspection = routines.poolInspection();
  await assert.rejects(f.start("next", { remote, inspection }), { code: "CLOUD_ROUTINE_POOL_BUSY" });
  assert.equal((await f.start("next", { remote, inspection })).routineId, "routine-1");
  assert.deepEqual(reads, ["routine-2", "routine-3", "routine-1", "cse_routine-1_0"]);
  assert.equal(active(), null);
});

test("ISS-16226 criterion 42: old reservations whose runs are proved finished clear once and are not read again", async t => {
  const f = await fixture(t, 1);
  const ledger = seededPool(f);
  const held = [1, 2, 3, 4].map(index => expiredReservation(f, ledger, 1, index));
  const runs = endedRuns("routine-1", 30);
  f.remoteRoutines.get("routine-1").runs = runs;
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  const logs = Object.fromEntries([1, 2, 3, 4].map(n => [`cse_routine-1_${n - 1}`, `launch-${n}`]));
  const { remote, reads } = timedReads(t, f, 6_000, { logs });
  const finished = runs.slice(0, 4);
  const first = await f.start("first", { remote });
  assert.deepEqual(reads, ["routine-1", ...finished.map(run => run.id)]);
  assert.deepEqual(held.map(active => active().poolTerminal.runId), finished.map(run => run.id));
  await routines.markRun(f.home, first.runId, "completed", 1000, first.routineId);
  await f.start("later", { remote });
  assert.equal(reads.length, 5);
});

test("ISS-16226 criterion 42: a proven reservation is saved when the round ends early, and a live or unreadable one still holds", async t => {
  const f = await fixture(t, 1);
  const ledger = seededPool(f);
  const [proven, other] = [1, 2].map(index => expiredReservation(f, ledger, 1, index));
  const runs = endedRuns("routine-1", 30);
  f.remoteRoutines.get("routine-1").runs = runs;
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  const { remote } = timedReads(t, f, 20_000, { logs: { "cse_routine-1_0": "launch-1" } });
  await assert.rejects(f.start("next", { remote }), error => {
    assert.deepEqual(error.slots, [{ slot: 1, status: "not checked yet", runId: "launch-2" }]);
    return true;
  });
  assert.equal(proven().poolTerminal.runId, runs[0].id);
  assert.equal(other().poolTerminal, undefined);
  runs[29].worker_status = "running";
  await assert.rejects(f.start("live", { remote }), { code: "CLOUD_ROUTINE_POOL_BUSY" });
  await assert.rejects(f.start("unreadable", { remote: () => { throw new Error("provider unavailable"); } }), { code: "CLOUD_ROUTINE_POOL_BUSY" });
  assert.equal(other().poolTerminal, undefined);
  assert.deepEqual(f.launches, []);
});

test("ISS-16226 criterion 42: a finished launch the ledger never recorded clears in one round behind a long recorded history", async t => {
  const f = await fixture(t, 1);
  const ledger = seededPool(f);
  const active = expiredReservation(f, ledger, 1, 1);
  const runs = endedRuns("routine-1", 30);
  f.remoteRoutines.get("routine-1").runs = runs;
  const lost = runs[27].id;
  for (const { id } of runs) if (id !== lost) {
    ledger.runs.push({ runId: id, sessionId: id, routineId: "routine-1", launchToken: `token-of-${id}`, requestKey: id, startedAt: new Date().toISOString(), status: "completed" });
  }
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  const { remote, reads } = timedReads(t, f, 20_000, { logs: { [lost]: "launch-1" } });
  assert.equal((await f.start("next", { remote })).routineId, "routine-1");
  assert.deepEqual(reads, ["routine-1", lost]);
  assert.equal(active().poolTerminal.runId, lost);
});

test("ISS-16226 criterion 42: only the run's own message names its launch, and a partial log can prove it but not rule it out", async t => {
  const marker = "VIBE_VALIDATION_LAUNCH launch-1";
  const quoted = [`user: Record this line: ${marker}`, `user: ${marker} from a pasted log`, `tool_use Bash: ${marker}`, `tool_result: ${marker} done`,
    `assistant: I will record ${marker}`, `result: success: ${marker}`];
  const f = await fixture(t, 1);
  const ledger = seededPool(f);
  const active = expiredReservation(f, ledger, 1, 1);
  f.remoteRoutines.get("routine-1").runs = endedRuns("routine-1", 2);
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  const [quoting, own] = ["cse_routine-1_0", "cse_routine-1_1"];
  const logs = { [quoting]: logText(quoting, quoted, { next_cursor: "older" }), [own]: logText(own, ["assistant: starting"]) };
  const { remote } = timedReads(t, f, 1_000, { logs });
  await assert.rejects(f.start("held", { remote }), error => {
    assert.deepEqual(error.slots, [{ slot: 1, status: "unresolved", runId: "launch-1" }]);
    return true;
  });
  assert.equal(active().poolTerminal, undefined);
  logs[own] = logText(own, launchLines("launch-1"), { next_cursor: "older" });
  await f.start("next", { remote });
  assert.equal(active().poolTerminal.runId, own);
});

test("ISS-16226 criterion 42: recovery finds a launch in the provider's own answers and holds while a run could still be it", async t => {
  const f = await fixture(t, 1);
  const ledger = seededPool(f);
  expiredReservation(f, ledger, 1, 1);
  const file = path.join(f.home, ".codex", "vibe", "cloud", "validation-queues", "validation-1", "queue.json");
  const entry = JSON.parse(readFileSync(file, "utf8")).active;
  const [first, second] = f.remoteRoutines.get("routine-1").runs = endedRuns("routine-1", 2);
  ledger.runs.push({ runId: first.id, sessionId: first.id, routineId: "routine-1", launchToken: "another", requestKey: "another", status: "completed" });
  const logs = {};
  const { remote, reads } = timedReads(t, f, 1_000, { logs });
  const recover = () => recoverValidationReservation(entry, { ledger, remote });
  assert.equal(recover(), "unknown", "every other run is over and its whole log has no marker");
  assert.deepEqual(reads, ["routine-1", second.id]);
  logs[second.id] = logText(second.id, ["assistant: starting"], { next_cursor: "older" });
  assert.equal(recover(), "unreadable");
  delete logs[second.id];
  second.worker_status = "running";
  assert.equal(recover(), "unreadable");
  second.worker_status = "idle";
  logs[second.id] = "launch-1";
  assert.equal(recover(), "terminal");
  const receipt = JSON.parse(readFileSync(entry.receipt, "utf8"));
  assert.deepEqual([receipt.runId, receipt.sessionId], [second.id, second.id]);
});

/** Save a changed ledger, as an earlier vibe process would have left it. */
const saveLedger = (f, change) => {
  const ledger = routines.readLedger(f.home);
  change(ledger);
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
};

test("ISS-16226 AC-69 without a pool size every run open at once gets a routine, and later runs reuse them", async t => {
  const f = await fixture(t, Infinity);
  const open = [];
  for (let n = 0; n < 9; n++) open.push(await f.start(`run-${n}`));
  assert.equal(new Set(open.map(run => run.routineId)).size, 9);
  // The provider ended these runs, and nothing on this machine marked them finished.
  finishRun(f.providerRun(open[3]));
  finishRun(f.providerRun(open[7]));
  const reused = [await f.start("later-1"), await f.start("later-2")];
  assert.deepEqual(reused.map(run => run.routineId), [open[3].routineId, open[7].routineId]);
  assert.equal(f.remoteRoutines.size, 9);
  assert.equal((await f.start("tenth")).routineId, "routine-10");
});

test("ISS-16226 AC-69 a slot that is not proved in use never causes a new routine", async t => {
  const cases = {
    unresolved: { change: (f, ledger) => reserve(f, ledger, 1, 1, { acknowledged: false }), status: "unresolved" },
    unreadable: { change: (f, ledger) => reserve(f, ledger, 1, 1, { status: "started" }), status: "unresolved", fails: true },
    cooling: { change: (_, ledger) => { ledger.pool[0].retryAfter = Date.now() + 60_000; }, status: "cooling-down" },
    retired: { change: (_, ledger) => { const [row] = ledger.pool.splice(0); ledger.removal.push({ id: row.id, name: routineName(1), reason: "retired", slot: row }); }, status: "removal pending" },
    lost: { change: (_, ledger) => { const [row] = ledger.pool.splice(0); ledger.intents.push({ token: "lost", name: routineName(1), slot: row, requestedAt: new Date().toISOString() }); }, status: "unresolved" },
    crashed: { change: (_, ledger) => { ledger.launchClaims.push({ pid: 0, token: "dead", launching: true, slot: ledger.pool[0], acquiredAt: new Date().toISOString() }); }, status: "unresolved" },
  };
  for (const [name, { change, status, fails }] of Object.entries(cases)) {
    const f = await fixture(t, 1);
    const ledger = seededPool(f);
    change(f, ledger);
    writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
    const remote = (action, input) => {
      if (fails && action === "list_runs") throw new Error("provider read failed");
      return f.remote(action, input);
    };
    const uncapped = { remote, pool: { ...f.pool, size: Infinity }, report() {} };
    await assert.rejects(f.start("held", uncapped), error => {
      assert.deepEqual(error.slots?.map(slot => slot.status), [status], name);
      assert.match(error.message, /Repeat the same request to check again.*CLOUD_CLAUDE_ROUTINE_POOL_SIZE/, name);
      return true;
    }, name);
    assert.equal(f.remoteRoutines.size, 1, `${name} created no routine`);
    // An explicit size still lets vibe add routines up to that number.
    assert.equal((await f.start("sized", { ...uncapped, pool: { ...f.pool, size: 2 } })).slot, 2, name);
  }
});

test("ISS-16226 AC-69 a slow provider can still prove many routines in use", async t => {
  const f = await fixture(t, 6);
  const ledger = seededPool(f);
  for (let slot = 1; slot <= 6; slot++) {
    reserve(f, ledger, slot, slot, { status: "started" });
    f.remoteRoutines.get(`routine-${slot}`).runs[0].status = "running";
  }
  writeFileSync(routines.ledgerPath(f.home), JSON.stringify(ledger));
  const { remote, reads } = timedReads(t, f, 24_000);
  const run = await f.start("seventh", { remote, waitMs: 600_000, pool: { ...f.pool, size: Infinity }, report() {} });
  assert.equal(run.slot, 7);
  assert.equal(reads.length, 6);
});

test("ISS-16226 AC-69 a launch waits for a peer that is still checking the only routine", async t => {
  const f = await fixture(t, Infinity);
  const first = await f.start("first");
  finishRun(f.providerRun(first));
  saveLedger(f, ledger => ledger.launchClaims.push({ pid: process.pid, token: "peer", launching: false, slot: ledger.pool[0], acquiredAt: new Date().toISOString() }));
  const waiting = f.start("waiting", { waitMs: 10_000 });
  setTimeout(() => saveLedger(f, ledger => { ledger.launchClaims = ledger.launchClaims.filter(({ token }) => token !== "peer"); }), 250);
  assert.equal((await waiting).routineId, first.routineId);
  assert.equal(f.remoteRoutines.size, 1);
});

test("ISS-16226 AC-69 an abandoned routine is reused after its run ends, and only while no removal run holds it", async t => {
  const f = await fixture(t, Infinity);
  const abandoned = await f.start("abandoned");
  await routines.markRun(f.home, abandoned.runId, "abandoned", 1000, abandoned.routineId);
  const sweep = executor => routines.sweepRemovals({ home: f.home, pool: f.pool, environment, remote: f.remote,
    account: () => identity.accountUuid, stderr: () => {}, executor });
  let checked = false;
  await sweep(async () => {
    await assert.rejects(f.start("during", { report() {} }), error => {
      assert.deepEqual(error.slots.map(slot => slot.status), ["removal pending"]);
      return true;
    });
    let second = 0;
    await sweep(() => { second += 1; });
    assert.equal(second, 0, "a second sweep leaves the routine to the first removal run");
    checked = true;
    throw new Error("browser unavailable");
  });
  assert.equal(checked, true);
  // Its run is still open, so the next one needs its own routine.
  assert.equal((await f.start("beside")).routineId, "routine-2");
  finishRun(f.providerRun(abandoned));
  assert.equal((await f.start("after")).routineId, abandoned.routineId);
  assert.equal(f.remoteRoutines.size, 2);
  assert.equal(routines.pendingCount(routines.readLedger(f.home)), 0);
});
