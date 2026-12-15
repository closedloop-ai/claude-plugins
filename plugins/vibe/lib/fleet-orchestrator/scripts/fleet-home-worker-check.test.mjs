import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { chatEnv, outsideChat, run, tempRoot } from './fleet-home-test-fixture.mjs';
import { unbindChat } from './chat-binding.mjs';
import { main as fleetHomeMain } from './fleet-home.mjs';

// fleet-home.mjs start and resume schedule the program's recurring worker check (worker-check-schedule.mjs).

/** Runs fleet-home.mjs main in this process with `env`, the worker check's start replaced; returns `{ lines, started }`. */
function mainLines(argv, env) {
  const started = [];
  const spawnLoop = (dir) => { started.push(dir); return 6262; };
  const output = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk) => { output.push(String(chunk)); return true; };
  try {
    assert.equal(fleetHomeMain(argv, env, { spawnLoop }), 0);
  } finally {
    process.stdout.write = write;
  }
  return { lines: output.join('').split('\n').filter(Boolean), started };
}

test('AC-18 start and resume in a chat schedule the recurring worker check themselves, once', (t) => {
  const home = tempRoot(t);
  const env = outsideChat(chatEnv('chat-worker-check'));
  t.after(() => unbindChat('chat-worker-check', env));
  const program = path.join(home, 'programs', 'wc');
  const started = mainLines(['start', 'wc', '--shape', 'fleet', '--home', home], env);
  assert.deepEqual(started.started, [program]);
  assert.equal(started.lines.at(-1), 'WORKER-CHECK-SCHEDULED 6262 every 15m: it runs until this program is closed; its findings arrive as events/worker-check.md, which the watcher reports');
  // A new chat's resume schedules it again when no loop holds the program.
  const resumed = mainLines(['resume', '--home', home], env);
  assert.deepEqual(resumed.started, [program]);
  assert.match(resumed.lines.at(-1), /^WORKER-CHECK-SCHEDULED 6262 every 15m/);
  // A command outside Claude Code and Codex runs no orchestrator, so it schedules nothing.
  const outside = mainLines(['resume', '--home', home], outsideChat({}));
  assert.deepEqual(outside.started, []);
  assert.ok(!outside.lines.some((line) => line.startsWith('WORKER-CHECK-SCHEDULED')));
});

test('AC-19 resume flags a missing or stale worker-check heartbeat and says how to re-create the schedule; a fresh one is not flagged', (t) => {
  const home = tempRoot(t);
  assert.equal(run(['start', 'wc', '--shape', 'fleet', '--home', home]).status, 0);
  const program = path.join(home, 'programs', 'wc');
  const flagged = /^WORKER-CHECK-MISSING\((no|stale) heartbeat\): the recurring worker check is not running; re-create the schedule: run fleet-home\.mjs resume in the orchestrator chat, which starts it again$/m;
  const resumed = run(['resume', '--home', home]).stdout;
  assert.match(resumed, /^ACTIVE wc /m);
  assert.match(resumed, flagged);
  assert.match(resumed, /WORKER-CHECK-MISSING\(no heartbeat\)/);
  const beat = (secondsAgo) => writeFileSync(path.join(program, 'worker-check.json'), JSON.stringify({ at: new Date(Date.now() - secondsAgo * 1000).toISOString(), pid: 1, intervalSeconds: 900 }));
  beat(2 * 900 + 60);
  assert.match(run(['resume', '--home', home]).stdout, /WORKER-CHECK-MISSING\(stale heartbeat\)/);
  beat(60);
  const fresh = run(['resume', '--home', home]).stdout;
  assert.match(fresh, /^ACTIVE wc /m);
  assert.doesNotMatch(fresh, /WORKER-CHECK-MISSING/);
});

test('AC-19 resume flags a worker check whose last pass failed, with the reason', (t) => {
  const home = tempRoot(t);
  assert.equal(run(['start', 'wc', '--shape', 'fleet', '--home', home]).status, 0);
  writeFileSync(path.join(home, 'programs', 'wc', 'worker-check.json'), JSON.stringify({ at: new Date().toISOString(), pid: 1, intervalSeconds: 900, lastError: 'board.json is unreadable' }));
  assert.match(run(['resume', '--home', home]).stdout, /^WORKER-CHECK-FAILING\(board\.json is unreadable\): /m);
});

test('start and resume print fleetops setup for a missing directory or a stale heartbeat', (t) => {
  const home = tempRoot(t);
  const state = path.join(home, 'programs', 'wc', 'fleetops', 'state');
  const resume = () => run(['resume', '--home', home]).stdout;
  const start = run(['start', 'wc', '--shape', 'fleet', '--home', home]);
  assert.equal(start.status, 0);
  assert.match(start.stdout, /^FLEETOPS-MISSING\(no fleetops directory\): .*mkdir -p .*cp -n .*templates\/assignment.md.*fleetops-monitor\.py.*--dry-run --show.*fleetops-setup\.py.*--label-prefix 'com\.vibe\.fleetops\.wc'.*--out .*LaunchAgents.*operator/m);
  assert.match(resume(), /^FLEETOPS-MISSING\(no fleetops directory\)/m);
  mkdirSync(state, { recursive: true });
  assert.match(resume(), /^FLEETOPS-MISSING\(no heartbeat\)/m);
  const beat = (secondsAgo) => writeFileSync(path.join(state, 'heartbeat.json'),
    JSON.stringify({ last_cycle_at: new Date(Date.now() - secondsAgo * 1000).toISOString() }));
  beat(301);
  assert.match(resume(), /^FLEETOPS-MISSING\(stale heartbeat\)/m);
  beat(60);
  assert.doesNotMatch(resume(), /FLEETOPS-MISSING/);
});

test('resume scopes legacy LaunchAgents to the program and identifies recorded fleetops teammates', (t) => {
  const home = tempRoot(t);
  const user = tempRoot(t);
  const env = { HOME: user };
  const program = path.join(home, 'programs', 'wc');
  const fleetops = path.join(program, 'fleetops');
  const agents = path.join(user, 'Library', 'LaunchAgents');
  assert.equal(run(['start', 'wc', '--shape', 'fleet', '--home', home], env).status, 0);
  mkdirSync(agents, { recursive: true });
  const resume = () => run(['resume', '--home', home], env);
  const plist = (label, script, dir) => writeFileSync(path.join(agents, `${label}.plist`), `<?xml version="1.0"?>
<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array>
<string>python3</string><string>${script}/fleetops-monitor.py</string><string>${dir}</string>
</array></dict></plist>`);
  const label = 'com.existing.fleetops.wc.monitor';
  plist('com.existing.fleetops.other.monitor', '/old/bin', path.join(home, 'programs', 'other', 'fleetops'));
  plist(label, path.join(fleetops, 'bin'), fleetops);
  assert.doesNotMatch(resume().stdout, /FLEETOPS-LEGACY/);
  plist(label, '/old/bin', fleetops);
  const legacy = resume();
  assert.equal(legacy.status, 0);
  assert.match(legacy.stdout, /^FLEETOPS-LEGACY\(com\.existing\.fleetops\.wc\.monitor\.plist\): .*--label-prefix 'com\.existing\.fleetops\.wc'.*operator reload/m);
  plist(label, path.join(fleetops, 'bin'), fleetops);
  const ledger = path.join(program, 'helpers.json');
  writeFileSync(ledger, JSON.stringify({ fleetops: { startedAt: new Date().toISOString() } }));
  assert.match(resume().stdout, /^FLEETOPS-LEGACY\(standing fleetops teammate\)/m);
  writeFileSync(ledger, JSON.stringify({ fleetops: { startedAt: 'then', stoppedAt: 'now' } }));
  assert.doesNotMatch(resume().stdout, /FLEETOPS-LEGACY/);
});
