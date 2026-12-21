import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gapFixture } from '../../codex-fleet-monitor/scripts/test-support.mjs';
import { SNAPSHOT, snapshotFixture } from '../../codex-fleet-monitor/scripts/snapshot-test-fixture.mjs';
import { fixture, remoteConfig, TIMEOUT, waitFor } from './fleet-test-support.mjs';

const SLOT_RUN = fileURLToPath(new URL('./slot-run.mjs', import.meta.url));

function setup(t) {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const shim = join(f.root, 'bin', 'node');
  writeFileSync(shim, readFileSync(shim, 'utf8').replace('#!/usr/bin/env bash\n',
    `#!/usr/bin/env bash\nif [[ "$1" == *slot-run.mjs ]]; then exec ${JSON.stringify(process.execPath)} "$@"; fi\n`));
  const work = join(f.root, 'target work');
  mkdirSync(work);
  return { ...f, work, lock: join(f.root, 'locks', 'heavy-1.lock') };
}

function start(f, host, ...payload) {
  const start = f.run([host, 'slot', 'heavy', 'writer', f.work, '--detach', ...payload], { SLOT_LOCK_POLL_SECONDS: '1' });
  assert.equal(start.status, 0, start.stdout + start.stderr);
  const id = start.stdout.trim();
  assert.match(id, /^[a-f0-9-]{36}$/);
  return id;
}

function poll(f, host, id) {
  const peek = f.run([host, 'slot-status', id]);
  assert.equal(peek.status, 0, peek.stdout + peek.stderr);
  const [json, holder] = peek.stdout.trimEnd().split('\n');
  return { ...JSON.parse(json), holder };
}

test('a failed SSH poll leaves the detached remote run and heavy slot running', TIMEOUT, async (t) => {
  const f = setup(t);
  const release = join(f.root, 'release');
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root, 'REMOTE_HEAVY_SLOTS=1\n'));
  const ssh = join(f.root, 'bin', 'ssh');
  writeFileSync(ssh, readFileSync(ssh, 'utf8').replace('#!/usr/bin/env bash\n',
    '#!/usr/bin/env bash\nif [ "${DROP_TEST_POLL:-}" = 1 ]; then exit 255; fi\n'));
  const id = start(f, 'remote', 'sh', '-c', 'echo started; for n in $(seq 1 150); do [ ! -e "$1" ] || break; sleep 0.1; done; echo finished; exit 7', 'run', release);
  try {
    await waitFor(() => {
      const state = poll(f, 'remote', id);
      assert.notEqual(state.status, 'finished', state.logTail);
      return /^started$/m.test(state.logTail);
    }, 5000);
    assert.equal(f.run(['remote', 'slot-status', id], { DROP_TEST_POLL: '1' }).status, 255);
    assert.match(poll(f, 'remote', id).holder, /^writer pid /);
    assert.equal(existsSync(f.lock), true);
  } finally {
    writeFileSync(release, '');
  }
  await waitFor(() => poll(f, 'remote', id).status === 'finished', 5000);
  const finished = poll(f, 'remote', id);
  assert.equal(finished.exitCode, 7);
  assert.match(finished.logTail, /started[\s\S]*finished/);
  assert.equal(existsSync(f.lock), false);
});

test('local heavy admission waits outside the calling turn and runs after the load drops', TIMEOUT, async (t) => {
  const f = setup(t);
  const load = join(f.root, 'load');
  writeFileSync(load, '40');
  writeFileSync(join(f.root, 'bin', 'cut'), `#!/bin/sh\ncat "${load}"\n`);
  writeFileSync(join(f.root, 'bin', 'sysctl'), `#!/bin/sh\nprintf '{ %s 0 0 }\\n' "$(cat "${load}")"\n`);
  const id = start(f, 'local', 'printf', 'admitted');
  try {
    await waitFor(() => poll(f, 'local', id).logTail.includes('hard ceiling'), 5000);
    assert.equal(poll(f, 'local', id).status, 'running');
    assert.equal(poll(f, 'local', id).payload, undefined, 'no payload has started while admission waits');
    assert.equal(existsSync(f.lock), false);
  } finally {
    writeFileSync(load, '0');
  }
  await waitFor(() => poll(f, 'local', id).status === 'finished', 5000);
  const finished = poll(f, 'local', id);
  assert.equal(finished.exitCode, 0, finished.logTail);
  assert.match(finished.logTail, /admitted/);
  assert.equal(finished.payload.exitCode, 0);
  assert.ok(Date.parse(finished.payload.startedAt) <= Date.parse(finished.payload.endedAt), JSON.stringify(finished.payload));
  assert.equal(existsSync(f.lock), false);
});

test('an exclusive heavy run fences the host, and slot-status takes a short run-id prefix', TIMEOUT, async (t) => {
  const f = setup(t);
  const release = join(f.root, 'release');
  const fence = join(f.root, 'locks', 'heavy-capture.fence');
  const id = start(f, 'local', '--exclusive', 'sh', '-c', 'echo timing; for n in $(seq 1 150); do [ ! -e "$1" ] || break; sleep 0.1; done', 'run', release);
  try {
    await waitFor(() => /^timing$/m.test(poll(f, 'local', id.slice(0, 8)).logTail), 5000);
    assert.equal(existsSync(fence), true, 'the exclusive run publishes the capture fence');
    assert.equal(poll(f, 'local', id.slice(0, 8)).id, id);
  } finally {
    writeFileSync(release, '');
  }
  await waitFor(() => poll(f, 'local', id).status === 'finished', 5000);
  assert.equal(existsSync(fence), false, 'the fence is lifted when the run ends');
  assert.equal(f.run(['local', 'slot', 'printing', 'writer', f.work, '--exclusive', 'true']).status, 2, '--exclusive is heavy only');
});

test('slot-status records the other heavy holders seen while the run holds its slot', TIMEOUT, async (t) => {
  const f = setup(t);
  writeFileSync(join(f.orch, 'config.env'), 'HEAVY_SLOTS=2\n');
  const release = join(f.root, 'release');
  const id = start(f, 'local', 'sh', '-c', 'echo running; for n in $(seq 1 150); do [ ! -e "$1" ] || break; sleep 0.1; done', 'run', release);
  const other = join(f.root, 'locks', 'heavy-2.lock');
  try {
    await waitFor(() => /^running$/m.test(poll(f, 'local', id).logTail), 5000);
    assert.deepEqual(poll(f, 'local', id).coTenants, []);
    mkdirSync(other);
    writeFileSync(join(other, 'pid'), `${process.pid}\n`);
    writeFileSync(join(other, 'owner'), `reviewer pid ${process.pid} since 2026-12-11 10:00\n`);
    const seen = poll(f, 'local', id);
    assert.deepEqual(seen.coTenants.map(({ holder }) => holder), [`reviewer pid ${process.pid} since 2026-12-11 10:00`]);
    assert.match(seen.holder, /writer pid /);
    rmSync(other, { recursive: true });
    assert.equal(poll(f, 'local', id).coTenants.length, 1, 'a holder seen once stays recorded');
  } finally {
    writeFileSync(release, '');
    rmSync(other, { recursive: true, force: true });
  }
  await waitFor(() => poll(f, 'local', id).status === 'finished', 5000);
  assert.equal(poll(f, 'local', id).coTenants.length, 1);
});

test('an ambiguous run-id prefix lists every candidate and resolves none', () => {
  const root = mkdtempSync(join(tmpdir(), 'slot-runs-'));
  try {
    for (const id of ['abcd1234-0000-4000-8000-000000000001', 'abcd1234-0000-4000-8000-000000000002']) {
      mkdirSync(join(root, id));
      writeFileSync(join(root, id, 'result.json'), JSON.stringify({ status: 'finished', exitCode: 0 }));
      writeFileSync(join(root, id, 'run.log'), 'done\n');
    }
    const status = (value) => spawnSync(process.execPath, [SLOT_RUN, 'status', root, value], { encoding: 'utf8' });
    const ambiguous = status('abcd1234');
    assert.equal(ambiguous.status, 1);
    assert.match(ambiguous.stderr, /matches 2 runs: abcd1234-0000-4000-8000-000000000001 abcd1234-0000-4000-8000-000000000002/);
    assert.equal(status('abcd1234-0000-4000-8000-0000000000').status, 1, 'a longer prefix that still matches both is ambiguous');
    const one = status('abcd1234-0000-4000-8000-000000000002');
    assert.equal(one.status, 0, one.stderr);
    assert.equal(JSON.parse(one.stdout).id, 'abcd1234-0000-4000-8000-000000000002');
    assert.match(status('ffff').stderr, /not found/);
    assert.match(status('ab').stderr, /at least 4 characters/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Run the watcher's real snapshot against the submitted fleet. Only its fixture SSH and host probes can run. */
function snapshot(t, f) {
  const monitor = snapshotFixture();
  t.after(() => rmSync(monitor.root, { recursive: true, force: true }));
  writeFileSync(join(monitor.bin, 'ssh'), `#!/usr/bin/env bash
case "\${@: -1}" in
  *slot-run.mjs*events*) exec bash -c "\${@: -1}";;
  *) exit 1;;
esac
`, { mode: 0o755 });
  const result = spawnSync('zsh', [SNAPSHOT, f.orch], { encoding: 'utf8', timeout: 20_000,
    env: { ...monitor.env, HOME: monitor.root, CLAUDE_USAGE: '0' } });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('a queued remote launcher uses the submitted program without a chat binding', TIMEOUT, async t => {
  const f = setup(t);
  const home = join(f.root, 'cabin');
  const program = join(home, 'programs', 'juniper');
  const state = join(program, 'sessions');
  mkdirSync(state, { recursive: true });
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root, `REMOTE_FLEET_HOME="${home}"\nREMOTE_STATE_DIR="${state}"\n`));
  const load = join(f.root, 'load');
  writeFileSync(load, '80');
  writeFileSync(join(f.root, 'bin', 'cut'), `#!/bin/sh\ncat "${load}"\n`);
  writeFileSync(join(f.root, 'bin', 'sysctl'), `#!/bin/sh\nprintf '{ %s 0 0 }\\n' "$(cat "${load}")"\n`);
  const resolver = fileURLToPath(new URL('../../codex-fleet-monitor/scripts/work-dir.mjs', import.meta.url));
  const id = start(f, 'remote', 'sh', '-c', 'printf "child-home=%s\\n" "$FLEET_HOME"; exec node "$1" sh "$FLEET_HOME"', 'launcher', resolver);
  const run = join(state, '.fleet-orchestrator-runtime', 'slot-runs', id);
  try {
    await waitFor(() => readFileSync(join(run, 'run.log'), 'utf8').includes('hard ceiling'));
    mkdirSync(join(home, 'programs', 'lichen'));
    writeFileSync(join(home, 'current'), 'lichen\n');
  } finally {
    writeFileSync(load, '0');
  }
  await waitFor(() => existsSync(join(run, 'result.json')));
  const result = poll(f, 'remote', id);
  assert.equal(result.exitCode, 0, result.logTail);
  assert.ok(result.logTail.split('\n').includes(`child-home=${home}`), result.logTail);
  assert.ok(result.logTail.split('\n').includes(`W='${program}'`), result.logTail);
});

/** A queued run whose fixture process has already exited without writing a payload or result. */
function orphanedRun(f) {
  const child = spawnSync(process.execPath, ['-e', '']);
  assert.equal(child.status, 0);
  const root = join(f.orch, '.fleet-slot-runs');
  const id = randomUUID();
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(root, 'pending'), { recursive: true });
  writeFileSync(join(root, 'pending', id), JSON.stringify({ id }));
  writeFileSync(join(dir, 'owner.json'), JSON.stringify({ pid: child.pid, identity: 'departed fixture runner' }));
  const context = { program: f.orch, owner: 'finch', ticket: 'fixture-22', machine: 'local' };
  writeFileSync(join(dir, 'input.json'), JSON.stringify({ context }));
  writeFileSync(join(dir, 'run.log'), '');
  return id;
}

test('a launcher refusal reaches the fleet watcher before anyone polls its run', { timeout: 60_000 }, async t => {
  const f = setup(t);
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root));
  const missing = join(f.root, 'missing-checkout');
  const launch = f.run(['remote', 'slot', 'heavy', 'heron', missing, '--detach', '--stack-ticket', 'fixture-17', 'printf', 'unexpected']);
  assert.equal(launch.status, 0, launch.stderr);
  const id = launch.stdout.trim();
  const run = join(f.root, 'remote', 'sessions', '.fleet-orchestrator-runtime', 'slot-runs', id);
  await waitFor(() => existsSync(join(run, 'result.json')));
  assert.equal(existsSync(join(run, 'payload.json')), false);
  // Fail the Xvfb command in the display harness that fixture() placed first on the launcher's PATH.
  const xvfb = join(f.root, 'fixture-desktop-harness', 'xvfb-run');
  writeFileSync(xvfb, '#!/bin/sh\necho "fixture display failed" >&2; exit 73\n');
  const marker = join(f.root, 'should-stay-absent');
  const eventsDir = join(f.orch, 'events');
  mkdirSync(eventsDir, { recursive: true });
  const blocked = join(eventsDir, 'slots');
  writeFileSync(blocked, 'temporarily unavailable');
  const held = start(f, 'local', '--stack-ticket', 'fixture-23', 'touch', marker);
  const heldDir = join(f.orch, '.fleet-slot-runs', held);
  await waitFor(() => existsSync(join(heldDir, 'result.json')));
  assert.equal(existsSync(join(heldDir, 'payload.json')), false, 'display startup failed before the child command');
  assert.equal(existsSync(marker), false);
  const pending = join(f.orch, '.fleet-slot-runs', 'pending', held);
  const { eventError, ...terminal } = JSON.parse(readFileSync(join(heldDir, 'result.json'), 'utf8'));
  assert.match(eventError, /could not publish the slot event/);
  assert.ok(existsSync(pending), 'the watcher still owes this terminal run its event');
  rmSync(blocked);
  const orphan = orphanedRun(f);
  const output = snapshot(t, f);
  const after = JSON.parse(readFileSync(join(heldDir, 'result.json'), 'utf8'));
  assert.deepEqual(after, terminal, 'redelivery preserves the original terminal result and clears its delivery error');
  assert.equal(existsSync(pending), false);
  assert.match(output, new RegExp(`slot ${held} local owner=writer ticket=fixture-23 before payload: .*fixture display failed`));
  assert.match(output, new RegExp(`slot ${orphan} local owner=finch ticket=fixture-22 before payload: runner exited`));
  const firstArm = gapFixture(t, { flat: true });
  writeFileSync(join(firstArm.home, 'captured-snapshot'), output);
  writeFileSync(join(firstArm.home, 'snapshot.sh'), 'cat "$HOME/captured-snapshot"\n');
  assert.match(firstArm.watch(1000, 1120), new RegExp(`^> slot ${held} local owner=writer`, 'm'));
  assert.match(output, new RegExp(`^slot ${id} remote owner=heron ticket=fixture-17 before payload: .*missing-checkout`, 'm'));
});

test('a registered waiter reports its prerequisite failure without starting a payload', TIMEOUT, async t => {
  const f = setup(t);
  writeFileSync(join(f.orch, 'config.env'), 'LOCAL_HEAVY_BARRED=1\n');
  const first = start(f, 'local', '--stack-ticket', 'fixture-18', 'printf', 'first');
  const marker = join(f.root, 'second-payload');
  const launch = f.run(['local', 'slot', 'heavy', 'tern', f.work, '--detach', '--after-run', first,
    '--stack-ticket', 'fixture-19', 'touch', marker]);
  assert.equal(launch.status, 0, launch.stderr);
  const second = launch.stdout.trim();
  const record = join(f.orch, '.fleet-slot-runs', second, 'result.json');
  await waitFor(() => existsSync(record));
  const result = JSON.parse(readFileSync(record, 'utf8'));
  assert.match(result.reason ?? '', new RegExp(`prerequisite ${first}: .*LOCAL_HEAVY_BARRED`));
  assert.equal(existsSync(marker), false);
  const output = snapshot(t, f);
  assert.match(output, new RegExp(`slot ${second} local owner=tern ticket=fixture-19 before payload: prerequisite ${first}`));
  const orphan = orphanedRun(f);
  const dependent = start(f, 'local', '--after-run', orphan, '--stack-ticket', 'fixture-24', 'touch', marker);
  const terminal = join(f.orch, '.fleet-slot-runs', dependent, 'result.json');
  await waitFor(() => existsSync(terminal));
  assert.equal(JSON.parse(readFileSync(terminal, 'utf8')).reason, `prerequisite ${orphan}: runner exited before starting the payload`);
  assert.equal(existsSync(marker), false);
});
