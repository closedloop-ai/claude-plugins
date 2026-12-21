import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gapFixture, workDir } from './test-support.mjs';

// The watcher flags a program whose recurring worker check (fleet-home.mjs schedules it) has no fresh heartbeat.
const WATCHER = fileURLToPath(new URL('./watcher.mjs', import.meta.url));
const NOW = Date.parse('2026-10-21T12:00:00Z');
const at = (seconds) => new Date(NOW - seconds * 1000).toISOString();
const write = (dir, state) => writeFileSync(join(dir, 'watcher.json'), JSON.stringify(state));

/** A program dir in a fresh fleet home, for the worker-check heartbeat cases. */
function programDir(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'watcher-worker-check-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, 'programs', 'p1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, 'current'), 'p1\n');
  return dir;
}

const heartbeat = (dir, secondsAgo) => writeFileSync(join(dir, 'worker-check.json'), JSON.stringify({ at: at(secondsAgo), pid: 1, intervalSeconds: 900 }));
const watcherCli = (...args) => spawnSync(process.execPath, [WATCHER, ...args, '--now', new Date(NOW).toISOString()], { encoding: 'utf8' });
const MISSING_LINE = (why) => `WORKER-CHECK-MISSING(${why}): the recurring worker check is not running; re-create the schedule: run fleet-home.mjs resume in the orchestrator chat, which starts it again\n`;

test('AC-19 the watcher flags a missing or stale worker-check heartbeat and keeps its own exit status', (t) => {
  const dir = programDir(t);
  write(dir, { pid: process.pid, startedAt: at(600), lastTickAt: at(100), intervalSeconds: 120 });
  const missing = watcherCli(dir);
  assert.equal(missing.status, 0, 'a live watcher still exits 0');
  assert.equal(missing.stdout, `watcher ok pid=${process.pid} tick=100s ago\n${MISSING_LINE('no heartbeat')}`);
  heartbeat(dir, 2 * 900 + 1);
  assert.equal(watcherCli(dir).stdout, `watcher ok pid=${process.pid} tick=100s ago\n${MISSING_LINE('stale heartbeat')}`);
  heartbeat(dir, 60);
  const fresh = watcherCli(dir);
  assert.equal(fresh.status, 0);
  assert.equal(fresh.stdout, `watcher ok pid=${process.pid} tick=100s ago\n`);
});

test('AC-19 watcher.mjs --worker-check prints the age-free line for watch.sh only while the heartbeat is missing or stale', (t) => {
  const dir = programDir(t);
  const missing = watcherCli(dir, '--worker-check');
  assert.equal(missing.status, 0);
  assert.equal(missing.stdout, MISSING_LINE('no heartbeat'));
  heartbeat(dir, 60);
  const fresh = watcherCli(dir, '--worker-check');
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.equal(fresh.stdout, '');
  heartbeat(dir, 3 * 900);
  assert.equal(watcherCli(dir, '--worker-check').stdout, MISSING_LINE('stale heartbeat'));
  // A flat work dir runs no fleet program, so it has no worker check to flag.
  const flat = watcherCli(workDir(t), '--worker-check');
  assert.equal(flat.status, 0, flat.stderr);
  assert.equal(flat.stdout, '');
});

test('AC-19 watch.sh reports WORKER-CHECK-MISSING as a change once the program has no worker-check heartbeat', (t) => {
  const { program, watch } = gapFixture(t);
  const START = 1_800_000_000;
  // The fixture program has a fresh heartbeat, so the first snapshot holds no worker-check line.
  assert.equal(watch(START, START + 120), 'HEARTBEAT no change for 120s: read every teammate message and each idle writer\'s question, then re-arm\nsession local active RUN\n');
  rmSync(join(program, 'worker-check.json'));
  assert.equal(watch(START + 120, START + 240), `EVENT\n> ${MISSING_LINE('no heartbeat')}`);
  assert.equal(readFileSync(join(program, 'last-snapshot.txt'), 'utf8'), `session local active RUN\n${MISSING_LINE('no heartbeat')}`);
});

/** A heartbeat whose last pass failed, written now for watch.sh, whose reader uses the real clock. */
const failing = (dir, time) => writeFileSync(join(dir, 'worker-check.json'), JSON.stringify({ at: new Date(time).toISOString(), pid: 1, intervalSeconds: 900, lastError: 'board.json is unreadable' }));
const FAILING_LINE = 'WORKER-CHECK-FAILING(board.json is unreadable): the last worker check pass failed and its earlier findings stand; fix the cause, then run worker-check.mjs run <orchDir>\n';

test('AC-19 the watcher flags a worker check whose last pass failed', (t) => {
  const dir = programDir(t);
  write(dir, { pid: process.pid, startedAt: at(600), lastTickAt: at(100), intervalSeconds: 120 });
  failing(dir, NOW);
  assert.equal(watcherCli(dir).stdout, `watcher ok pid=${process.pid} tick=100s ago\n${FAILING_LINE}`);
  assert.equal(watcherCli(dir, '--worker-check').stdout, FAILING_LINE);
});

test('AC-19 watch.sh reports WORKER-CHECK-FAILING once, and a failed snapshot read does not repeat the line', (t) => {
  const { home, program, watch } = gapFixture(t);
  const START = 1_800_000_000;
  watch(START, START + 120);
  failing(program, Date.now());
  assert.equal(watch(START + 120, START + 240), `EVENT\n> ${FAILING_LINE}`);
  writeFileSync(join(home, 'snapshot.sh'), 'exit 1\n');
  watch(START + 240, START + 360);
  assert.equal(readFileSync(join(program, 'last-snapshot.txt'), 'utf8').split('WORKER-CHECK-FAILING').length, 2, 'one line');
});

test('watch.sh prints each worker-check finding line, and keeps it in the heartbeat snapshot while unchanged', (t) => {
  const { program, watch } = gapFixture(t);
  const START = 1_800_000_000;
  const FINDING = 'EXPERIMENT-BUDGET TASK-7 attempt=1 runs=9/8 hours=0.5/4';
  watch(START, START + 120);
  mkdirSync(join(program, 'events'));
  writeFileSync(join(program, 'events', 'worker-check.md'), `# Worker check\n\nThe recurring worker check found these; act on each (worker-check.mjs explains each kind).\n\n- ${FINDING}\n`);
  assert.match(watch(START + 120, START + 240), new RegExp(`^EVENT\\n> event worker-check\\.md \\d+\\n> event worker-check\\.md ${FINDING}\\n$`));
  assert.match(watch(START + 240, START + 360), new RegExp(`^HEARTBEAT [^\\n]+\\nsession local active RUN\\nevent worker-check\\.md \\d+\\nevent worker-check\\.md ${FINDING}\\n$`));
});
