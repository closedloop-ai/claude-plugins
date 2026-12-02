import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { stopOwnedSlotProcess } from './slot-stop.mjs';

// The witnesses slot-lock.sh recorded at acquisition.
function slotRoot(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'slot-stop-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const recordedAt = new Date('2026-11-30T19:00:00Z');
  const slot = (name, pid, owner, admission) => {
    const dir = path.join(root, name);
    mkdirSync(dir);
    writeFileSync(path.join(dir, 'pid'), `${pid}\n`);
    if (owner) writeFileSync(path.join(dir, 'owner'), `${owner} pid ${pid} since 2026-11-30 13:00\n`);
    if (admission) writeFileSync(path.join(dir, 'admission.json'), JSON.stringify(admission));
    writeFileSync(path.join(dir, 'process-start'), startedBefore(recordedAt)());
    return dir;
  };
  return { root, slot, recordedAt };
}

// The process started a second before it wrote its slot record, as slot-lock.sh does.
const startedBefore = (at) => () => new Date(at.getTime() - 1000).toString();

test('an owned orphan named by this host slot record with the caller owner is stopped', (t) => {
  const f = slotRoot(t);
  f.slot('heavy-1.lock', 4242, 'w1');
  f.slot('heavy-2.lock', 5151, null, { pid: 5151, name: 'w2' });
  const signals = [];
  const signal = (pid, name) => signals.push([pid, name]);
  assert.deepEqual(stopOwnedSlotProcess(4242, 'w1', { root: f.root, startOf: startedBefore(f.recordedAt), signal }),
    { stopped: 4242, slot: 'heavy-1.lock' });
  assert.deepEqual(stopOwnedSlotProcess(5151, 'w2', { root: f.root, startOf: startedBefore(f.recordedAt), signal }),
    { stopped: 5151, slot: 'heavy-2.lock' });
  assert.deepEqual(signals, [[4242, 'SIGTERM'], [5151, 'SIGTERM']]);
});

test('a foreign pid, another owner, a reused or dead pid, a linked record and pid 1 are refused without a signal', (t) => {
  const f = slotRoot(t);
  f.slot('heavy-1.lock', 4242, 'w1');
  const linked = path.join(f.root, 'outside');
  mkdirSync(linked);
  writeFileSync(path.join(linked, 'pid'), '6363\n');
  writeFileSync(path.join(linked, 'owner'), 'w1 pid 6363 since 2026-11-30 13:00\n');
  symlinkSync(linked, path.join(f.root, 'heavy-3.lock'));
  const signals = [];
  const stop = (pid, owner, startOf = startedBefore(f.recordedAt)) => () =>
    stopOwnedSlotProcess(pid, owner, { root: f.root, startOf, signal: (...args) => signals.push(args) });
  assert.throws(stop(9999, 'w1'), /no slot record on this host names pid 9999/);
  assert.throws(stop(4242, 'w2'), /names pid 4242 with another owner/);
  assert.throws(stop(4242, 'w1', () => new Date(f.recordedAt.getTime() + 1_000).toString()), /does not match its slot's process birth witness/);
  assert.throws(stop(4242, 'w1', () => null), /pid 4242 is not running/);
  assert.throws(stop(6363, 'w1'), /no slot record on this host names pid 6363/);
  rmSync(path.join(f.root, 'heavy-1.lock', 'process-start'));
  assert.throws(stop(4242, 'w1'), /has no process birth witness/);
  assert.throws(stop(1, 'w1'), /whole number above 1/);
  assert.throws(stop(-1, 'w1'), /whole number above 1/);
  assert.throws(stop(4242, ''), /owner label is malformed/);
  assert.deepEqual(signals, []);
});
