import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { processGone } from '../../vibe/scripts/process-gone-test-support.mjs';
import { lostRaceMkdirPath } from './fleet-test-support.mjs';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { defaultLockDir, release, tryAcquire } from '../../../lib/vibe/scripts/e2e-lock.mjs';

const SCRIPT = fileURLToPath(new URL('./slot-lock.sh', import.meta.url));
const TIMEOUT = { timeout: 20_000 };
const STACK_HEAD = 'a'.repeat(40);

function lockRoot() {
  return mkdtempSync(join(tmpdir(), 'slot-lock-'));
}

function env(root) {
  return { ...process.env, SLOT_LOCK_DIR: root, SLOT_LOCK_POLL_SECONDS: '0.1' };
}

function runSync(root, args, input, extra = {}) {
  return spawnSync('bash', [SCRIPT, ...args], { env: { ...env(root), ...extra }, encoding: 'utf8', input });
}

/** Spawns the script and resolves `waitFor(stream, text)` once that text appears on the stream. */
function start(root, args, extra = {}, bash = 'bash') {
  const child = spawn(bash, [SCRIPT, ...args], { env: { ...env(root), ...extra } });
  const seen = { stdout: '', stderr: '' };
  const waiters = [];
  for (const stream of ['stdout', 'stderr']) {
    child[stream].on('data', (chunk) => {
      seen[stream] += chunk;
      for (const w of waiters) if (seen[w.stream].includes(w.text)) w.resolve();
    });
  }
  const exited = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });
  const waitFor = (stream, text) => new Promise((resolve) => {
    if (seen[stream].includes(text)) resolve();
    else waiters.push({ stream, text, resolve });
  });
  return { child, exited, waitFor, seen };
}

/** A lock held by a live process: this test runner. */
function holdSlot(root, name, n, owner = 'holder') {
  const dir = join(root, `${name}-${n}.lock`);
  mkdirSync(dir);
  writeFileSync(join(dir, 'pid'), `${process.pid}\n`);
  writeFileSync(join(dir, 'owner'), `${owner}\n`);
  return dir;
}

function deadPid() {
  return spawnSync('true').pid;
}

/** Provide fixture birth times on hosts where the test process cannot execute ps. */
function queueEnvironment(root) {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'ps'), `#!/bin/bash
[[ "$#" -eq 4 && "$1" = -o && "$2" = lstart= && "$3" = -p && "$4" =~ ^[1-9][0-9]*$ && "$4" -gt 1 ]] || exit 2
kill -0 "$4" 2>/dev/null || exit 1
printf 'fixture-birth-%s\\n' "$4"
`, { mode: 0o755 });
  return { FLEET_HOME: root, PATH: bin + ':' + process.env.PATH };
}

test('a direct heavy lane can use the second slot in the host configuration', TIMEOUT, (t) => {
  const root = lockRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'config.env'), 'export HEAVY_SLOTS="3" # host capacity\n');
  holdSlot(root, 'heavy', 1);
  const result = runSync(root, ['heavy', 'direct', 'cat', join(root, 'heavy-2.lock', 'owner')], undefined, queueEnvironment(root));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^direct pid /);
});

test('medium and heavy have independent capacity', TIMEOUT, (t) => {
  const root = lockRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'config.env'), 'HEAVY_SLOTS=1\n');
  const run = (tier, ...command) => runSync(root,
    ['--wait-seconds', '0', tier, 'writer', ...command], undefined, { FLEET_HOME: root });
  const heavy = holdSlot(root, 'heavy', 1, 'full suite');
  holdSlot(root, 'medium', 1, 'typecheck');
  assert.equal(run('heavy', 'true').status, 75);
  const targeted = run('medium', 'cat', join(root, 'medium-2.lock', 'owner'));
  assert.equal(targeted.status, 0, targeted.stderr);
  assert.match(targeted.stdout, /^writer pid /);
  holdSlot(root, 'medium', 2, 'lint');
  assert.equal(run('medium', 'true').status, 75);
  rmSync(heavy, { recursive: true });
  assert.equal(run('heavy', 'true').status, 0);
});

test('unqualified status shows both tiers', TIMEOUT, (t) => {
  const root = lockRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  holdSlot(root, 'heavy', 1, 'full suite');
  holdSlot(root, 'medium', 1, 'targeted Vitest');
  const status = runSync(root, ['--status']);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(status.stdout, 'heavy: full suite\nmedium: targeted Vitest\n');
});

/** Hold one filesystem step of release until the test has signalled its own slot process. */
function pauseRelease(root, command, duringRelease) {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const go = join(root, 'continue-release');
  writeFileSync(join(bin, command), `#!/bin/bash
if ${duringRelease}; then
  echo release-paused >&2
  deadline=$((SECONDS + 10))
  while [ ! -e "$SLOT_LOCK_DIR/continue-release" ]; do
    [ "$SECONDS" -lt "$deadline" ] || exit 10
    sleep 0.02
  done
fi
exec /bin/${command} "$@"
`, { mode: 0o755 });
  return { go, extra: { PATH: `${bin}:${process.env.PATH}` } };
}

const releaseShells = process.platform === 'darwin' ? ['/bin/bash', 'bash'] : ['bash'];
for (const bash of releaseShells) test(`slot release under ${bash}`, async (t) => {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    await t.test(`late ${signal} during slot release preserves the payload exit code and clears its lock`, TIMEOUT, async (t) => {
      const root = lockRoot();
      const lock = join(root, 'heavy-1.lock');
      const { go, extra } = pauseRelease(root, 'date', '[ "$1" = +%s ] && [ -e "$SLOT_LOCK_DIR/heavy-1.lock/released-at" ]');
      const lane = start(root, ['--slots', '1', 'heavy', 'release', 'sh', '-c', 'exit 7'], extra, bash);
      t.after(async () => {
        writeFileSync(go, '');
        await lane.exited;
        rmSync(root, { recursive: true, force: true });
      });
      await lane.waitFor('stderr', 'release-paused');
      assert.equal(existsSync(lock), true);
      assert.equal(lane.child.kill(signal), true);
      writeFileSync(go, '');
      assert.deepEqual({ ...await lane.exited, locked: existsSync(lock) }, { code: 7, signal: null, locked: false });
    });

    await t.test(`late ${signal} during a queued capture's release clears its waiter and fence`, TIMEOUT, async (t) => {
      const root = lockRoot();
      const held = holdSlot(root, 'heavy', 1);
      const fence = join(root, 'heavy-capture.fence');
      const { go, extra } = pauseRelease(root, 'rm', '[ "$1" = -rf ] && [ "$2" = "$SLOT_LOCK_DIR/heavy-capture.fence" ]');
      const lane = start(root, ['--slots', '1', '--exclusive', '--wait-seconds', '15', 'heavy', 'release', 'true'], extra, bash);
      const waiters = () => readdirSync(root).filter(name => name.endsWith('.wait'));
      t.after(async () => {
        writeFileSync(go, '');
        await lane.exited;
        rmSync(root, { recursive: true, force: true });
      });
      await lane.waitFor('stderr', 'heavy busy');
      assert.equal(waiters().length, 1);
      // A different signal avoids Bash deferring re-entry into the first signal's trap.
      const first = signal === 'SIGTERM' ? 'SIGHUP' : 'SIGTERM';
      assert.equal(lane.child.kill(first), true);
      await lane.waitFor('stderr', 'release-paused');
      assert.equal(lane.child.kill(signal), true);
      writeFileSync(go, '');
      assert.deepEqual({ ...await lane.exited, waiters: waiters(), fenced: existsSync(fence) }, {
        code: first === 'SIGTERM' ? 143 : 129, signal: null, waiters: [], fenced: false,
      });
      assert.equal(existsSync(held), true, 'the other owner keeps its slot');
    });
  }

  await t.test('a signal during the drain retains the slot until the payload exits', TIMEOUT, async (t) => {
    const root = lockRoot();
    const lock = join(root, 'heavy-1.lock');
    const fence = join(root, 'heavy-capture.fence');
    const held = holdSlot(root, 'heavy', 1);
    const finish = join(root, 'finish-drain');
    const hook = join(root, 'wait-fixture.sh');
    writeFileSync(hook, `wait_calls=0
wait() {
  # Admission and payload waits come first. Later calls belong to release.
  wait_calls=$((wait_calls+1))
  if [ "$wait_calls" -ge 3 ]; then printf 'waiting for drain %s\\n' "$wait_calls"; fi
  builtin wait "$@"
}
`);
    const lane = start(root, ['--slots', '1', '--exclusive', '--drain-command', '--wait-seconds', '15', 'heavy', 'release', 'sh', '-c', `
      trap 'echo child-draining' TERM
      echo child-started
      deadline=$(($(date +%s) + 10))
      while [ ! -e "$SLOT_LOCK_DIR/finish-drain" ]; do
        [ "$(date +%s)" -lt "$deadline" ] || exit 10
        sleep 0.02
      done
      echo child-finished
    `], { BASH_ENV: hook }, bash);
    t.after(async () => {
      writeFileSync(finish, '');
      await lane.exited;
      rmSync(root, { recursive: true, force: true });
    });
    const waiters = () => readdirSync(root).filter(name => name.endsWith('.wait'));
    const awaitLive = (stream, marker) => Promise.race([
      lane.waitFor(stream, marker),
      lane.exited.then(({ code, signal }) => { throw new Error(`slot exited (${code ?? signal}) before ${marker}: ${lane.seen.stdout}${lane.seen.stderr}`); }),
    ]);
    await awaitLive('stderr', 'heavy busy');
    assert.equal(waiters().length, 1);
    rmSync(held, { recursive: true });
    await awaitLive('stdout', 'child-started');
    assert.equal(lane.child.kill('SIGTERM'), true);
    await awaitLive('stdout', 'child-draining');
    await awaitLive('stdout', 'waiting for drain 3');

    // Some Bash versions defer traps in an EXIT wait. Either way the payload still owns the slot.
    const signal = () => lane.child.kill('SIGHUP');
    const repeated = setInterval(signal, 50);
    try {
      signal();
      const state = await Promise.race([
        lane.waitFor('stdout', 'waiting for drain 4').then(() => 'waiting'),
        lane.exited.then(() => 'exited'),
        new Promise(resolve => setTimeout(resolve, 250, 'deferred')),
      ]);
      assert.notEqual(state, 'exited');
    } finally {
      clearInterval(repeated);
    }
    assert.doesNotMatch(lane.seen.stdout, /child-finished/);
    assert.equal(existsSync(lock), true);
    assert.equal(existsSync(fence), true);
    writeFileSync(finish, '');
    assert.deepEqual(await lane.exited, { code: 143, signal: null });
    await lane.waitFor('stdout', 'child-finished');
    assert.equal(existsSync(lock), false);
    assert.equal(existsSync(fence), false);
    assert.deepEqual(waiters(), []);
  });
});

test('the queue lists both programs, detects a free host slot and admits the promoted waiter first', TIMEOUT, async (t) => {
  const root = lockRoot();
  writeFileSync(join(root, 'config.env'), 'HEAVY_SLOTS=2\n');
  const configuration = queueEnvironment(root);
  const held = holdSlot(root, 'heavy', 1);
  const order = join(root, 'order');
  const enqueue = (scope, label) => start(root, ['--slots', '1', '--queue-scope', scope, 'heavy', label,
    'sh', '-c', 'printf "%s\\n" "$1" >>"$2"; cat "$3"', '_', label, order, join(held, 'owner')],
  configuration);
  const earlier = enqueue('first-program', 'first run');
  let later;
  t.after(async () => {
    for (const waiter of [earlier, later].filter(Boolean)) { waiter.child.kill(); await waiter.exited; }
    rmSync(root, { recursive: true, force: true });
  });
  await earlier.waitFor('stderr', 'heavy busy');
  later = enqueue('other-program', 'critical run');
  await later.waitFor('stderr', 'heavy busy');
  const list = () => runSync(root, ['--queue', 'heavy'], undefined, configuration).stdout;
  assert.match(list(), new RegExp('^' + earlier.child.pid + '\\tfirst-program\\tfirst run\\t\\d+\\t$', 'm'));
  assert.match(list(), new RegExp('^' + later.child.pid + '\\tother-program\\tcritical run\\t\\d+\\t$', 'm'));
  assert.equal(runSync(root, ['--waiters', 'heavy', 'first-program'], undefined, configuration).stdout, 'first run\t1\n');
  const promotion = runSync(root, ['--prioritize', 'heavy', String(later.child.pid), 'unblocks release'], undefined, configuration);
  assert.equal(promotion.status, 0, promotion.stderr);
  assert.match(list(), /critical run\t\d+\tunblocks release/);
  rmSync(held, { recursive: true });
  assert.deepEqual(await later.exited, { code: 0, signal: null });
  assert.deepEqual(await earlier.exited, { code: 0, signal: null });
  assert.equal(readFileSync(order, 'utf8'), 'critical run\nfirst run\n');
  assert.match(later.seen.stdout, /critical path: unblocks release/);
  assert.equal(list(), '');
});

test('a same-owner descendant uses its ancestor slot when the second heavy slot is held', TIMEOUT, (t) => {
  const root = lockRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  holdSlot(root, 'heavy', 2, 'other');
  const result = runSync(root, ['--slots', '2', 'heavy', 'writer',
    'bash', SCRIPT, '--slots', '2', '--wait-seconds', '0', 'heavy', 'writer', 'printf', 'nested ran']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'nested ran');
  assert.equal(existsSync(join(root, 'heavy-1.lock')), false);
  assert.equal(existsSync(join(root, 'heavy-2.lock')), true);
  const different = runSync(root, ['--slots', '2', 'heavy', 'writer',
    'bash', SCRIPT, '--slots', '2', '--wait-seconds', '0', 'heavy', 'different', 'true']);
  assert.equal(different.status, 75, different.stderr);
});

test('a capture fence from an earlier release still holds medium lanes back', TIMEOUT, (t) => {
  const root = lockRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'heavy-capture.fence'));
  writeFileSync(join(root, 'heavy-capture.fence', 'pid'), `${process.pid}\n`);
  assert.equal(runSync(root, ['--wait-seconds', '0', 'medium', 'tests', 'true']).status, 75);
});

test('a capture waiting for a heavy lane lets medium lanes start, then drains them', TIMEOUT, async (t) => {
  const root = lockRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const medium = () => runSync(root, ['--wait-seconds', '0', 'medium', 'tests', 'printf', 'medium ran']);
  const heavy = start(root, ['heavy', 'suite', 'sh', '-c', 'echo heavy-ready; read -r line']);
  const running = start(root, ['--slots', '2', 'medium', 'long', 'sh', '-c', 'echo medium-ready; read -r line']);
  let timing;
  try {
    await heavy.waitFor('stdout', 'heavy-ready');
    await running.waitFor('stdout', 'medium-ready');
    timing = start(root, ['--wait-seconds', '20', '--exclusive', 'heavy', 'timing', 'printf', 'timing ran']);
    await timing.waitFor('stderr', 'busy');
    assert.equal(runSync(root, ['--slots', '2', '--wait-seconds', '0', 'medium', 'tests', 'printf', 'medium ran']).stdout, 'medium ran');
    assert.equal(runSync(root, ['--slots', '2', '--wait-seconds', '0', 'heavy', 'other', 'true']).status, 75, 'new heavy lanes wait');
    heavy.child.stdin.end('done\n');
    const open = join(root, 'heavy-capture.fence', 'medium-open');
    for (let n = 0; n < 100 && existsSync(open); n++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(runSync(root, ['--slots', '2', '--wait-seconds', '0', 'medium', 'tests', 'true']).status, 75, 'a steady flow of medium lanes cannot hold the capture back');
    assert.equal(timing.seen.stdout, '');
    running.child.stdin.end('done\n');
    assert.equal((await timing.exited).code, 0, timing.seen.stderr);
    assert.equal(timing.seen.stdout, 'timing ran');
    assert.equal(medium().status, 0);
  } finally {
    for (const lane of [heavy, running, timing]) if (lane && lane.child.exitCode === null) lane.child.kill();
  }
});

test('a same-owner medium descendant runs in its heavy ancestor while the timing fence drains', TIMEOUT, async (t) => {
  const root = lockRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outer = start(root, ['heavy', 'writer', 'sh', '-c',
    'echo heavy-ready; read -r line && bash "$1" --wait-seconds 0 medium writer printf "nested ran"', '_', SCRIPT]);
  try {
    await outer.waitFor('stdout', 'heavy-ready');
    const timing = start(root, ['--wait-seconds', '10', '--exclusive', 'heavy', 'timing', 'printf', 'timing ran']);
    try {
      await timing.waitFor('stderr', 'busy');
      assert.equal(existsSync(join(root, 'heavy-capture.fence')), true);
      assert.equal(timing.seen.stdout, '');
      const others = [1, 2].map((n) => holdSlot(root, 'medium', n, 'another writer'));
      outer.child.stdin.end('run nested\n');
      assert.equal((await outer.exited).code, 0, 'full medium slots never hold back a lane inside its own heavy one');
      assert.match(outer.seen.stdout, /nested ran/);
      for (const other of others) rmSync(other, { recursive: true });
      assert.equal((await timing.exited).code, 0, timing.seen.stderr);
      assert.equal(timing.seen.stdout, 'timing ran');
    } finally {
      if (timing.child.exitCode === null) timing.child.kill();
    }
  } finally {
    outer.child.stdin.end();
    if (outer.child.exitCode === null) outer.child.kill();
  }
});

test('runs the command with its stdin, returns its exit status and frees the slot', TIMEOUT, () => {
  const root = lockRoot();
  const ok = runSync(root, ['e2e', 'w1', 'sh', '-c', 'cat; ls "$1"', '_', join(root, 'e2e-1.lock')], 'piped\n');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, 'piped\ncwd\nowner\npid\nprocess-start\n');
  assert.equal(existsSync(join(root, 'e2e-1.lock')), false);
  assert.equal(runSync(root, ['e2e', 'w1', 'sh', '-c', 'exit 7']).status, 7);
  assert.equal(existsSync(join(root, 'e2e-1.lock')), false);
});

test('an immediate command failure is reported as the worker command with its output', TIMEOUT, () => {
  const root = lockRoot();
  const script = join(root, 'not-executable.sh');
  writeFileSync(script, '#!/bin/sh\necho should-not-run\n', { mode: 0o600 });
  const result = runSync(root, ['e2e', 'writer', script]);
  assert.equal(result.status, 126);
  assert.match(result.stderr, /Permission denied|permission denied/);
  assert.match(result.stderr, /worker command failed immediately after slot grant \(exit 126\)/);
  assert.match(result.stderr, /not-executable\.sh/);
  assert.doesNotMatch(result.stderr, /busy|waiting/);
});

test('preflight executes after the slot is acquired and refuses the child on failure', TIMEOUT, () => {
  const root = lockRoot();
  const preflight = join(root, 'preflight.mjs');
  const marker = join(root, 'child-ran');
  writeFileSync(preflight, `import {existsSync} from 'node:fs';if(!existsSync(process.env.SLOT_LOCK_DIR+'/heavy-1.lock'))process.exit(9);process.exit(7);`);
  const result = runSync(root, ['--preflight-node', preflight, '--stack-head', STACK_HEAD, 'heavy', 'writer', 'sh', '-c', `touch "${marker}"`]);
  assert.equal(result.status, 78, 'disk admission has a distinct refusal status: ' + result.stderr);
  assert.match(result.stderr, /disk admission refused/);
  assert.equal(existsSync(marker), false, 'the refused child never starts');
  assert.equal(existsSync(join(root, 'heavy-1.lock')), false, 'the slot is released');
});

test('the machine stack lease encloses the heavy child after disk preflight', TIMEOUT, () => {
  const root = lockRoot();
  const preflight = join(root, 'admission.mjs');
  const marker = join(root, 'child-ran');
  writeFileSync(preflight, "if(process.argv[2] === 'run') {console.log(JSON.stringify(process.argv.slice(3))); process.exit(75)}");
  const result = runSync(root, ['--preflight-node', preflight, '--stack-head', STACK_HEAD, 'heavy', 'writer', 'sh', '-c', `touch "${marker}"`]);
  assert.equal(result.status, 75);
  assert.match(result.stdout, /child-ran/);
  assert.equal(existsSync(marker), false);
});

test('a shared stack lane without --stack-head is refused before the slot; with it the lease runs that exact head', TIMEOUT, () => {
  const root = lockRoot();
  const stack = join(root, 'stack.mjs');
  const marker = join(root, 'child-ran');
  writeFileSync(stack, "if(process.argv[2] === 'run') {console.log(JSON.stringify(process.argv.slice(3))); process.exit(0)}");
  const refused = runSync(root, ['--stack-node', stack, 'heavy', 'writer', 'sh', '-c', `touch "${marker}"`]);
  assert.equal(refused.status, 78, refused.stderr);
  assert.match(refused.stderr, /needs --stack-head <sha>/);
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(join(root, 'heavy-1.lock')), false, 'refused before any slot is taken');
  const run = runSync(root, ['--stack-node', stack, '--stack-head', STACK_HEAD, 'heavy', 'writer', 'sh', '-c', `touch "${marker}"`]);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout.trim()).slice(0, 2), ['--head', STACK_HEAD], 'the stack lease is asked to verify the expected head');
  const explicit = runSync(root, ['--stack-node', stack, 'heavy', 'writer', 'node', stack, 'run', '--head', STACK_HEAD, '--', 'true']);
  assert.equal(explicit.status, 0, 'an explicit stack run carries its own --head: ' + explicit.stderr);
});

test('queued free-space loss is checked after a held slot becomes available', TIMEOUT, async () => {
  const root = lockRoot();
  const held = holdSlot(root, 'heavy', 1);
  const free = join(root, 'free-blocks');
  const marker = join(root, 'child-ran');
  writeFileSync(free, '62500000');
  const preflight = join(root, 'check-free.mjs');
  writeFileSync(preflight, `import {readFileSync} from 'node:fs';process.exit(Number(readFileSync(${JSON.stringify(free)},'utf8'))<62500000?4:0);`);
  const queued = start(root, ['--preflight-node', preflight, '--stack-head', STACK_HEAD, 'heavy', 'writer', 'sh', '-c', `touch "${marker}"`]);
  await queued.waitFor('stderr', 'slot-lock: heavy busy');
  writeFileSync(free, '62499999');
  spawnSync('rm', ['-rf', held]);
  assert.deepEqual(await queued.exited, { code: 78, signal: null });
  assert.equal(existsSync(marker), false);
});

test('records the owner label while the command runs', TIMEOUT, () => {
  const root = lockRoot();
  const result = runSync(root, ['heavy', 'pr-42 typecheck', 'sh', '-c',
    `cat "${join(root, 'heavy-1.lock', 'owner')}"; cat "${join(root, 'heavy-1.lock', 'cwd')}"`]);
  const lines = result.stdout.trim().split('\n');
  assert.match(lines[0], /^pr-42 typecheck pid \d+ since \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(lines[1], process.cwd());
});

test('reclaims a slot whose holder pid is dead', TIMEOUT, () => {
  const root = lockRoot();
  const stale = holdSlot(root, 'e2e', 1);
  writeFileSync(join(stale, 'pid'), `${deadPid()}\n`);
  const result = runSync(root, ['e2e', 'w2', 'true']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(existsSync(stale), false);
});

test('a slot whose holder pid is still being written stays held', TIMEOUT, (t) => {
  const root = lockRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const starting = holdSlot(root, 'medium', 1, 'starting');
  writeFileSync(join(starting, 'pid'), '');
  const peer = runSync(root, ['--slots', '2', '--wait-seconds', '0', 'medium', 'peer', 'cat', join(root, 'medium-2.lock', 'owner')]);
  assert.equal(peer.status, 0, peer.stderr);
  assert.match(peer.stdout, /^peer pid /);
  assert.equal(readFileSync(join(starting, 'owner'), 'utf8'), 'starting\n');
});

test('a slot that another lane created at the same moment is not shared', TIMEOUT, (t) => {
  const root = lockRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const PATH = lostRaceMkdirPath(root);
  const held = holdSlot(root, 'medium', 1, 'first');
  const lane = (slots, ...command) => runSync(root, ['--slots', slots, '--wait-seconds', '0', 'medium', 'second', ...command], undefined, { PATH });
  const full = lane('1', 'echo', 'ran');
  assert.equal(full.status, 75, full.stderr);
  assert.equal(full.stdout, '');
  const next = lane('2', 'cat', join(root, 'medium-2.lock', 'owner'));
  assert.equal(next.status, 0, next.stderr);
  assert.match(next.stdout, /^second pid /);
  assert.equal(readFileSync(join(held, 'owner'), 'utf8'), 'first\n');
  assert.equal(readFileSync(join(held, 'pid'), 'utf8'), `${process.pid}\n`);
});

test('a capture fence that another capture created at the same moment is not shared', TIMEOUT, (t) => {
  const root = lockRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fence = join(root, 'heavy-capture.fence');
  mkdirSync(fence);
  writeFileSync(join(fence, 'pid'), `${process.pid}\n`);
  const second = runSync(root, ['--exclusive', '--wait-seconds', '0', 'heavy', 'second', 'echo', 'ran'], undefined, { PATH: lostRaceMkdirPath(root) });
  assert.equal(second.status, 75, second.stderr);
  assert.equal(second.stdout, '');
  assert.equal(readFileSync(join(fence, 'pid'), 'utf8'), `${process.pid}\n`);
});

test('takes a free slot of N without waiting and reports holders with --status', TIMEOUT, () => {
  const root = lockRoot();
  holdSlot(root, 'heavy', 1, 'w1 vitest');
  const result = runSync(root, ['--slots', '2', 'heavy', 'w2', 'ls', root]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /heavy-2\.lock/);
  assert.equal(runSync(root, ['--status', 'heavy']).stdout, 'w1 vitest\n');
});

test('waits while every slot is held by a live process, then runs once one frees', TIMEOUT, async () => {
  const root = lockRoot();
  const held = holdSlot(root, 'e2e', 1, 'w1 e2e');
  const run = start(root, ['e2e', 'w2', 'echo', 'ran']);
  await run.waitFor('stderr', 'slot-lock: e2e busy (w1 e2e); waiting');
  assert.equal(run.seen.stdout, '');
  spawnSync('rm', ['-rf', held]);
  assert.deepEqual(await run.exited, { code: 0, signal: null });
  assert.equal(run.seen.stdout, 'ran\n');
});

test('heavy wait computes the rounded cadence with the system awk', () => {
  const program = readFileSync(SCRIPT, 'utf8').match(/cadence=\$\(awk -v poll="\$poll" '([^']+)'\)/)?.[1];
  assert.ok(program, 'the actual slot-lock cadence program');
  for (const [poll, expected] of [['2.5', '3'], ['2', '2'], ['0.1', '1']]) {
    const result = spawnSync('/usr/bin/awk', ['-v', `poll=${poll}`, program], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, `${expected}\n`);
  }
});

test('SIGTERM stops the command and frees the slot', TIMEOUT, async () => {
  const root = lockRoot();
  const marker = join(root, 'child-pid');
  const run = start(root, ['e2e', 'w1', 'sh', '-c', `echo $$ > ${marker}; echo started; exec sleep 30`]);
  await run.waitFor('stdout', 'started');
  run.child.kill('SIGTERM');
  assert.deepEqual(await run.exited, { code: 143, signal: null });
  assert.equal(existsSync(join(root, 'e2e-1.lock')), false);
  const childPid = Number(readFileSync(marker, 'utf8'));
  assert.ok(await processGone(childPid));
});

test('a SIGTERM that lands before the command pid is recorded still stops the command', TIMEOUT, async (t) => {
  const root = lockRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const marker = join(root, 'child-pid');
  const script = join(root, 'slot-lock.sh');
  const source = readFileSync(SCRIPT, 'utf8');
  const recording = join(root, 'recording');
  const early = source.replace(/^child=\$!$/m, (line) => `until [ -e '${recording}' ]; do sleep 0.05; done\n${line}`);
  assert.notEqual(early, source);
  writeFileSync(script, early, { mode: 0o755 });
  const run = spawn('bash', [script, 'e2e', 'w1', 'sh', '-c', `echo $$ > '${marker}'; exec sleep 30`], { env: env(root), stdio: 'ignore' });
  const exited = new Promise((resolve) => run.on('exit', resolve));
  while (!existsSync(marker) || !readFileSync(marker, 'utf8').trim()) await new Promise((resolve) => setTimeout(resolve, 20));
  run.kill('SIGTERM');
  await new Promise((resolve) => setTimeout(resolve, 200));
  writeFileSync(recording, '');
  assert.equal(await exited, 143);
  assert.ok(await processGone(Number(readFileSync(marker, 'utf8'))), 'the command does not outlive its slot');
});

test('rejects bad arguments with usage and exit 2', TIMEOUT, () => {
  const root = lockRoot();
  for (const args of [[], ['e2e', 'w1'], ['--slots', '0', 'e2e', 'w1', 'true'], ['--slots', 'x', 'e2e', 'w1', 'true'], ['../e2e', 'w1', 'true'], ['--status', 'heavy', 'medium']]) {
    const result = runSync(root, args);
    assert.equal(result.status, 2, `args ${JSON.stringify(args)}`);
    assert.match(result.stderr, /Usage: slot-lock\.sh/);
  }
});

test("closes inherited stdin for a Codex exec with a positional prompt", (t) => {
  const root = lockRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const codex = join(root, "codex");
  writeFileSync(codex, "#!/bin/sh\ncat\n");
  chmodSync(codex, 0o700);
  const variants = [
    [["--oss", "Review the log"], false],
    [["--oss", "-"], true],
    [["--json", "resume", "--last", "--all", "Review the log"], false],
    [["resume", "saved-session", "Review the log"], false],
    [["resume", "saved-session", "-"], true],
    [["resume", "saved-session"], true],
    [["resume", "--last", "-"], true],
    [["fork", "saved-session", "Review the log"], false],
    [["--image", "one.png", "two.png", "--", "Review the log"], false],
    [["-i", "one.png", "two.png"], true],
    [["--image=one.png", "Review the log"], false],
    [["-ione.png", "Review the log"], false],
    [["Review the log"], false, ["-i", "one.png", "two.png", "-C", "."]],
    [["-"], true, ["--image", "one.png", "two.png", "-C", "."]],
    [["resume", "--last", "-i", "one.png", "Review the log"], false],
  ];
  for (const [args, readsInput, global = []] of variants) {
    const result = runSync(root, ["heavy", "writer", codex, ...global, "exec", ...args], "open input\n");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, readsInput ? "open input\n" : "", JSON.stringify(args));
  }
});

test("capture waits for an existing heavy lane and prevents another starting on the same host", TIMEOUT, async (t) => {
  const root = lockRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const held = holdSlot(root, 'heavy', 2);
  const capture = start(root, ['--exclusive', '--slots', '2', 'heavy', 'screenshots', 'sh', '-c', 'echo capturing; read -r line']);
  t.after(() => capture.child.stdin.end());
  await capture.waitFor('stderr', 'busy');
  assert.doesNotMatch(capture.seen.stdout, /capturing/);
  rmSync(held, { recursive: true });
  await capture.waitFor('stdout', 'capturing');
  const heavy = runSync(root, ['--wait-seconds', '1', '--slots', '2', 'heavy', 'tests', 'printf', 'overlap']);
  assert.equal(heavy.status, 75, heavy.stderr);
  assert.equal(heavy.stdout, '');
  capture.child.stdin.end('done\n');
  assert.equal((await capture.exited).code, 0);
  assert.equal(runSync(root, ['heavy', 'tests', 'true']).status, 0);
});

test('the timing fence drains medium and blocks both tiers', TIMEOUT, async (t) => {
  const root = lockRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const medium = holdSlot(root, 'medium', 2, 'targeted Vitest');
  const timingArgs = ['--exclusive', 'heavy', 'timing'];
  const fenced = runSync(root, ['--wait-seconds', '0', ...timingArgs, 'printf', 'overlap']);
  assert.equal(fenced.status, 75, fenced.stderr);
  assert.equal(fenced.stdout, '');
  rmSync(medium, { recursive: true });

  const timing = start(root, [...timingArgs, 'sh', '-c', 'echo timing; read -r line']);
  t.after(() => timing.child.stdin.end());
  await timing.waitFor('stdout', 'timing');
  for (const tier of ['heavy', 'medium']) {
    const next = runSync(root, ['--wait-seconds', '0', tier, 'writer', 'printf', 'overlap']);
    assert.equal(next.status, 75, `${tier}: ${next.stderr}`);
    assert.equal(next.stdout, '');
  }
  timing.child.stdin.end('done\n');
  assert.equal((await timing.exited).code, 0);
  assert.equal(runSync(root, ['medium', 'writer', 'true']).status, 0);
});

test('a heavy waiter queues outside every slot while its checkout reload fence is held', TIMEOUT, async (t) => {
  const root = lockRoot();
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'slot-lock-cwd-')));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(cwd, { recursive: true, force: true }); });
  const fence = join(root, `reload-${createHash('sha256').update(cwd).digest('hex')}.json`);
  writeFileSync(fence, '{}');
  const child = spawn('bash', [SCRIPT, '--slots', '2', 'heavy', 'tests', 'sh', '-c', 'echo ran'], { cwd, env: env(root) });
  let stderr = '';
  let stdout = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  for (let n = 0; n < 100 && !/reload fence/.test(stderr); n++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.match(stderr, /heavy busy \(.*the skill reload fence for this checkout is held\)/);
  assert.equal(existsSync(join(root, 'heavy-1.lock')) || existsSync(join(root, 'heavy-2.lock')), false, 'the waiter holds no slot');
  assert.doesNotMatch(stdout, /ran/);
  rmSync(fence);
  assert.equal(await exited, 0, stderr);
  assert.equal(stdout, 'ran\n');
});

test('an exclusive run drains the shared e2e stack outside every slot and its command runs inside the reservation', TIMEOUT, async (t) => {
  const root = lockRoot();
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'slot-lock-home-')));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
  const stack = defaultLockDir(home);
  const holder = { pid: process.pid, token: 'stack-holder', label: 'stack-holder', cwd: home, worktree: home, command: 'e2e', startedAt: '2026-12-11T00:00:00.000Z' };
  assert.equal(tryAcquire(stack, holder).acquired, true);
  const timing = start(root, ['--exclusive', '--slots', '2', 'heavy', 'timing', 'sh', '-c', 'echo "inside $SLOT_LOCK_EXCLUSIVE_PID"'], { HOME: home });
  try {
    await timing.waitFor('stderr', 'the e2e stack is held by stack-holder');
    assert.equal(existsSync(join(root, 'heavy-capture.fence')), true, 'the reservation is published while it drains');
    assert.equal(existsSync(join(root, 'heavy-1.lock')), false, 'the drain holds no slot');
  } finally {
    release(stack, holder);
  }
  assert.equal((await timing.exited).code, 0, timing.seen.stderr);
  assert.equal(timing.seen.stdout, `inside ${timing.child.pid}\n`);
  assert.equal(existsSync(join(root, 'heavy-capture.fence')), false);
});

test('a waiter with --wait-seconds 0 returns promptly while the e2e stack holder is active, and an unbounded one is released by the stack wait bound', TIMEOUT, (t) => {
  const root = lockRoot();
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'slot-lock-home-')));
  const stack = defaultLockDir(home);
  const holder = { pid: process.pid, token: 'stack-holder', label: 'stack-holder', cwd: home, worktree: home, command: 'e2e', startedAt: '2026-12-11T00:00:00.000Z' };
  t.after(() => { release(stack, holder); rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
  assert.equal(tryAcquire(stack, holder).acquired, true);
  const refused = runSync(root, ['--wait-seconds', '0', '--exclusive', '--slots', '2', 'heavy', 'timing', 'sh', '-c', 'echo ran'], undefined, { HOME: home });
  assert.equal(refused.status, 75, refused.stderr);
  assert.match(refused.stderr, /admission deadline exceeded for heavy/);
  assert.doesNotMatch(refused.stdout, /ran/);
  const bounded = runSync(root, ['--exclusive', '--slots', '2', 'heavy', 'timing', 'sh', '-c', 'echo ran'], undefined, { HOME: home, SLOT_LOCK_STACK_WAIT_SECONDS: '1' });
  assert.equal(bounded.status, 0, bounded.stderr);
  assert.match(bounded.stderr, /the e2e stack is held by stack-holder/);
  assert.equal(bounded.stdout, 'ran\n');
});
