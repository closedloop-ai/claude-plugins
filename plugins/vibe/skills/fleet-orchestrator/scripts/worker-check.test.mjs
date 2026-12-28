import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { constants, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { workerCheckHeartbeat, workerCheckHandoff, workerCheckLock, WORKER_CHECK_RELEASE } from '../../../lib/fleet-orchestrator/scripts/worker-check-schedule.mjs';
import { readProcessIdentity, readProcessStart } from '../../../shared/process-identity.mjs';
import { once } from 'node:events';
import { bindChat, chatBinding, chatHome, programChats, programFor, refuseHeld, takenOver, unbindChat, unboundLine } from '../../../lib/fleet-orchestrator/scripts/chat-binding.mjs';
import { CLEANUP_EVENT, runCleanupPass } from './cleanup-pass.mjs';
import { acquireLoopLock, foldProblem, mergedIdleWriters, runWorkerCheck, unitFoldProblem, workerCheckFindings, workerCheckLoop } from './worker-check.mjs';
import { admitMeasurement, recordMeasurementStart, setMeasurementBudget } from '../../../lib/fleet-orchestrator/scripts/run-ledger.mjs';

import { unreapedGroup } from '../../vibe/scripts/process-gone-test-support.mjs';
import { EXCLUSIVE_RESERVATION } from '../../../lib/vibe/scripts/owned-state.mjs';

import { recordUsageReading } from '../../codex-fleet-monitor/scripts/usage-state.mjs';

const SCRIPT = fileURLToPath(new URL('./worker-check.mjs', import.meta.url));
const NOW = Date.parse('2026-11-30T12:00:00Z');
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const INTERVAL = 900;

/** A fleet home with program p1 (current unless `current` is false); returns `{ home, dir, env }`. */
function program(t, { current = true, config = '' } = {}) {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'worker-check-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'programs', 'p1');
  mkdirSync(dir, { recursive: true });
  mkdirSync(path.join(home, 'user'), { recursive: true });
  mkdirSync(path.join(home, 'locks'), { recursive: true });
  if (current) writeFileSync(path.join(home, 'current'), 'p1\n');
  if (config) writeFileSync(path.join(home, 'config.env'), config);
  const env = { ...process.env, HOME: path.join(home, 'user'), SLOT_LOCK_DIR: path.join(home, 'locks') };
  Reflect.deleteProperty(env, 'CLAUDE_CODE_SESSION_ID');
  Reflect.deleteProperty(env, 'CODEX_THREAD_ID');
  Reflect.deleteProperty(env, 'FLEET_HOME');
  return { home, dir, env };
}

const cli = (env, ...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env });
const writeBoard = (dir, board) => writeFileSync(path.join(dir, 'board.json'), JSON.stringify({ writers: {}, units: {}, placements: {}, ...board }));
const writeState = (dir, state) => writeFileSync(path.join(dir, 'worker-check-state.json'), JSON.stringify(state));
const board = (board) => ({ writers: {}, units: {}, placements: {}, ...board });
const state = (state = {}) => ({ tickets: {}, writers: {}, ...state });
const findings = (input) => workerCheckFindings({ now: NOW, intervalSeconds: INTERVAL, cap: 10, days: 2, state: state(), holders: [], activity: () => NOW, tree: () => ({ clean: true }), ...input });
/** A local writer working right now, started an hour ago. */
const working = (extra = {}) => ({ tickets: ['ISS-1'], worktree: '/work/w1', updatedAt: ago(1), startedAt: ago(60), ...extra });

test('worker check replays the assigned weekend backlog and reports a failed refresh as cached', t => {
  const { home, dir, env } = program(t, { config: 'HEAVY_SLOTS=2\n' });
  const scope = { namespace: 'orchard', operatorId: 'lark', repositories: ['flock/nest', 'flock/mill'], tickets: [], roots: ['ROOT-1'] };
  const documents = { 'ROOT-1': { id: 'root', slug: 'ROOT-1' } };
  const children = {};
  const blockers = {};
  const expected = [];
  const links = [];
  const page = (items, offset, total) => ({ items, offset, total, hasMore: offset + items.length < total,
    nextOffset: offset + items.length });
  for (let n = 10; n < 22; n++) {
    const id = `fruit-${n}`, slug = `TASK-${n}`, repo = n < 16 ? 'flock/mill' : 'flock/nest';
    documents[id] = { id, slug, repo, status: 'TODO', assigneeId: 'lark', projectId: n % 2 ? 'south' : 'north' };
    links.push({ linkType: 'PRODUCES', source: { id: 'root' }, target: { id, type: 'DOCUMENT', subtype: 'ISSUE' } });
    children[id] = { 0: page([], 0, 0) };
    blockers[id] = { 0: page([], 0, 0) };
    expected.push(`${repo}:${slug}`);
  }
  children.root = { 0: page(links.slice(0, 6), 0, 12), 6: page(links.slice(6), 6, 12) };
  const fixture = path.join(dir, 'tracker.json');
  const save = () => writeFileSync(fixture, JSON.stringify({ documents, children, blockers }));
  save();
  writeBoard(dir, { scope });
  const pass = () => cli(env, 'run', dir, '--tracker-fixture', fixture, '--now', new Date(NOW).toISOString());
  const matches = result => result.stdout.split('\n').filter(line => line.startsWith('IDLE-BACKLOG'));
  for (let index = 0; index < 2; index++) {
    const result = pass();
    assert.deepEqual(matches(result), ['IDLE-BACKLOG ' + expected.join(', ')], result.stderr);
  }
  writeFileSync(path.join(dir, 'config.env'), 'LOCAL_HEAVY_BARRED=1\n');
  assert.deepEqual(matches(pass()), []);
  rmSync(path.join(dir, 'config.env'));
  delete children.root[6];
  save();
  for (let index = 0; index < 2; index++) {
    const result = pass();
    assert.match(result.stdout, /^TRACKER-READ-FAILED incomplete tracker page for root at 6/m);
    assert.match(result.stdout, /^TRACKER-CACHED .*12 repository entries/m);
    assert.deepEqual(matches(result), []);
  }
  assert.ok(existsSync(path.join(home, 'locks')));
});

for (const exclusion of ['a staffed ticket', 'a cited hold', 'an open BLOCKS link', 'high usage guidance']) {
  test(`idle backlog handles ${exclusion}`, t => {
    const { dir, env } = program(t, { config: 'HEAVY_SLOTS=2\n' });
    const scope = { namespace: 'orchard', operatorId: 'lark', repositories: ['flock/nest'], tickets: [], roots: ['ROOT-1'] };
    const board = { scope };
    // A live provider can return an array of flat link rows after unwrapping data.
    const link = (id, linkType, sourceId, targetId) => ({ id, organizationId: 'orchard', linkType, sourceId, targetId,
      metadata: {}, createdAt: new Date(NOW).toISOString() });
    const fixture = { documents: {
      'ROOT-1': { slug: 'ROOT-1', id: 'root', type: 'PRD' },
      fruit: { slug: 'TASK-1', id: 'fruit', repo: 'flock/nest', type: 'FEATURE', status: 'TODO', assigneeId: 'lark' },
      fence: { slug: 'TASK-2', id: 'fence', status: 'IN_PROGRESS' },
    }, children: { root: [link('stem', 'PRODUCES', 'root', 'fruit')], fruit: [] }, blockers: { fruit: [] } };
    const file = path.join(dir, 'tracker.json');
    const run = () => {
      writeBoard(dir, board);
      writeFileSync(file, JSON.stringify(fixture));
      return cli(env, 'run', dir, '--tracker-fixture', file, '--now', new Date(NOW).toISOString());
    };
    assert.match(run().stdout, /^IDLE-BACKLOG flock\/nest:TASK-1$/m);
    if (exclusion === 'high usage guidance') {
      const reading = { machine: 'local', runtime: 'claude', status: 'ok', source: 'fixture', readAt: ago(1) };
      recordUsageReading(dir, { ...reading, line: 'claude-usage local session=unknown week=HIGH(90%) resets=Monday' });
      assert.match(run().stdout, /^IDLE-BACKLOG flock\/nest:TASK-1 .*Claude HIGH.*resets=Monday.*Monitoring/m);
      recordUsageReading(dir, { ...reading, readAt: ago(0), line: 'claude-usage local session=unknown week=under80%' });
      assert.match(run().stdout, /^IDLE-BACKLOG flock\/nest:TASK-1$/m);
      return;
    }
    if (exclusion === 'a staffed ticket') {
      const cwd = path.join(dir, 'checkout');
      board.writers = { finch: { repo: 'flock/nest', tickets: ['TASK-1'], worktree: cwd, runtime: 'claude', where: 'local' } };
      const sessions = path.join(dir, 'sessions');
      const turns = path.join(sessions, 'finch.claude', 'turns');
      mkdirSync(turns, { recursive: true });
      writeFileSync(path.join(sessions, 'finch.json'), JSON.stringify({ runtime: 'claude', cwd, threadId: 'fixture-thread' }));
      writeFileSync(path.join(turns, `${NOW}-start.jsonl`), '{"type":"result","subtype":"success"}\n');
    } else if (exclusion === 'a cited hold') {
      const citation = '- Ruling 2026-11-30 (operator message): "Hold TASK-1 before continuing"';
      writeFileSync(path.join(dir, 'rulings.md'), citation + '\n');
      board.eligibility = { 'flock/nest#fruit': { hold: { action: 'hold', citation } } };
    } else {
      fixture.blockers.fruit = [link('barrier', 'BLOCKS', 'fence', 'fruit')];
    }
    const result = run();
    assert.doesNotMatch(result.stdout, /^IDLE-BACKLOG /m);
    assert.doesNotMatch(result.stdout, /TRACKER-READ-FAILED|WRITER-STAFFING-UNKNOWN|TRACKER-RULING-UNVERIFIED/);
  });
}

test('a remote host that never answers is asked once, and a ruling recorded meanwhile is the named reason', t => {
  const { home, dir, env } = program(t, { config: 'REMOTE_HOST=box\nREMOTE_STATE_DIR=/srv/state\n' });
  const bin = path.join(home, 'bin');
  const calls = path.join(home, 'ssh-calls');
  const rulings = path.join(dir, 'rulings.md');
  mkdirSync(bin);
  const ssh = extra => writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\necho call >> '${calls}'\n${extra}\nexit 255\n`, { mode: 0o700 });
  env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  const tracker = path.join(dir, 'tracker.json');
  writeFileSync(tracker, JSON.stringify({ documents: { 'TASK-1': { id: 'fruit', slug: 'TASK-1', repo: 'flock/nest', status: 'TODO', assigneeId: 'lark' } },
    children: { fruit: [] }, blockers: { fruit: [] } }));
  const writers = Object.fromEntries(['finch', 'wren', 'robin'].map(name =>
    [name, { repo: 'flock/nest', tickets: ['TASK-1'], worktree: `/srv/${name}`, runtime: 'claude', where: 'remote' }]));
  writeBoard(dir, { scope: { namespace: 'orchard', operatorId: 'lark', repositories: ['flock/nest'], tickets: ['TASK-1'], roots: [] },
    priority: { order: ['assigned-existing'], baseline: ['flock/nest#fruit'], version: 1 }, writers });
  ssh('');
  assert.doesNotMatch(cli(env, 'run', dir, '--tracker-fixture', tracker).stdout, /TRACKER-READ-FAILED/);
  const note = () => {
    writeFileSync(calls, '');
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./board.mjs', import.meta.url)), dir, 'priority-note', 'finch'], { encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
    return result.stderr;
  };
  assert.match(note(), /^PRIORITY-SNAPSHOT finch/m);
  assert.equal(readFileSync(calls, 'utf8'), 'call\n');
  ssh(`echo '- Note: added meanwhile' >> '${rulings}'`);
  const changed = note();
  assert.match(changed, /^PRIORITY-UNVERIFIED finch: the board or the rulings changed during this check, so nothing was compared$/m);
  assert.doesNotMatch(changed, /no readable worker-check snapshot/);
});

test('worker check publishes an over-budget measurement from the run ledger', async t => {
  const { dir, env } = program(t);
  const subject = { ticket: 'TASK-1', attempt: 1 };
  await setMeasurementBudget(dir, { runs: 1, hours: 4 });
  for (const executionId of ['first', 'second']) {
    await admitMeasurement(dir, { ...subject, executionId, now: NOW });
    await recordMeasurementStart(dir, { executionId, now: NOW });
  }
  const result = cli(env, 'run', dir, '--now', new Date(NOW).toISOString());
  assert.match(result.stdout, /^EXPERIMENT-BUDGET TASK-1 attempt=1 runs=2\/1 hours=0\/4$/m);
  assert.match(readFileSync(path.join(dir, 'events', 'worker-check.md'), 'utf8'), /^- EXPERIMENT-BUDGET TASK-1/m);
});

test('slot capacity distinguishes a partial lock, a full host and another free slot', t => {
  const { home, env } = program(t);
  const slot = fileURLToPath(new URL('./slot-lock.sh', import.meta.url));
  const inspect = cap => spawnSync('bash', [slot, '--capacity', String(cap)], { env, encoding: 'utf8' }).stdout.trim();
  const lock = path.join(home, 'locks', 'heavy-1.lock');
  mkdirSync(lock);
  assert.equal(inspect(1), 'unknown');
  assert.equal(inspect(2), 'available');
  writeFileSync(path.join(lock, 'pid'), String(process.pid) + '\n');
  const born = spawnSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(path.join(lock, 'process-start'), born + '\n');
  assert.equal(inspect(1), 'unavailable');
});

test('AC 18 a live writer with fresh activity, a running step and an ETA ahead has no finding', () => {
  const result = findings({
    board: board({ writers: { w1: working() } }),
    state: state({ writers: { w1: { eta: new Date(NOW + 60 * 60_000).toISOString() } } }),
    holders: [{ owner: 'w1 lane node', cwd: '/work/w1' }],
  });
  assert.deepEqual(result, []);
});

test('AC 18 liveness: a writer with no board update, head move or worktree change for two intervals is WRITER-QUIET', () => {
  const quiet = { tickets: ['ISS-1'], worktree: '/work/w1', updatedAt: ago(31), headAt: ago(40), startedAt: ago(60) };
  const result = findings({ board: board({ writers: { w1: quiet } }), activity: () => NOW - 31 * 60_000 });
  assert.ok(result.includes('WRITER-QUIET w1: no board update, head move or worktree change for over 30m; check the writer is alive'), result.join('\n'));
  // Any one recent sign of life clears it: the worktree changed a minute ago.
  assert.ok(!findings({ board: board({ writers: { w1: quiet } }), activity: () => NOW - 60_000 }).some((line) => line.startsWith('WRITER-QUIET')));
});

test('AC 18 work running: a local writer with no slot-held step and no worktree change for an interval is NOTHING-RUNNING', () => {
  const result = findings({ board: board({ writers: { w1: working() } }), activity: () => NOW - 16 * 60_000 });
  assert.ok(result.includes('NOTHING-RUNNING w1: no slot-held step and no worktree change for over 15m; check work is running for it'), result.join('\n'));
  const running = findings({ board: board({ writers: { w1: working() } }), activity: () => NOW - 16 * 60_000, holders: [{ owner: 'w1 e2e', cwd: '/elsewhere' }] });
  assert.ok(!running.some((line) => line.startsWith('NOTHING-RUNNING')), 'a slot step owned by the writer counts as running');
});

test('AC 18 waste: a slot-held step in a dirty worktree cannot be credited and is WASTE-UNCREDITED', () => {
  const input = { board: board({ writers: { w1: working() } }), holders: [{ owner: 'lane', cwd: '/work/w1/plugins' }] };
  assert.ok(findings({ ...input, tree: () => ({ clean: false }) }).some((line) => line.startsWith('WASTE-UNCREDITED w1: a slot-held step runs in its dirty worktree')));
  assert.ok(!findings({ ...input, tree: () => ({ clean: true }) }).some((line) => line.startsWith('WASTE-UNCREDITED')));
});

test('AC 18 waste: a lane run again after it was reused is WASTE-RERUN, and repeated refusals on a broken route are WASTE-RETRY', () => {
  const seen = [];
  const waste = (worktree) => {
    seen.push(worktree);
    return { reruns: [{ command: 'pnpm lint', from: 'a'.repeat(40) }], retries: [{ command: 'pnpm test', code: 78, count: 3 }] };
  };
  const result = findings({ board: board({ writers: { w1: working() } }), holders: [{ owner: 'w1 lane', cwd: '/elsewhere' }], waste });
  assert.deepEqual(seen, ['/work/w1']);
  assert.ok(result.includes(`WASTE-RERUN w1: pnpm lint ran again although check --reuse-unaffected had reused it from ${'a'.repeat(12)}; reuse unaffected lanes instead of running them again`), result.join('\n'));
  assert.ok(result.includes('WASTE-RETRY w1: pnpm test was refused 3 times with exit 78 on a route that cannot work until changed; fix or move the route before trying again'), result.join('\n'));
  const remote = findings({ board: board({ writers: { w1: working({ where: 'remote' }) } }), holders: [{ owner: 'w1 lane', cwd: '/elsewhere' }], waste });
  assert.ok(!remote.some((line) => line.startsWith('WASTE-RE')), 'a remote writer worktree is read on its own host, never here');
});

test('AC 18 waste: the default reads the worktree git dir lane records and background logs', (t) => {
  const worktree = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'worker-check-waste-')));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['init', '--quiet', worktree]).status, 0);
  const gitDir = path.join(worktree, '.git');
  writeFileSync(path.join(gitDir, 'vibe-lane-results.json'), JSON.stringify([
    { command: 'pnpm lint', result: 'pass', rerunOf: { reusedFrom: 'b'.repeat(40) } },
    { command: 'pnpm unit', result: 'pass' },
  ]));
  mkdirSync(path.join(gitDir, 'vibe-lane-runs'));
  writeFileSync(path.join(gitDir, 'vibe-lane-runs', '1-1.log'), 'REFUSED-LANE pnpm e2e (fleet slot exit 74: the remote shipment failed to unpack or install)\n');
  writeFileSync(path.join(gitDir, 'vibe-lane-runs', '2-1.log'), 'REFUSED-LANE pnpm e2e (fleet slot exit 74: the remote shipment failed to unpack or install)\nREFUSED-LANE pnpm unit (fleet slot exit 4: load)\n');
  const result = findings({ board: board({ writers: { w1: working({ worktree }) } }), holders: [{ owner: 'w1 lane', cwd: '/elsewhere' }], waste: undefined });
  assert.deepEqual(result.filter((line) => line.startsWith('WASTE-RE')), [
    `WASTE-RERUN w1: pnpm lint ran again although check --reuse-unaffected had reused it from ${'b'.repeat(12)}; reuse unaffected lanes instead of running them again`,
    'WASTE-RETRY w1: pnpm e2e was refused 2 times with exit 74 on a route that cannot work until changed; fix or move the route before trying again',
  ]);
});

test('AC 18 ETA drift: more than 30 minutes past the recorded ETA without push-ready is ETA-DRIFT', () => {
  const eta = (minutes) => state({ writers: { w1: { eta: ago(minutes) } } });
  const input = { board: board({ writers: { w1: working() } }), holders: [{ owner: 'w1', cwd: '' }] };
  assert.ok(findings({ ...input, state: eta(31) }).includes(`ETA-DRIFT w1: more than 30m past its ETA ${ago(31)}; ask for a new ETA or unblock it`));
  assert.ok(!findings({ ...input, state: eta(30) }).some((line) => line.startsWith('ETA-DRIFT')), '30 minutes is not over 30');
  assert.ok(!findings({ board: board({ writers: { w1: working({ ready: 'abc1234' }) } }), state: eta(90) }).some((line) => line.startsWith('ETA-DRIFT')), 'a push-ready writer has met its ETA');
});

test('AC 18 retired and DONE writers are not checked', () => {
  const stale = { tickets: ['ISS-1'], worktree: '/work/w1', updatedAt: ago(600), startedAt: ago(9000) };
  assert.deepEqual(findings({ board: board({ writers: { w1: { ...stale, retiredAt: ago(1) }, w2: { ...stale, status: 'done' } } }), activity: () => 0 }), []);
});

test('AC 148 only skips a merged writer with a readable, clean worktree at the merged head', () => {
  const repo = 'example/widgets';
  const head = 'f'.repeat(40);
  const merged = { repo, head, branch: 'topic', mergedAt: ago(30) };
  const row = (name, pr) => working({ worktree: `/work/${name}`, repo, pr, branch: 'topic', startedAt: ago(4000) });
  const writers = {
    idle: row('idle', 1),
    dirty: row('dirty', 2),
    unpushed: row('unpushed', 3),
    unreadable: row('unreadable', 4),
    noPull: row('noPull'),
    remote: { ...row('remote', 5), where: 'remote', mergedPulls: [{ ...merged, number: 5 }] },
    unreadableTree: row('unreadableTree', 6),
  };
  const input = board({ writers });
  const calls = [];
  const options = {
    now: NOW, cache: new Map(),
    tree: file => file.endsWith('/unreadableTree') ? null
      : { clean: !file.endsWith('/dirty'), head: file.endsWith('/unpushed') ? 'b'.repeat(40) : head },
    remote: () => ({ clean: true, head }),
    readPull: ({ pr }) => {
      calls.push(pr);
      if (pr === 4) throw new Error('read failed');
      return { ...merged, number: pr };
    },
  };
  const idle = mergedIdleWriters(input, options);
  assert.deepEqual(idle, new Set(['idle', 'remote']));
  const checked = findings({ board: input, idle, remote: () => null })
    .map(line => /^SCOPE-FREEZE (\w+):/.exec(line)?.[1]).filter(Boolean);
  assert.deepEqual(checked, ['dirty', 'noPull', 'unpushed', 'unreadable', 'unreadableTree']);
  assert.deepEqual(mergedIdleWriters(input, { ...options, now: NOW + INTERVAL * 1000 }), idle);
  assert.deepEqual(calls, [1, 2, 3, 4, 6]);
});

test('AC 148 checks a removed worktree for newer commits in the retained checkout', t => {
  const { dir } = program(t);
  const repo = 'example/widgets';
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  git('init', '--quiet');
  git('remote', 'add', 'origin', `https://github.com/${repo}.git`);
  const commit = subject => git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@fixture',
    'commit', '--quiet', '--allow-empty', '-m', subject);
  commit('Merged head');
  const head = git('rev-parse', 'HEAD');
  const root = path.join(dir, '.claude', 'worktrees');
  mkdirSync(root, { recursive: true });
  const removed = path.join(root, 'removed');
  git('worktree', 'add', '--quiet', '-b', 'removed', removed);
  git('worktree', 'remove', removed);
  commit('Unpushed change');
  git('branch', 'ahead');
  const row = (branch, pr, extra = {}) => working({ repo, branch, pr, worktree: path.join(root, branch), ...extra });
  const present = path.join(root, 'unreadable');
  mkdirSync(present);
  const input = board({ writers: {
    removed: row('removed', 1), deletedBranch: row('deleted-branch', 2), ahead: row('ahead', 3),
    unreadable: row('unreadable', 4), remote: row('removed', 5, { where: 'remote' }),
    closed: row('closed', 6),
  } });
  const idle = mergedIdleWriters(input, {
    now: NOW, cache: new Map(), tree: () => null, remote: () => { throw new Error('host unreadable'); },
    readPull: row => row.pr === 6 ? null : { ...row, head, mergedAt: ago(30), state: 'MERGED' },
  });
  assert.deepEqual(idle, new Set(['removed', 'deletedBranch']));
});

test('AC 148 bounds merge reads and gives unchecked PRs the next pass', () => {
  const writers = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`w${i}`, working({ repo: 'example/widgets', pr: i + 1 })]));
  const calls = [];
  const options = { now: NOW, cache: new Map(), readPull: ({ pr }) => { calls.push(pr); return null; } };
  const input = board({ writers });
  for (let pass = 0; pass < 3; pass++) {
    const before = calls.length;
    assert.deepEqual(mergedIdleWriters(input, { ...options, now: NOW + pass * INTERVAL * 1000 }), new Set());
    assert.ok(calls.length - before <= 6);
  }
  assert.deepEqual(calls, Array.from({ length: 14 }, (_, i) => i + 1));
});

test('AC 22 a filed ticket with no writer and no start time is flagged UNWORKED; a recorded start is reported to the operator', () => {
  const filed = (record) => findings({ board: board(), state: state({ tickets: { 'ISS-7': { filed: true, ...record } } }) });
  assert.deepEqual(filed({}), ['UNWORKED ISS-7: no live writer and no recorded start time; start a writer or record one with worker-check.mjs ticket <orchDir> ISS-7 --start <iso>']);
  const later = new Date(NOW + 3_600_000).toISOString();
  assert.deepEqual(filed({ start: later }), [`WAITING ISS-7 starts ${later}: no live writer yet; tell the operator when it starts`]);
  assert.deepEqual(filed({ start: ago(5) }), [`UNWORKED ISS-7: no live writer and its recorded start ${ago(5)} has passed; start a writer`]);
  assert.deepEqual(filed({ closed: true }), [], 'a closed ticket is not open');
});

test('AC 21 a ticket the program holds (placement or open unit) with no live writer is UNWORKED; one a retired writer delivered is finished', () => {
  const held = board({ placements: { 'ISS-8': { placement: 'local' } }, units: { u: { tickets: ['ISS-9'] } } });
  assert.deepEqual(findings({ board: held }).map((line) => line.split(':')[0]), ['UNWORKED ISS-8', 'UNWORKED ISS-9']);
  const delivered = board({ placements: { 'ISS-8': { placement: 'local' } }, writers: { w0: { tickets: ['ISS-8'], retiredAt: ago(10) } } });
  assert.deepEqual(findings({ board: delivered }), []);
});

test('AC 22 a ticket at 11 fixes is flagged OVER-CAP, and so is its writer\'s pull request', () => {
  const result = findings({ board: board({ writers: { w1: working() } }), state: state({ tickets: { 'ISS-1': { fixes: 11 } } }), holders: [{ owner: 'w1', cwd: '' }] });
  assert.deepEqual(result, [
    'OVER-CAP-PR w1: its pull request carries 11 fixes (ISS-1), over the cap of 10; freeze it and file the rest as a new ticket',
    'OVER-CAP ISS-1: 11 fixes, over the cap of 10; freeze it and file the rest as a new ticket',
  ]);
});

test('AC 22 a ticket with a writer under the cap is not flagged', () => {
  const input = { board: board({ writers: { w1: working() }, placements: { 'ISS-2': {} } }), holders: [{ owner: 'w1', cwd: '' }] };
  const result = findings({ ...input, state: state({ tickets: { 'ISS-1': { fixes: 10 } } }) });
  // The pass ran: the unworked ISS-2 beside it is flagged.
  assert.deepEqual(result, ['UNWORKED ISS-2: no live writer and no recorded start time; start a writer or record one with worker-check.mjs ticket <orchDir> ISS-2 --start <iso>']);
});

test('AC 21 a pull request whose tickets together pass the cap is OVER-CAP-PR', () => {
  const writer = working({ tickets: ['ISS-1', 'ISS-2'] });
  const result = findings({ board: board({ writers: { w1: writer } }), state: state({ tickets: { 'ISS-1': { fixes: 6 }, 'ISS-2': { fixes: 5 } } }), holders: [{ owner: 'w1', cwd: '' }] });
  assert.deepEqual(result, ['OVER-CAP-PR w1: its pull request carries 11 fixes (ISS-1, ISS-2), over the cap of 10; freeze it and file the rest as a new ticket']);
});

test('AC 21 a writer past the configured days without push-ready is reported for a scope freeze', () => {
  const input = { holders: [{ owner: 'w1', cwd: '' }] };
  const old = (extra) => board({ writers: { w1: working({ startedAt: ago(2 * 24 * 60 + 1), ...extra }) } });
  assert.ok(findings({ ...input, board: old() }).includes('SCOPE-FREEZE w1: over 2 days without a push-ready head; freeze its scope and file the rest as new tickets'));
  assert.ok(!findings({ ...input, board: old({ ready: 'abc1234' }) }).some((line) => line.startsWith('SCOPE-FREEZE')));
  assert.ok(!findings({ ...input, board: old(), days: 3 }).some((line) => line.startsWith('SCOPE-FREEZE')), 'the configured days apply');
  // A row from before startedAt: its open unit's start, else the recorded start, else START-UNKNOWN.
  const legacy = working({ startedAt: undefined });
  assert.ok(findings({ ...input, board: board({ writers: { w1: legacy }, units: { u: { tickets: ['ISS-1'], writer: 'w1', at: ago(3 * 24 * 60) } } }) }).some((line) => line.startsWith('SCOPE-FREEZE w1')));
  assert.ok(findings({ ...input, board: board({ writers: { w1: legacy } }) }).includes('START-UNKNOWN w1: record when it started with worker-check.mjs writer <orchDir> w1 --started <iso>'));
});

test('a push-ready writer can take a fold within the fix cap', () => {
  const inFlight = board({ writers: { w1: working({ ready: 'abc1234' }) } });
  assert.equal(foldProblem({ board: inFlight, state: state(), cap: 10, writer: 'w1', tickets: ['ISS-1'], fixes: 1 }), null);
  const open = board({ writers: { w1: working({ tickets: ['ISS-1', 'ISS-2'] }) } });
  assert.equal(foldProblem({ board: open, state: state({ tickets: { 'ISS-1': { fixes: 9 } } }), cap: 10, writer: 'w1', tickets: ['ISS-1'], fixes: 2 }),
    'FOLD-REFUSED ISS-1: it would carry 11 fixes, over the cap of 10; file it as a new ticket');
  assert.equal(foldProblem({ board: open, state: state({ tickets: { 'ISS-1': { fixes: 9 } } }), cap: 10, writer: 'w1', tickets: ['ISS-3'] }),
    "FOLD-REFUSED ISS-3: writer w1's pull request would carry 11 fixes, over the cap of 10; file it as a new ticket");
  assert.equal(foldProblem({ board: open, state: state({ tickets: { 'ISS-1': { fixes: 8 } } }), cap: 10, writer: 'w1', tickets: ['ISS-3'] }), null, 'a fold that reaches the cap is allowed');
});

test('worker-check.mjs counts fixes folded into a push-ready writer', (t) => {
  const { dir, env } = program(t);
  writeBoard(dir, { writers: { w1: working({ ready: 'abc1234' }) } });
  writeState(dir, { tickets: { 'ISS-1': { fixes: 3 } } });
  const folded = cli(env, 'fold', dir, 'ISS-1', '--fixes', '2');
  assert.equal(folded.status, 0, folded.stderr);
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'worker-check-state.json'), 'utf8')).tickets['ISS-1'].fixes, 5);
  const over = cli(env, 'fold', dir, 'ISS-1', '--fixes', '6');
  assert.equal(over.status, 1);
  assert.match(over.stdout, /^FOLD-REFUSED ISS-1: it would carry 11 fixes, over the cap of 10/);
  // Raising an in-flight ticket's count by hand would skip these checks.
  assert.match(cli(env, 'ticket', dir, 'ISS-1', '--fixes', '20').stderr, /in flight with w1; add fixes to it with worker-check.mjs fold/);
  assert.match(cli(env, 'fold', dir, 'ISS-9').stderr, /ISS-9 has no live writer, so it is not in flight/);
});

test('AC 21 FLEET_FIX_CAP in config.env sets the cap board.mjs unit folds are held to', (t) => {
  const { dir } = program(t, { config: 'FLEET_FIX_CAP=3\n' });
  writeState(dir, { tickets: { 'ISS-1': { fixes: 2 } } });
  const current = board({ writers: { w1: working() } });
  assert.match(unitFoldProblem(dir, current, 'w1', ['ISS-2', 'ISS-3']), /FOLD-REFUSED ISS-2, ISS-3: writer w1's pull request would carry 4 fixes, over the cap of 3/);
  assert.equal(unitFoldProblem(dir, current, 'w1', ['ISS-2']), null);
  assert.equal(unitFoldProblem(dir, current, null, ['ISS-2']), null, 'a unit with no writer is not in flight');
});

test('AC 18 a pass writes a timestamped heartbeat to the program dir and its findings to events/worker-check.md', async (t) => {
  const { dir } = program(t, { config: 'WORKER_CHECK_SECONDS=600\n' });
  writeState(dir, { tickets: { 'ISS-7': { filed: true } } });
  const { findings: found, error } = await runWorkerCheck(dir, { now: NOW, holders: [], passes: 3 });
  assert.equal(error, null);
  assert.deepEqual(found.map((line) => line.split(':')[0]), ['UNWORKED ISS-7']);
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'worker-check.json'), 'utf8')),
    { at: '2026-11-30T12:00:00.000Z', pid: process.pid, intervalSeconds: 600, passes: 3, findings: 1, lastError: null });
  assert.match(readFileSync(path.join(dir, 'events', 'worker-check.md'), 'utf8'), /^# Worker check\n[\s\S]*\n- UNWORKED ISS-7: /);
  writeState(dir, { tickets: { 'ISS-7': { filed: true, closed: true } } });
  await runWorkerCheck(dir, { now: NOW + 1000, holders: [] });
  assert.equal(existsSync(path.join(dir, 'events', 'worker-check.md')), false, 'no findings removes the event');
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'worker-check.json'), 'utf8')).at, '2026-11-30T12:00:01.000Z');
});

test('AC 18 worker-check.mjs run prints the findings and exits 1 on any but WAITING', (t) => {
  const { dir, env } = program(t);
  writeState(dir, { tickets: { 'ISS-7': { filed: true, start: '2099-01-01T00:00:00Z' } } });
  const waiting = cli(env, 'run', dir);
  assert.equal(waiting.status, 0, waiting.stderr);
  assert.equal(waiting.stdout, 'WAITING ISS-7 starts 2099-01-01T00:00:00Z: no live writer yet; tell the operator when it starts\nworker-check: 1 finding(s)\n');
  assert.equal(cli(env, 'ticket', dir, 'ISS-8', '--filed').status, 0);
  const unworked = cli(env, 'run', dir);
  assert.equal(unworked.status, 1);
  assert.match(unworked.stdout, /^UNWORKED ISS-8: /m);
});

test("recording a new ETA refreshes only that writer's findings before the next pass", async (t) => {
  const { dir, env } = program(t);
  const eta = ago(90);
  writeBoard(dir, { writers: { w1: working({ worktree: null }), w2: working({ worktree: null }) } });
  writeState(dir, { writers: { w1: { eta }, w2: { eta } } });
  await runWorkerCheck(dir, { now: NOW, holders: [], waiters: [] });
  await runWorkerCheck(dir, { now: NOW, holders: [], waiters: [], problem: "fixture queue failure" });
  const reports = ["worker-check.md", "worker-check-error.md"].map(file => path.join(dir, "events", file));
  for (const report of reports) assert.match(readFileSync(report, "utf8"), /ETA-DRIFT w1:/);

  // A live holder outlasts the CLI's wait. The record still updates and the holder keeps its lock.
  const lock = path.join(dir, "worker-check-files.lock");
  mkdirSync(lock);
  writeFileSync(path.join(lock, "owner.json"), JSON.stringify({ pid: process.pid, token: "fixture-holder" }));
  const result = cli(env, "writer", dir, "w1", "--eta", "2099-01-01T00:00:00Z");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(readFileSync(path.join(lock, "owner.json"), "utf8")).token, "fixture-holder");
  for (const report of reports) {
    const text = readFileSync(report, "utf8");
    assert.doesNotMatch(text, /ETA-DRIFT w1:/);
    assert.match(text, /ETA-DRIFT w2:/);
  }
  assert.match(readFileSync(reports[1], "utf8"), /fixture queue failure/);
});

test('AC 18 the loop takes the lock, runs while its program is open and releases the lock when it stops', async (t) => {
  const { dir, env } = program(t);
  assert.equal(await workerCheckLoop(dir, { passes: 1, env }), 0);
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'worker-check.json'), 'utf8')).passes, 1);
  assert.equal(existsSync(path.join(dir, 'worker-check.lock')), false);
});

test('recurring pruning preserves resumable chats, enables takeover, and deletes only confirmed absent sessions', async (t) => {
  const priorTimezone = process.env.TZ;
  process.env.TZ = 'Etc/GMT+6';
  t.after(() => {
    if (priorTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = priorTimezone;
  });
  const { home, dir, env } = program(t);
  env.CLAUDE_CONFIG_DIR = path.join(env.HOME, '.claude');
  const registry = path.join(env.CLAUDE_CONFIG_DIR, 'sessions');
  mkdirSync(registry, { recursive: true });
  const receipt = (pid, sessionId, directory = registry) => {
    const procStart = readProcessStart(pid, { env: { ...env, TZ: 'UTC' } });
    assert.ok(procStart, 'the holder has an observable process birth time');
    const file = path.join(directory, `${pid}.json`);
    writeFileSync(file, JSON.stringify({ pid, procStart, pidDomain: process.platform, sessionId }));
    return file;
  };
  const child = async () => {
    const holder = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
    t.after(() => holder.stdin.end());
    await once(holder, 'spawn');
    return holder;
  };
  const ended = await child();
  const former = await child();
  const resumed = await child();
  const endedFile = receipt(ended.pid, 'ended-chat');
  const formerFile = receipt(former.pid, 'shared-chat');
  receipt(process.pid, 'live-chat');
  for (const [name, chat] of [['p1', 'ended-chat'], ['shared', 'shared-chat'], ['live', 'live-chat']]) {
    mkdirSync(path.join(home, 'programs', name), { recursive: true });
    bindChat(chat, home, name, { ...env, CLAUDE_CODE_SESSION_ID: chat });
  }
  const defaultHome = path.join(env.HOME, 'fleet-orchestrator');
  const secondHome = path.join(env.HOME, 'second-fleet');
  mkdirSync(path.join(defaultHome, 'programs', 'other'), { recursive: true });
  writeFileSync(path.join(defaultHome, 'current'), 'other\n');
  mkdirSync(path.join(secondHome, 'programs', 'mine'), { recursive: true });
  writeFileSync(path.join(secondHome, 'current'), 'mine\n');
  const project = path.join(env.CLAUDE_CONFIG_DIR, 'projects', 'fixture');
  mkdirSync(project, { recursive: true });
  writeFileSync(path.join(project, 'chat-a.jsonl'), '{}\n');
  receipt(ended.pid, 'chat-a');
  bindChat('chat-a', secondHome, 'mine', { ...env, CLAUDE_CODE_SESSION_ID: 'chat-a' });
  const chatAProgram = () => programFor(chatHome('chat-a', env), 'chat-a', env);
  assert.equal(chatHome('chat-a', env), secondHome);
  assert.deepEqual(chatAProgram(), { program: 'mine', source: 'bound' });

  const unreadableConfig = path.join(env.HOME, 'unreadable-config');
  const unreadableRegistry = path.join(unreadableConfig, 'sessions');
  mkdirSync(unreadableRegistry, { recursive: true });
  writeFileSync(path.join(unreadableConfig, 'projects'), 'not a directory');
  mkdirSync(path.join(home, 'programs', 'unknown'), { recursive: true });
  const unreadableFile = receipt(former.pid, 'unreadable-chat', unreadableRegistry);
  bindChat('unreadable-chat', home, 'unknown', { ...env, CLAUDE_CONFIG_DIR: unreadableConfig, CLAUDE_CODE_SESSION_ID: 'unreadable-chat' });

  const resumedFile = receipt(resumed.pid, 'shared-chat'); // A second process resumed the same session.
  const unreadableHolder = path.join(registry, '2147483647.json');
  writeFileSync(unreadableHolder, JSON.stringify({ sessionId: 'shared-chat' }));
  for (const [holder, files] of [[ended, [endedFile]], [former, [formerFile, unreadableFile]]]) {
    const exited = once(holder, 'exit');
    holder.stdin.end();
    await exited;
    for (const file of files) rmSync(file);
  }

  assert.equal(await workerCheckLoop(dir, { passes: 1, env: { ...env, CLAUDE_CODE_SESSION_ID: 'ended-chat' } }), 0);
  assert.deepEqual(programChats(home, 'p1', env), []);
  assert.equal(chatBinding('ended-chat', env), null, 'an absent transcript permits deletion');
  assert.deepEqual(programChats(home, 'live', env), ['live-chat']);
  assert.deepEqual(programChats(home, 'shared', env), ['shared-chat']);
  assert.equal(chatBinding('unreadable-chat', env)?.program, 'unknown', 'an unreadable transcript directory preserves the binding');
  const report = readFileSync(path.join(dir, 'vibe-policy-advisories.jsonl'), 'utf8');
  assert.doesNotMatch(report, /"code":"BINDING_HOLDER_AMBIGUOUS".*shared-chat/);
  assert.deepEqual(chatBinding('shared-chat', env)?.claude.holders.map(holder => holder.pid), [resumed.pid]);
  rmSync(resumedFile);
  assert.deepEqual(programChats(home, 'shared', env), ['shared-chat'], 'the recorded resumed holder survives loss of its native receipt');
  assert.match(report, /"code":"BINDING_HOLDER_AMBIGUOUS".*unreadable-chat/);

  assert.equal(chatHome('chat-a', env), secondHome);
  assert.deepEqual(chatAProgram(), { program: 'mine', source: 'bound' }, 'resume keeps its own program in the second home');
  assert.deepEqual(programChats(secondHome, 'mine', env), []);
  assert.deepEqual(refuseHeld('chat-b', secondHome, 'mine', env), []);
  assert.deepEqual(programFor(secondHome, 'chat-b', env), { program: 'mine', source: 'current' }, 'the ended chat is not listed as a holder');
  receipt(resumed.pid, 'chat-a');
  assert.deepEqual(programChats(secondHome, 'mine', env), ['chat-a'], 'a new live process reactivates its hold');
  assert.throws(() => refuseHeld('chat-b', secondHome, 'mine', env), /HELD.*chat-a/);
  const resumedExit = once(resumed, 'exit');
  resumed.stdin.end();
  await resumedExit;
  rmSync(resumedFile);
  assert.deepEqual(programChats(home, 'shared', env), ['shared-chat'], 'the unreadable holder is ambiguous once the live holder exits');
  rmSync(unreadableHolder);
  assert.deepEqual(programChats(home, 'shared', env), [], 'the resumed chat is gone once all holders are confirmed dead');
  assert.deepEqual(bindChat('chat-b', secondHome, 'mine', env), ['chat-a'], 'ended holders can be replaced without a takeover flag');
  assert.equal(takenOver('chat-a', env)?.takenBy, 'chat-b');
  assert.equal(chatHome('chat-a', env), secondHome);
  assert.deepEqual(chatAProgram(), { program: null, current: 'mine', owners: ['chat-b'] });
  assert.match(unboundLine(secondHome, chatAProgram(), env), /^UNBOUND: .*is bound to chat chat-b /);
  unbindChat('chat-b', env);
  assert.match(unboundLine(secondHome, chatAProgram(), env), /^UNBOUND: this chat no longer holds mine/);
});

test('AC 18 the loop stops on its own once its program is closed, and a second loop leaves a live one alone', async (t) => {
  const closed = program(t, { current: false });
  assert.equal(await workerCheckLoop(closed.dir, { passes: 1, env: closed.env }), 0);
  assert.equal(existsSync(path.join(closed.dir, 'worker-check.json')), false, 'a closed program gets no pass');
  const open = program(t);
  writeFileSync(path.join(open.dir, 'worker-check.lock'), JSON.stringify({ pid: process.pid, identity: readProcessIdentity(process.pid) }));
  assert.equal(await workerCheckLoop(open.dir, { passes: 1, env: open.env }), 0);
  assert.equal(existsSync(path.join(open.dir, 'worker-check.json')), false, 'the live loop keeps the program');
  assert.equal(JSON.parse(readFileSync(path.join(open.dir, 'worker-check.lock'), 'utf8')).pid, process.pid, 'the live loop keeps its lock');
});

test('AC 18 the loop exits within a poll once its program dir is removed mid-wait', async (t) => {
  const { dir, env, home } = program(t, { config: 'WORKER_CHECK_SECONDS=3600\n' });
  let calls = 0;
  const clock = () => { calls += 1; if (calls === 3) rmSync(home, { recursive: true, force: true }); return NOW; };
  assert.equal(await workerCheckLoop(dir, { env, pollMs: 1, clock }), 0);
});

/** A remote writer's worktree as its host reports it: changed a minute ago, clean, no lane waste, nothing running. */
const away = (extra = {}) => ({ activity: NOW - 60_000, clean: true, records: [], logs: [], holders: [], ...extra });
const remoteFindings = (read, input = {}) => findings({ board: board({ writers: { w1: working({ where: 'remote' }) } }), remote: () => read, ...input });

test('a local writer holding only a remote heavy slot is running', () => {
  const check = (owner) => findings({ board: board({ writers: { w1: working({ where: 'local' }) } }),
    activity: () => Date.parse(ago(26)), remoteHolders: [{ owner, cwd: '/remote/work/w1' }] });
  assert.deepEqual(check('w1 heavy lane'), []);
  assert.match(check('w10 heavy lane')[0], /^NOTHING-RUNNING w1:/);
});

test('AC 18 a remote writer is checked for running work like a local one', () => {
  const nothing = 'NOTHING-RUNNING w1: no slot-held step and no worktree change for over 15m; check work is running for it';
  assert.deepEqual(remoteFindings(away({ activity: NOW - 16 * 60_000 })), [nothing]);
  assert.deepEqual(remoteFindings(away()), []);
  assert.deepEqual(remoteFindings(away({ activity: NOW - 16 * 60_000, holders: [{ owner: 'w1 lane', inside: false }] })), [], 'a step its own host runs for it counts');
  assert.deepEqual(remoteFindings(away({ activity: NOW - 16 * 60_000, holders: [{ owner: 'w2 lane', inside: false }] })), [nothing], 'another writer\'s step does not');
});

test('AC 18 a remote writer is checked for lane waste like a local one', () => {
  const refusal = 'REFUSED-LANE pnpm e2e (fleet slot exit 74: the remote shipment failed to unpack or install)';
  const result = remoteFindings(away({ clean: false, holders: [{ owner: 'lane', inside: true }], records: [{ command: 'pnpm lint', rerunOf: { reusedFrom: 'b'.repeat(40) } }],
    logs: [{ at: Date.now(), text: refusal }, { at: Date.now(), text: refusal }, { at: Date.now() - 25 * 3_600_000, text: refusal }] }));
  assert.deepEqual(result.map((line) => line.split(':')[0]), ['WASTE-UNCREDITED w1', 'WASTE-RERUN w1', 'WASTE-RETRY w1']);
  assert.match(result[2], /pnpm e2e was refused 2 times with exit 74/);
});

test('AC 18 a remote read that fails is REMOTE-UNREADABLE, never silence', () => {
  const line = (why) => `REMOTE-UNREADABLE w1: its worktree could not be read on its host (${why}), so running work and waste are unchecked; check the host and the recorded worktree`;
  const refused = () => { throw new Error('ssh\nexit 255'); };
  assert.deepEqual(remoteFindings(null, { remote: refused }), [line('ssh exit 255')]);
  assert.deepEqual(remoteFindings(null), [line('unreadable reply')]);
  for (const broken of [{ activity: null }, { clean: 'yes' }, { records: null }, { logs: {} }, { holders: undefined }]) {
    assert.deepEqual(remoteFindings(away(broken)), [line('unreadable reply')], JSON.stringify(broken));
  }
  // A push-ready writer's lanes are still checked, so its unreadable worktree is still said.
  assert.deepEqual(findings({ board: board({ writers: { w1: working({ where: 'remote', ready: 'abc1234' }) } }), remote: refused }), [line('ssh exit 255')]);
});

test('AC 18 a pass reads a remote writer through its configured host', (t) => {
  const { home, dir, env } = program(t, { config: 'REMOTE_HOST=box\n' });
  const worktree = path.join(home, 'remote tree');
  const git = (...args) => assert.equal(spawnSync('git', ['-C', worktree, ...args]).status, 0);
  mkdirSync(worktree);
  git('init', '--quiet');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '--allow-empty', '-m', 'one');
  writeFileSync(path.join(worktree, 'dirty.txt'), 'x');
  mkdirSync(path.join(worktree, '.git', 'vibe-lane-runs'));
  for (const name of ['1.log', '2.log']) writeFileSync(path.join(worktree, '.git', 'vibe-lane-runs', name), 'noise\nREFUSED-LANE pnpm e2e (fleet slot exit 74: the remote shipment failed)\n');
  writeFileSync(path.join(worktree, '.git', 'vibe-lane-results.json'), JSON.stringify([{ command: 'pnpm lint', rerunOf: { reusedFrom: 'b'.repeat(40) } }]));
  const lock = path.join(home, 'remote-locks', 'heavy-1.lock');
  mkdirSync(lock, { recursive: true });
  for (const [name, value] of Object.entries({ pid: process.pid, owner: 'lane', cwd: worktree })) writeFileSync(path.join(lock, name), String(value));
  const bin = path.join(home, 'bin');
  mkdirSync(bin);
  // The host's login shell prints a greeting; only the reply after its marker is read.
  writeFileSync(path.join(bin, 'ssh'), `#!/usr/bin/env bash\necho "welcome {"\nexport SLOT_LOCK_DIR='${path.dirname(lock)}'\ncommand="\${@: -1}"\neval "exec bash -c \${command#zsh -lic }"\n`, { mode: 0o755 });
  writeBoard(dir, { writers: { w1: { tickets: ['ISS-1'], where: 'remote', worktree, updatedAt: new Date().toISOString(), startedAt: new Date().toISOString() } } });
  const run = () => cli({ ...env, PATH: `${bin}:${env.PATH}` }, 'run', dir);
  const found = run();
  assert.deepEqual(found.stdout.trim().split('\n').map((line) => line.split(':')[0]), ['WASTE-UNCREDITED w1', 'WASTE-RERUN w1', 'WASTE-RETRY w1', 'worker-check'], found.stdout + found.stderr);
  const future = new Date(Date.now() + 16 * 60_000).toISOString();
  writeBoard(dir, { writers: { w1: { tickets: ['ISS-1'], where: 'local', worktree, updatedAt: new Date().toISOString(), startedAt: new Date().toISOString() } } });
  writeFileSync(path.join(lock, 'owner'), 'w1 heavy lane');
  const active = cli({ ...env, PATH: `${bin}:${env.PATH}` }, 'run', dir, '--now', future);
  assert.doesNotMatch(active.stdout, /^NOTHING-RUNNING w1:/m);
  writeBoard(dir, { writers: { w1: { tickets: ['ISS-1'], where: 'remote', worktree, updatedAt: new Date().toISOString(), startedAt: new Date().toISOString() } } });
  writeFileSync(path.join(worktree, '.git', 'vibe-lane-results.json'), '{broken');
  assert.match(run().stdout, /^REMOTE-UNREADABLE w1: /m);
  writeFileSync(path.join(bin, 'ssh'), '#!/bin/sh\nexit 255\n');
  assert.match(run().stdout, /^REMOTE-UNREADABLE w1: its worktree could not be read on its host \(exit 255\)/m);
});

test('the loopback remote probe reads live and unreaped exclusive owners', async t => {
  const { home, dir, env } = program(t, { config: 'REMOTE_HOST=box\n' });
  const fence = path.join(env.SLOT_LOCK_DIR, EXCLUSIVE_RESERVATION);
  const bin = path.join(home, 'bin');
  const reply = path.join(home, 'remote-reply');
  mkdirSync(fence, { recursive: true });
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'ssh'), `#!/usr/bin/env bash
set -o pipefail
command="\${@: -1}"
eval "bash -c \${command#zsh -lic }" | tee "${reply}"
`, { mode: 0o755 });
  const now = ago(0);
  writeBoard(dir, { writers: { w1: { where: 'local', worktree: home, startedAt: now, updatedAt: now, tickets: [] } } });
  const zombie = await unreapedGroup();
  t.after(zombie.release);
  for (const [pid, reserved] of [[process.pid, true], [zombie.pid, false]]) {
    writeFileSync(path.join(fence, 'pid'), String(pid));
    const result = cli({ ...env, PATH: `${bin}:${env.PATH}` }, 'run', dir, '--now', now);
    assert.doesNotMatch(result.stdout + result.stderr, /could not read remote heavy-slot holders/);
    assert.match(readFileSync(reply, 'utf8'), new RegExp(`"reserved":${reserved}`));
  }
});

test('AC 18, AC 19 a pass that fails keeps the earlier findings, writes an event that names the error and reports it failing', async (t) => {
  const { dir } = program(t);
  const event = path.join(dir, 'events', 'worker-check.md');
  const failure = path.join(dir, 'events', 'worker-check-error.md');
  writeState(dir, { tickets: { 'ISS-7': { filed: true } } });
  await runWorkerCheck(dir, { now: NOW, holders: [], waiters: [] });
  const earlier = readFileSync(event, 'utf8');
  for (const [file, text] of [['board.json', '{"writers": '], ['worker-check-state.json', '{"tickets": '], ['board.json', '{"writers": {"w1": null}}']]) {
    const kept = existsSync(path.join(dir, file)) ? readFileSync(path.join(dir, file)) : null;
    writeFileSync(path.join(dir, file), text);
    const { error } = await runWorkerCheck(dir, { now: NOW + 1000, holders: [], waiters: [] });
    assert.ok(error, text);
    assert.equal(readFileSync(event, 'utf8'), earlier, text);
    assert.ok(readFileSync(failure, 'utf8').includes(error), text);
    const beat = workerCheckHeartbeat(dir, NOW + 1000);
    assert.equal(beat.ok, false);
    assert.ok(beat.line.startsWith('WORKER-CHECK-FAILING('), beat.line);
    if (kept) writeFileSync(path.join(dir, file), kept); else rmSync(path.join(dir, file));
  }
  writeFileSync(path.join(dir, 'board.json'), '{"writers": ');
  assert.match((await runWorkerCheck(dir, { now: NOW, holders: [], waiters: [] })).error, /^board\.json is unreadable: /);
  rmSync(path.join(dir, 'board.json'));
  mkdirSync(path.join(dir, 'config.env'));
  assert.ok((await runWorkerCheck(dir, { now: NOW, holders: [], waiters: [] })).error, 'an unreadable config.env fails the pass too');
  assert.match(workerCheckHeartbeat(dir, NOW).line, /^WORKER-CHECK-FAILING/);
  rmSync(path.join(dir, 'config.env'), { recursive: true });
  await runWorkerCheck(dir, { now: NOW + 2000, holders: [], waiters: [] });
  assert.equal(existsSync(failure), false, 'a pass that works again removes the error event');
  assert.equal(workerCheckHeartbeat(dir, NOW + 2000).line, 'WORKER-CHECK ok');
});

test('AC 18 a queue that cannot be read keeps the earlier findings and reports this pass\'s with the error', (t) => {
  // A remote queue is configured with a host that cannot be reached.
  const { home, dir, env } = program(t, { config: 'REMOTE_HOST=box\nREMOTE_STATE_DIR=/srv/state\n' });
  mkdirSync(path.join(home, 'bin'));
  writeFileSync(path.join(home, 'bin', 'ssh'), '#!/bin/sh\nexit 255\n', { mode: 0o755 });
  mkdirSync(path.join(dir, 'events'));
  writeFileSync(path.join(dir, 'events', 'worker-check.md'), 'earlier\n');
  writeState(dir, { tickets: { 'ISS-7': { filed: true } } });
  const result = cli({ ...env, PATH: `${path.join(home, 'bin')}:${env.PATH}` }, 'run', dir);
  assert.equal(result.status, 2);
  assert.equal(readFileSync(path.join(dir, 'events', 'worker-check.md'), 'utf8'), 'earlier\n');
  assert.match(readFileSync(path.join(dir, 'events', 'worker-check-error.md'), 'utf8'), /could not read remote heavy-slot queue[\s\S]*- UNWORKED ISS-7: /);
});

test('AC 18 a lock that cannot be read counts as held while it is younger than 30 seconds', (t) => {
  const { dir } = program(t);
  const file = path.join(dir, 'worker-check.lock');
  for (const text of ['', '{"pid": ']) {
    writeFileSync(file, text);
    assert.equal(acquireLoopLock(dir), null, 'another loop may be writing it');
    assert.equal(readFileSync(file, 'utf8'), text, 'it is left alone');
  }
  const old = (Date.now() - 31_000) / 1000;
  utimesSync(file, old, old);
  const release = acquireLoopLock(dir);
  assert.equal(typeof release, 'function', 'an old unreadable lock is replaced');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, process.pid);
  release();
});

/** A `ps` on PATH that logs its arguments and prints one birth time. */
function fakePs(t) {
  const bin = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'worker-check-ps-')));
  const before = process.env.PATH;
  t.after(() => { process.env.PATH = before; rmSync(bin, { recursive: true, force: true }); });
  writeFileSync(path.join(bin, 'ps'), `#!/bin/sh\necho "$*" >> '${path.join(bin, 'calls')}'\necho 'Mon Nov 30 12:00:00 2026'\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${before}`;
  return () => (existsSync(path.join(bin, 'calls')) ? readFileSync(path.join(bin, 'calls'), 'utf8') : '');
}

test('AC 18 the loop lock reads only birth times, never a command line, and a lock in the old form still reads', (t) => {
  const { dir } = program(t);
  const calls = fakePs(t);
  const file = path.join(dir, 'worker-check.lock');
  const lock = (identity) => writeFileSync(file, JSON.stringify({ pid: process.pid, identity }));
  lock('Mon Nov 30 12:00:00 2026 node worker-check.mjs loop');
  assert.equal(acquireLoopLock(dir), null, 'old form, same birth: held');
  lock('Mon Nov 30 12:00:00 2026');
  assert.equal(acquireLoopLock(dir), null, 'same birth: held');
  lock('Mon Nov 30 11:00:00 2026 node worker-check.mjs loop');
  const release = acquireLoopLock(dir);
  assert.equal(typeof release, 'function', 'a reused pid is replaced');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).identity, 'Mon Nov 30 12:00:00 2026');
  release();
  assert.match(calls(), /lstart=/);
  assert.doesNotMatch(calls(), /command|args/);
});

const ERRORS = path.join('events', 'worker-check-error.md');
const EARLIER = path.join('events', 'worker-check.md');
/** A program whose last good pass left a finding. */
function withFinding(t) {
  const found = program(t);
  mkdirSync(path.join(found.dir, 'events'));
  writeFileSync(path.join(found.dir, EARLIER), '- UNWORKED ISS-7\n');
  writeBoard(found.dir, {});
  return found;
}

test('AC 18 an unreadable config.env or current is that pass\'s error event, and the loop goes on with the default interval', async (t) => {
  for (const file of [['config.env'], ['programs', 'p1', 'config.env'], ['current']]) {
    const { home, dir, env } = withFinding(t);
    rmSync(path.join(home, ...file), { force: true });
    mkdirSync(path.join(home, ...file));
    let now = NOW;
    const clock = () => (now += 300_000);
    assert.equal(await workerCheckLoop(dir, { env, passes: 2, pollMs: 1, clock }), 0, file.join('/'));
    const beat = JSON.parse(readFileSync(path.join(dir, 'worker-check.json'), 'utf8'));
    assert.equal(beat.passes, 2, `${file.join('/')}: the loop goes on`);
    assert.equal(beat.intervalSeconds, INTERVAL);
    assert.match(readFileSync(path.join(dir, ERRORS), 'utf8'), /EISDIR/, file.join('/'));
    assert.ok(existsSync(path.join(dir, EARLIER)), 'the earlier findings stand');
  }
});

test('AC 18 a board.json that is no object, or a link to itself, is an error event and keeps the earlier findings', async (t) => {
  for (const text of ['[]', '"x"', '5', 'null', null]) {
    const { dir } = withFinding(t);
    rmSync(path.join(dir, 'board.json'));
    if (text === null) symlinkSync('board.json', path.join(dir, 'board.json'));
    else writeFileSync(path.join(dir, 'board.json'), text);
    const { error } = await runWorkerCheck(dir, { now: NOW, holders: [], waiters: [] });
    assert.match(error ?? '', /board\.json is unreadable/, String(text));
    assert.match(readFileSync(path.join(dir, ERRORS), 'utf8'), /board\.json is unreadable/, String(text));
    assert.ok(existsSync(path.join(dir, EARLIER)), String(text));
  }
});

test('AC 19 an error that only quotes another time is the same error, so the watcher does not wake again', async (t) => {
  const { dir } = withFinding(t);
  const pass = async (text, at) => {
    writeFileSync(path.join(dir, 'board.json'), text);
    await runWorkerCheck(dir, { now: at, holders: [], waiters: [] });
    return [readFileSync(path.join(dir, ERRORS), 'utf8'), workerCheckHeartbeat(dir, at).line];
  };
  const first = await pass('at 10:59 {', NOW);
  assert.deepEqual(await pass('at 11:00 {', NOW + 900_000), first);
  assert.notDeepEqual(await pass('off 11:00 {', NOW + 1_800_000), first);
});

test('the loop runs the cleanup sweep on every configured host and reports removed and kept trees once', async (t) => {
  const { dir, env } = program(t, { config: 'REMOTE_HOST=box\nREMOTE_STATE_DIR=/remote/sessions\n' });
  writeBoard(dir, {});
  const hosts = [];
  let pass = 0;
  const run = (orchDir, host) => {
    hosts.push(host);
    if (host === 'remote') return { status: 1, stdout: '', stderr: 'fleet: remote cleanup skipped: box has vibe 1.0.0, this host has 1.1.120\n' };
    return { status: 0, stderr: '', stdout: `e2e-lock: noise\n${JSON.stringify({ removed: pass === 1 ? ['/w/done'] : [],
      removedReasons: { '/w/done': 'PR 1 is merged and the worktree is clean and idle' },
      leftover: ['KEPT /w/dirty: Git worktree has changes'], registered: [] })}\n` };
  };
  const cleanup = (orchDir) => { pass += 1; return runCleanupPass(orchDir, { run }); };
  assert.equal(await workerCheckLoop(dir, { passes: 1, env, cleanup }), 0);
  assert.deepEqual(hosts, ['local', 'remote']);
  const event = path.join(dir, CLEANUP_EVENT);
  assert.doesNotMatch(readFileSync(event, 'utf8'), /CLEANUP-FAILED/, 'one isolated failure leaves the event quiet');
  runCleanupPass(dir, { run });
  const first = readFileSync(event, 'utf8');
  assert.match(first, /^- local: REMOVED \/w\/done: PR 1 is merged and the worktree is clean and idle$/m);
  assert.match(first, /^- local: KEPT \/w\/dirty: Git worktree has changes$/m);
  assert.match(first, /^- remote: CLEANUP-FAILED fleet: remote cleanup skipped: box has vibe 1\.0\.0, this host has 1\.1\.120$/m);
  const old = new Date(NOW - 3_600_000);
  utimesSync(event, old, old);
  runCleanupPass(dir, { run });
  assert.equal(readFileSync(event, 'utf8'), first, 'an unchanged result keeps the announced text');
  assert.equal(statSync(event).mtimeMs, old.getTime(), 'so the watcher is not woken again for the same kept trees');
});

test('a failing sweep never fails the pass, and only the loop command sweeps', async (t) => {
  const { dir, env } = program(t);
  writeBoard(dir, {});
  assert.equal(await workerCheckLoop(dir, { passes: 1, env, cleanup: () => { throw new Error('sweep broke'); } }), 0);
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'worker-check.json'), 'utf8')).passes, 1, 'the pass and its heartbeat stand');
  assert.deepEqual(runCleanupPass(dir, { run: () => { throw new Error('ssh refused'); } }).kept, ['local: CLEANUP-FAILED ssh refused']);

  const quiet = program(t);
  writeBoard(quiet.dir, { writers: { gone: { where: 'local', runtime: 'claude', repo: 'o/r', pr: '1', worktree: path.join(quiet.home, 'gone') } } });
  assert.equal(await workerCheckLoop(quiet.dir, { passes: 1, env: quiet.env }), 0);
  assert.equal(existsSync(path.join(quiet.dir, CLEANUP_EVENT)), false, 'a caller that passes no cleanup sweeps nothing');
  const looped = cli(quiet.env, 'loop', quiet.dir, '--passes', '1');
  assert.equal(looped.status, 0, looped.stdout + looped.stderr);
  assert.match(readFileSync(path.join(quiet.dir, CLEANUP_EVENT), 'utf8'), /^- local: RETIRED gone: worktree .*gone no longer exists/m,
    'the loop command runs the real local sweep');
});

test("waiting on an operator question suppresses only idle warnings until answered", (t) => {
  const { dir, env } = program(t);
  const quiet = working({ updatedAt: ago(31) });
  writeBoard(dir, { writers: { w1: quiet } });
  const boardScript = fileURLToPath(new URL('./board.mjs', import.meta.url));
  const change = (action, ...args) => spawnSync(process.execPath, [boardScript, dir, action, 'w1', '--id', 'approval', ...args], { env, encoding: 'utf8' });
  const current = () => JSON.parse(readFileSync(path.join(dir, 'board.json'), 'utf8'));
  const check = () => findings({ board: current(), activity: () => NOW - 31 * 60_000 });
  assert.equal(change('question', '--text', 'Approval?', '--waiting-on-operator').status, 0);
  assert.deepEqual(check(), []);
  assert.match(change('ack').stderr, /answer/);
  assert.deepEqual(check(), []);
  assert.equal(change('answered', '--text', 'Approved.').status, 0);
  assert.deepEqual(check().map(line => line.split(" ")[0]), ["WRITER-QUIET", "NOTHING-RUNNING"]);
  assert.equal(change('ack').status, 0);
  assert.equal(current().questions['w1/approval'], undefined);
});


test('the outgoing loop drains its cleanup and the replacement sweeps on its first pass', async (t) => {
  const { home, dir, env } = program(t);
  writeBoard(dir, board({}));
  const calls = [];
  let replacement;
  await workerCheckLoop(dir, { env, pollMs: 5, cleanup() {
    const outgoing = workerCheckLock(dir);
    assert.equal(outgoing.release, WORKER_CHECK_RELEASE);
    assert.equal(outgoing.identity, readProcessStart(process.pid));
    writeFileSync(workerCheckHandoff(dir, outgoing.token), JSON.stringify({ release: '9.9.9' }));
    replacement = workerCheckLoop(dir, { env, pollMs: 5, predecessor: outgoing.token, passes: 1, cleanup() {
      assert.notEqual(workerCheckLock(dir).token, outgoing.token);
      writeFileSync(path.join(home, 'config.env'), 'REMOTE_HOST=fixture\nREMOTE_STATE_DIR=/fixture\n');
      runCleanupPass(dir, { run(_dir, host) {
        calls.push(host);
        return { status: 0, stdout: '{"removed":[],"leftover":[]}' };
      } });
    } });
    calls.push('outgoing-finished');
  } });
  await replacement;
  assert.deepEqual(calls, ['outgoing-finished', 'local', 'remote']);
  assert.equal(workerCheckLock(dir), null);
});

test('a due pass runs once when a newer release takes over, starts late, or cannot start', async (t) => {
  const NEXT = { release: '9.9.9', script: '/release/9.9.9/worker-check.mjs' };
  const exited = () => spawnSync(process.execPath, ['-e', '']).pid;
  for (const [name, start, expected] of [
    ['ready', (run) => { run(); return process.pid; }, ['old', 'new']],
    ['late', (run, _request, passes) => {
      const waiting = setInterval(() => { if (passes.length === 2) { clearInterval(waiting); run(); } }, 5);
      return process.pid;
    }, ['old', 'old', 'new']],
    ['dead', () => exited(), ['old', 'old', 'old']],
    ['throws', () => { throw new Error('no node'); }, ['old', 'old', 'old']],
    ['asks, then dies', (_run, request, passes) => {
      const pid = exited();
      if (passes.length === 1) setTimeout(() => writeFileSync(request, JSON.stringify({ release: NEXT.release, pid, identity: 'gone' })), 60);
      return pid;
    }, ['old', 'old', 'old']],
  ]) {
    const { dir, env } = program(t, { config: 'WORKER_CHECK_SECONDS=1\n' });
    writeBoard(dir, {});
    const passes = [];
    let next;
    const started = [];
    const old = workerCheckLoop(dir, { env, pollMs: 5, startMs: name === 'late' ? 20 : 2_000, passes: 3, newer: () => NEXT,
      cleanup: () => passes.push('old'),
      spawnLoop(target, childEnv, predecessor, script) {
        started.push(script);
        assert.equal(predecessor, workerCheckLock(target).token);
        return start(() => { next = workerCheckLoop(target, { env: childEnv, pollMs: 5, predecessor, passes: 1, newer: () => null,
          cleanup() { passes.push('new'); assert.notEqual(workerCheckLock(target).token, predecessor); } }); }, workerCheckHandoff(target, predecessor), passes);
      } });
    await old;
    await next;
    assert.deepEqual(passes, expected, name);
    assert.ok(started.length > 0 && started.every((script) => script === NEXT.script), name);
    if (name === 'ready' || name === 'late') assert.equal(started.length, 1, `${name}: one replacement is started`);
    assert.equal(workerCheckLock(dir), null);
  }
});

test('a running loop skips a release that cannot start, then moves to the next one by itself', async (t) => {
  const { home, dir, env } = program(t, { config: 'WORKER_CHECK_SECONDS=1\n' });
  writeBoard(dir, {});
  const plugins = path.join(home, 'claude', 'plugins');
  const source = fileURLToPath(new URL('../../../', import.meta.url));
  const name = JSON.parse(readFileSync(path.join(source, '.claude-plugin', 'plugin.json'), 'utf8')).name;
  const script = (version) => path.join(plugins, 'cache', 'market', name, version, 'skills', 'fleet-orchestrator', 'scripts', 'worker-check.mjs');
  const install = (version) => {
    const root = path.join(plugins, 'cache', 'market', name, version);
    cpSync(source, root, { recursive: true, mode: constants.COPYFILE_FICLONE,
      filter: (file) => !/(?:\.test\.mjs|\/(?:fixtures|node_modules))$/.test(file) });
    for (const folder of ['.claude-plugin', '.codex-plugin']) {
      const file = path.join(root, folder, 'plugin.json');
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), version }));
    }
    return () => writeFileSync(path.join(plugins, 'installed_plugins.json'),
      JSON.stringify({ plugins: { [`${name}@market`]: [{ scope: 'user', installPath: root }] } }));
  };
  const until = async (found, what) => {
    const deadline = Date.now() + 25_000;
    for (;;) {
      const value = found();
      if (value) return value;
      assert.ok(Date.now() < deadline, `waited too long for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  const log = () => { try { return readFileSync(path.join(dir, 'worker-check.log'), 'utf8'); } catch { return ''; } };
  install('1.0.0')();
  let output = '';
  const loop = spawn(process.execPath, [script('1.0.0'), 'loop', dir], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  loop.stdout.on('data', (chunk) => { output += chunk; });
  const closed = once(loop, 'exit');
  t.after(() => { loop.kill('SIGKILL'); rmSync(path.join(home, 'current'), { force: true }); });
  const first = await until(() => workerCheckLock(dir)?.token && workerCheckLock(dir), 'the first loop');
  assert.deepEqual([first.pid, first.release], [loop.pid, '1.0.0']);

  const broken = install('1.0.1');
  writeFileSync(script('1.0.1'), 'throw new Error("broken release");\n');
  broken();
  await until(() => /release 1\.0\.1 did not start; staying on 1\.0\.0/.test(output), 'the broken release to be passed over');
  assert.match(log(), /broken release/);
  assert.equal(workerCheckLock(dir).token, first.token, 'the first loop still holds the program');

  const good = install('1.0.2');
  rmSync(path.join(plugins, 'cache', 'market', name, '1.0.0'), { recursive: true });
  good();
  const second = await until(() => workerCheckLock(dir)?.release === '1.0.2' && workerCheckLock(dir), 'the new release');
  assert.deepEqual(await closed, [0, null], 'the old loop ended on its own');
  assert.equal(second.script, script('1.0.2'));
  await until(() => JSON.parse(readFileSync(path.join(dir, 'worker-check.json'), 'utf8')).pid === second.pid, 'its first pass');
  rmSync(path.join(home, 'current'));
  await until(() => workerCheckLock(dir) === null, 'the new loop to end with its program');
});

test('two loops that find the same dead holder never both take its lock', (t) => {
  const { dir } = program(t);
  const file = path.join(dir, 'worker-check.lock');
  writeFileSync(file, JSON.stringify({ pid: 4242, identity: 'gone', token: 'dead-holder' }));
  let first;
  // The second loop takes the lock after the first has judged the holder dead.
  const second = acquireLoopLock(dir, { status: () => { first ??= acquireLoopLock(dir, { status: () => 'dead' }); return 'dead'; } });
  assert.equal(typeof first, 'function');
  assert.equal(second, null);
  first();
});
