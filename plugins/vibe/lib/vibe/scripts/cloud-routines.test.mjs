import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ledgerPath, NO_EXECUTOR, readLedger, recordEnvironmentPin, routineLockDir, ROUTINE_NAME, runOnStanding, sweepRemovals } from "./cloud-routines.mjs";
import { retryValidationLaunch } from "./cloud-worker.mjs";
import { release, tryAcquire } from "./e2e-lock.mjs";

function fixtureHome(t) {
  const home = mkdtempSync(path.join(tmpdir(), "cloud-routines-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test('ISS-14874 ROUTINE-5 a settled intent a complete routine list does not show is dropped in one sweep; a young or partly listed one is kept', async (t) => {
  const home = fixtureHome(t);
  const now = Date.parse('2026-11-30T23:40:00.000Z');
  const intent = (token, requestedAt) => ({ token, name: ROUTINE_NAME, requestedAt, pid: 999999 });
  const seed = readLedger(home);
  seed.intents.push(intent('settled', '2026-11-30T23:18:33.191Z'), intent('young', '2026-11-30T23:39:30.000Z'));
  mkdirSync(path.dirname(ledgerPath(home)), { recursive: true });
  writeFileSync(ledgerPath(home), JSON.stringify(seed));
  const page = (fields) => (action) => {
    if (action === 'list') return { data: [{ id: 'trig_unrelated', name: ROUTINE_NAME, job_config: { ccr: { events: [{ data: { message: { content: 'VIBE_ROUTINE_TOKEN other' } } }] } } }], ...fields };
    throw new Error(`unexpected ${action}`);
  };
  await sweepRemovals({ home, remote: page({ has_more: true, next_cursor: 'c' }), executor: NO_EXECUTOR, now: () => now, stderr: () => {} });
  assert.deepEqual(readLedger(home).intents.map(({ token, lookups }) => [token, lookups]), [['settled', 1], ['young', 1]], 'a partial list proves nothing');
  await sweepRemovals({ home, remote: page({ has_more: false }), executor: NO_EXECUTOR, now: () => now, stderr: () => {} });
  assert.deepEqual(readLedger(home).intents.map(({ token, lookups }) => [token, lookups]), [['young', 2]],
    'the whole list without its token drops the settled intent; one whose create could still be finishing is kept');
  assert.equal(readLedger(home).standing, null);
  assert.deepEqual(readLedger(home).removal, []);
});

const identity = { accountUuid: "8df1cce1-cdf0-4055-a4a3-6bf28f9ba361", email: "writer@example.invalid" };
const environment = { id: "env_Test" };

async function seedRunningSlot(t) {
  const home = fixtureHome(t);
  await recordEnvironmentPin({ home, environmentId: environment.id, accountUuid: identity.accountUuid });
  const ledger = readLedger(home);
  ledger.pool.push({ ...identity, environmentId: environment.id, id: "routine-1", slot: 1, connectors: [] });
  ledger.runs.push({ routineId: "routine-1", runId: "run-long", status: "started" });
  writeFileSync(ledgerPath(home), JSON.stringify(ledger));
  return home;
}

function launchOptions(home, size) {
  return { home, environment, pool: { ...identity, size }, ccr: { environment_id: environment.id },
    brief: "Validate the pinned checkout", waitMs: 0 };
}

test("a second process launches while a provider slot check is blocked", async (t) => {
  const home = await seedRunningSlot(t);
  const settings = launchOptions(home, 2);
  const child = `
    import { runOnStanding } from ${JSON.stringify(new URL("./cloud-routines.mjs", import.meta.url).href)};
    const result = await runOnStanding({
      ...${JSON.stringify(settings)}, account: () => (${JSON.stringify(identity)}),
      remote(action) {
        if (action === "create" || action === "update") return { trigger: { id: "routine-2", mcp_connections: [] } };
        if (action === "run") return { run_id: "run-peer" };
        throw new Error("unexpected peer action: " + action);
      },
    });
    process.stdout.write(JSON.stringify(result));
  `;
  let peer;
  let peerError;
  const options = {
    ...launchOptions(home, 1), account: () => identity,
    remote(action, input) {
      if (action === "list_runs" && input.trigger_id === "routine-1") {
        try {
          // The first provider check stays on the stack until the second process has tried to launch.
          peer = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", child],
            { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] }));
        } catch (error) { peerError = error; }
        return { data: [{ id: "run-long", status: "active", worker_status: "busy" }], has_more: false };
      }
      if (action === "list_runs") return { data: [{ id: "run-peer", status: "active", worker_status: "busy" }], has_more: false };
      throw new Error("unexpected first action: " + action);
    },
  };
  await assert.rejects(runOnStanding(options), error => {
    assert.ifError(peerError);
    assert.equal(error.code, "CLOUD_ROUTINE_POOL_BUSY");
    return true;
  });
  assert.equal(peer?.routineId, "routine-2");
  assert.deepEqual(readLedger(home).runs.map(run => run.runId), ["run-long", "run-peer"]);
  assert.deepEqual(readLedger(home).launchClaims, []);
});

for (const program of ["fleet-a", null]) {
  test(`standing validation records the program on its claim and run (${program ?? "no holder"})`, async (t) => {
    const home = await seedRunningSlot(t);
    let prepared = false;
    const run = await runOnStanding({
      ...launchOptions(home, 2), account: () => identity,
      ...(program ? { holder: { program } } : {}),
      beforeRun(launch) {
        assert.equal(launch.program, program);
        assert.equal(launch.routineId, "routine-2");
        const [claim] = readLedger(home).launchClaims;
        assert.equal(claim.program, program);
        assert.equal(claim.slot.slot, 2);
        prepared = true;
      },
      remote(action, input) {
        if (action === "list_runs" && input.trigger_id === "routine-1") {
          return { data: [{ id: "run-long", status: "active", worker_status: "busy" }], has_more: false };
        }
        if (action === "create" || action === "update") return { trigger: { id: "routine-2", mcp_connections: [] } };
        assert.equal(action, "run");
        assert.equal(prepared, true, "the launch claim is recorded before the provider starts the run");
        return { run_id: "run-new" };
      },
    });
    assert.equal(run.slot, 2);
    assert.equal(readLedger(home).runs.find(row => row.runId === run.runId)?.program, program);
    assert.deepEqual(readLedger(home).launchClaims, []);
  });
}

test("a launcher waiting for admission leaves the routine ledger lock free for its peer", async (t) => {
  const home = fixtureHome(t);
  await recordEnvironmentPin({ home, environmentId: environment.id, accountUuid: identity.accountUuid });
  const admission = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const submitted = [];
  let firstEnded = false;
  const launch = (runId, options = {}) => runOnStanding({
    ...launchOptions(home, 1), account: () => identity, ...options,
    remote(action) {
      if (action === "create" || action === "update") return { trigger: { id: "routine-1", mcp_connections: [] } };
      if (action === "list_runs") {
        return { data: [{ id: "run-first", status: firstEnded ? "completed" : "running" }], has_more: false };
      }
      assert.equal(action, "run");
      submitted.push(runId);
      return { run_id: runId };
    },
  });
  const first = launch("run-first", {
    async beforeRun() {
      admission.resolve();
      await resume.promise;
    },
  });
  const firstFinished = first.then(() => assert.fail("the first launch must wait for admission"));
  let clock = 0;
  let waits = 0;
  try {
    await Promise.race([admission.promise, firstFinished]);
    const peer = await retryValidationLaunch(() => launch("run-peer"), {
      timeoutMs: 60_000, now: () => clock,
      report(line) { assert.match(line, /CLOUD_ROUTINE_POOL_BUSY.*slot 1 launching/); },
      async sleep(ms) {
        assert.equal(++waits, 1);
        assert.deepEqual(submitted, [], "the peer found the slot claimed while the first launch waited");
        resume.resolve();
        assert.equal((await first).runId, "run-first", "the first launch can write the ledger during the peer's pool wait");
        firstEnded = true;
        clock += ms;
      },
    });
    assert.equal(waits, 1);
    assert.equal(peer.runId, "run-peer");
    assert.deepEqual(submitted, ["run-first", "run-peer"]);
  } finally {
    resume.resolve();
    await first;
  }
});

test("a long run leaves other slots usable and a full pool names its run", async (t) => {
  const home = await seedRunningSlot(t);
  const calls = [];
  const remote = (action) => {
    calls.push(action);
    assert.equal(action, "list_runs");
    return { data: [{ id: "run-long", status: "active", worker_status: "busy" }], has_more: false };
  };
  await assert.rejects(runOnStanding({ ...launchOptions(home, 1), account: () => identity, remote }), error => {
    assert.equal(error.code, "CLOUD_ROUTINE_POOL_BUSY");
    assert.deepEqual(error.slots, [{ slot: 1, status: "occupied", runId: "run-long" }]);
    assert.match(error.message, /pool full.*slot 1 occupied \(run run-long\)/);
    assert.match(error.message, /CLOUD_CLAUDE_ROUTINE_POOL_SIZE.*VIBE_CLOUD_CLAUDE_ROUTINE_POOL_SIZE/);
    return true;
  });
  assert.deepEqual(calls, ["list_runs"]);
});

test("the first slot claim migrates the ledger and fences legacy readers before the provider update", async (t) => {
  const home = await seedRunningSlot(t);
  const file = ledgerPath(home);
  const previous = { ...readLedger(home), schema: "vibe.cloud-routines/1" };
  delete previous.launchClaims;
  writeFileSync(file, JSON.stringify(previous));
  const readLegacyLedger = () => {
    const ledger = JSON.parse(readFileSync(file, "utf8"));
    if (ledger.schema !== "vibe.cloud-routines/1") throw new Error("unsupported legacy ledger schema");
    return ledger;
  };
  assert.equal(readLegacyLedger().pool[0].id, "routine-1");
  const updated = await runOnStanding({
    ...launchOptions(home, 1), account: () => identity,
    remote(action) {
      if (action === "list_runs") return { data: [{ id: "run-long", status: "completed" }], has_more: false };
      if (action === "update") {
        assert.throws(readLegacyLedger, /unsupported legacy ledger schema/);
        const ledger = JSON.parse(readFileSync(file, "utf8"));
        assert.equal(ledger.schema, "vibe.cloud-routines/2");
        assert.equal(ledger.launchClaims[0].slot.slot, 1);
        assert.deepEqual(ledger.environmentPin, previous.environmentPin);
        return { trigger: { mcp_connections: [] } };
      }
      assert.equal(action, "run");
      return { run_id: "run-migrated" };
    },
  });
  assert.equal(updated.routineId, "routine-1");
  assert.deepEqual(readLedger(home).runs.map(run => run.runId), ["run-long", "run-migrated"]);
});

test("the watcher prints the held lock on each pass from three minutes until release", (t) => {
  const home = fixtureHome(t);
  const time = Date.parse("2026-12-21T18:26:00.000Z");
  const acquiredAt = new Date(time).toISOString();
  const owner = { pid: process.pid, token: "watch-test", program: "fleet-a", writer: "writer-a", ticket: "ISS-16211", acquiredAt };
  const dir = routineLockDir(home);
  assert.equal(tryAcquire(dir, owner).acquired, true);
  const watcher = fileURLToPath(new URL("../../../skills/codex-fleet-monitor/scripts/watcher.mjs", import.meta.url));
  const pass = age => execFileSync(process.execPath, [watcher, home, "--cloud-lock", "--now", new Date(time + age).toISOString()],
    { env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 10_000 });
  assert.equal(pass(179_999), "");
  const line = `CLOUD-LOCK-HELD program=fleet-a writer=writer-a ticket=ISS-16211 pid=${process.pid} acquiredAt=${acquiredAt}`;
  assert.equal(pass(180_000), line + " held=180s\n");
  assert.equal(pass(181_000), line + " held=181s\n");
  release(dir, owner);
  assert.equal(pass(182_000), "");
});
