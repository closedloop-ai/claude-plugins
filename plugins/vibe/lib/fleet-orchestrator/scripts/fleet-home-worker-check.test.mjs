import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { writeFileSync } from 'node:fs';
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
