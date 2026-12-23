import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { stopOwnedPid } from '../../../hooks/kill-guard.mjs';
import { scheduleWorkerCheck, workerCheckHeartbeat, workerCheckLoopPid, workerCheckSeconds, workerCheckHandoff, WORKER_CHECK_RELEASE } from './worker-check-schedule.mjs';

const NOW = Date.parse('2026-11-30T12:00:00Z');

/** A program dir inside a fresh fleet home, with optional home config.env text. */
function program(t, config = '') {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'worker-check-schedule-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'programs', 'p1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(home, 'current'), 'p1\n');
  if (config) writeFileSync(path.join(home, 'config.env'), config);
  return dir;
}

const beat = (dir, secondsAgo, intervalSeconds = 900) =>
  writeFileSync(path.join(dir, 'worker-check.json'), JSON.stringify({ at: new Date(NOW - secondsAgo * 1000).toISOString(), pid: 4242, intervalSeconds }));

test('AC-20 a program with no heartbeat is flagged WORKER-CHECK-MISSING with how to re-create the schedule', (t) => {
  const dir = program(t);
  const state = workerCheckHeartbeat(dir, NOW);
  assert.equal(state.ok, false);
  assert.equal(state.line, 'WORKER-CHECK-MISSING(no heartbeat): the recurring worker check is not running; re-create the schedule: run fleet-home.mjs resume in the orchestrator chat, which starts it again');
});

test('AC-20 a heartbeat older than two intervals is flagged; one at two intervals is not', (t) => {
  const dir = program(t);
  beat(dir, 2 * 900 + 1);
  assert.equal(workerCheckHeartbeat(dir, NOW).ok, false);
  assert.match(workerCheckHeartbeat(dir, NOW).line, /^WORKER-CHECK-MISSING\(stale heartbeat\): /);
  beat(dir, 2 * 900);
  assert.deepEqual(workerCheckHeartbeat(dir, NOW), { ok: true, why: null, line: 'WORKER-CHECK ok' });
  // The interval is the one the heartbeat recorded: a 60-second loop is stale after 121 seconds.
  beat(dir, 121, 60);
  assert.match(workerCheckHeartbeat(dir, NOW).line, /stale heartbeat/);
});

test('AC-20 a fresh heartbeat is not flagged, and an unreadable one is', (t) => {
  const dir = program(t);
  beat(dir, 30);
  assert.equal(workerCheckHeartbeat(dir, NOW).ok, true);
  writeFileSync(path.join(dir, 'worker-check.json'), '{"at": "not a time"');
  assert.match(workerCheckHeartbeat(dir, NOW).line, /^WORKER-CHECK-MISSING\(unreadable heartbeat\)/);
  writeFileSync(path.join(dir, 'worker-check.json'), JSON.stringify({ at: new Date(NOW).toISOString() }));
  assert.match(workerCheckHeartbeat(dir, NOW).line, /^WORKER-CHECK-MISSING\(unreadable heartbeat\)/);
});

test('AC-18 the check runs every 15 minutes by default, and WORKER_CHECK_SECONDS in config.env changes it', (t) => {
  assert.equal(workerCheckSeconds(program(t)), 900);
  assert.equal(workerCheckSeconds(program(t, 'WORKER_CHECK_SECONDS=300\n')), 300);
  assert.equal(workerCheckSeconds(program(t, 'WORKER_CHECK_SECONDS=0\n')), 900);
  assert.equal(workerCheckSeconds(program(t, 'WORKER_CHECK_SECONDS=soon\n')), 900);
});

test('AC-18 scheduling starts the loop once and leaves a live loop alone', (t) => {
  const dir = program(t);
  const started = [];
  const spawnLoop = (target) => { started.push(target); return 5151; };
  assert.equal(scheduleWorkerCheck(dir, { spawnLoop }),
    'WORKER-CHECK-SCHEDULED 5151 every 15m: it runs until this program is closed; its findings arrive as events/worker-check.md, which the watcher reports');
  assert.deepEqual(started, [dir]);
  writeFileSync(path.join(dir, 'worker-check.lock'), JSON.stringify({ pid: 5151, identity: 'start and command', release: WORKER_CHECK_RELEASE }));
  const status = (pid, identity) => (pid === 5151 && identity === 'start and command' ? 'live' : 'dead');
  assert.equal(scheduleWorkerCheck(dir, { spawnLoop, status }), 'WORKER-CHECK-LIVE 5151: the recurring worker check already runs for this program every 15m');
  assert.deepEqual(started, [dir], 'a live loop is not started again');
  // A lock whose identity cannot be read is treated as live, so two loops never run.
  assert.match(scheduleWorkerCheck(dir, { spawnLoop, status: () => 'unknown' }), /lock identity could not be verified.*owning session/);
  assert.match(scheduleWorkerCheck(dir, { spawnLoop, status: () => 'dead', startOf: () => null }), /^WORKER-CHECK-SCHEDULED 5151/);
  assert.deepEqual(started, [dir, dir], 'a dead loop is replaced');
});

test('AC-18 scheduling refuses a program dir that does not exist', () => {
  assert.throws(() => scheduleWorkerCheck(path.join(os.tmpdir(), 'no-such-program-dir-for-worker-check'), { spawnLoop: () => 1 }), /no program dir/);
});

test('AC-19 a fresh heartbeat whose pass failed is WORKER-CHECK-FAILING with the reason on one line; a stale one is missing', (t) => {
  const dir = program(t);
  const failed = (secondsAgo, lastError) => writeFileSync(path.join(dir, 'worker-check.json'), JSON.stringify({ at: new Date(NOW - secondsAgo * 1000).toISOString(), pid: 4242, intervalSeconds: 900, lastError }));
  failed(30, 'board.json is unreadable:\n  Unexpected end');
  assert.deepEqual(workerCheckHeartbeat(dir, NOW), { ok: false, why: 'failing', line: 'WORKER-CHECK-FAILING(board.json is unreadable: Unexpected end): the last worker check pass failed and its earlier findings stand; fix the cause, then run worker-check.mjs run <orchDir>' });
  failed(30, null);
  assert.equal(workerCheckHeartbeat(dir, NOW).ok, true);
  failed(2 * 900 + 1, 'board.json is unreadable');
  assert.match(workerCheckHeartbeat(dir, NOW).line, /^WORKER-CHECK-MISSING\(stale heartbeat\)/);
});

test('AC-18 the schedule reads only the loop\'s birth time, never a command line, and a lock in the old form still reads', (t) => {
  const dir = program(t);
  const before = process.env.PATH;
  t.after(() => { process.env.PATH = before; });
  const calls = path.join(dir, 'ps-calls');
  writeFileSync(path.join(dir, 'ps'), `#!/bin/sh\necho "$*" >> '${calls}'\necho 'Mon Nov 30 12:00:00 2026'\n`, { mode: 0o755 });
  process.env.PATH = `${dir}:${before}`;
  const lock = (identity) => writeFileSync(path.join(dir, 'worker-check.lock'), JSON.stringify({ pid: process.pid, identity }));
  const spawnLoop = () => 5151;
  for (const identity of ['Mon Nov 30 12:00:00 2026', 'Mon Nov 30 12:00:00 2026 node worker-check.mjs loop']) {
    lock(identity);
    assert.equal(workerCheckLoopPid(dir), process.pid, identity);
    assert.match(scheduleWorkerCheck(dir, { spawnLoop }), /^WORKER-CHECK-LIVE /);
  }
  lock('Mon Nov 30 11:00:00 2026 node worker-check.mjs loop');
  assert.equal(workerCheckLoopPid(dir), null, 'a reused pid is not the loop');
  assert.match(scheduleWorkerCheck(dir, { spawnLoop }), /lock identity could not be verified/);
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'worker-check.lock'))).identity, 'Mon Nov 30 11:00:00 2026 node worker-check.mjs loop');
  assert.match(readFileSync(calls, 'utf8'), /lstart=/);
  assert.doesNotMatch(readFileSync(calls, 'utf8'), /command|args/);
});


test('a stale verified loop receives a single handoff tied to its lock identity', (t) => {
  const dir = program(t);
  const token = 'af1267ef-1b29-439e-903e-12c064e3c57c';
  const lock = { pid: 5151, identity: 'start', release: '1.0.0', token };
  writeFileSync(path.join(dir, 'worker-check.lock'), JSON.stringify(lock));
  const started = [];
  const schedule = () => scheduleWorkerCheck(dir, { status: () => 'live', spawnLoop(target, _env, predecessor) {
    started.push([target, predecessor]);
    writeFileSync(workerCheckHandoff(target, predecessor), JSON.stringify({ release: WORKER_CHECK_RELEASE })); // as the started loop does
    return 6161;
  } });
  assert.match(schedule(), /WORKER-CHECK-REPLACING 5151: 6161 takes over/);
  assert.match(schedule(), /replacement waits for the current pass/);
  assert.deepEqual(started, [[dir, token]]);
  assert.deepEqual(JSON.parse(readFileSync(workerCheckHandoff(dir, token))), { release: WORKER_CHECK_RELEASE });
});

function legacyHolder(t) {
  const dir = program(t);
  const started = 'Mon Nov 30 11:45:00 2026';
  const holder = { pid: 404242, identity: started, at: new Date(NOW - 900_000).toISOString() };
  const lock = path.join(dir, 'worker-check.lock');
  writeFileSync(lock, JSON.stringify(holder));
  writeFileSync(path.join(dir, 'worker-check.json'), JSON.stringify({
    pid: holder.pid, passes: 1, at: new Date(NOW - 300_000).toISOString(), intervalSeconds: 900,
  }));
  return { dir, started, holder, lock };
}

test('the first upgrade retires a verified legacy holder at the idle boundary and leaves one current loop', (t) => {
  const { dir, started, holder, lock } = legacyHolder(t);
  writeFileSync(path.join(dir, 'plugin-version.json'), JSON.stringify({ loadedSkill: { version: '1.1.172' } }));
  const current = { pid: 404243, identity: 'new start', release: WORKER_CHECK_RELEASE };
  const alive = new Map([[holder.pid, started]]);
  const calls = [];
  const startOf = pid => alive.get(pid) ?? null;
  const options = { startOf, now: () => NOW, wait: () => {},
    status: (pid, identity) => startOf(pid) === identity ? 'live' : 'dead',
    idle: pid => pid === holder.pid,
    stop: (pid, ownership) => stopOwnedPid(pid, { ...ownership, signal(found, name) {
      calls.push([found, name]);
      alive.delete(found);
      rmSync(lock);
    } }),
    spawnLoop() {
      assert.equal(alive.size, 0);
      alive.set(current.pid, current.identity);
      writeFileSync(lock, JSON.stringify(current));
      return current.pid;
    },
  };
  assert.match(scheduleWorkerCheck(dir, options), /WORKER-CHECK-REPLACED .*legacy 1\.1\.172 loop exited between passes/);
  assert.match(scheduleWorkerCheck(dir, options), /already runs for this program/);
  assert.deepEqual(calls, [[holder.pid, 'SIGTERM']]);
  assert.deepEqual([...alive.keys()], [current.pid]);
  assert.deepEqual(JSON.parse(readFileSync(lock, 'utf8')), current);
});

test('a legacy loop warns which witness is missing and never signals or starts another loop', (t) => {
  const { dir, started, holder, lock } = legacyHolder(t);
  const options = { startOf: () => started, now: () => NOW, status: () => 'live', idle: () => false,
    stop: () => assert.fail('unverified holder must not be stopped'),
    spawnLoop: () => assert.fail('the old holder is still alive'),
  };
  assert.match(scheduleWorkerCheck(dir, options), /stale release could not be verified/);
  writeFileSync(path.join(dir, 'plugin-version.json'), JSON.stringify({ loadedSkill: { version: WORKER_CHECK_RELEASE } }));
  writeFileSync(path.join(dir, 'worker-check-schedule.json'), JSON.stringify({ ...holder,
    script: '/fixture/plugins/cache/market/vibe/1.1.171/skills/fleet-orchestrator/scripts/worker-check.mjs',
  }));
  assert.match(scheduleWorkerCheck(dir, options), /pass boundary could not be verified/);
  assert.deepEqual(JSON.parse(readFileSync(lock, 'utf8')), holder);
});
