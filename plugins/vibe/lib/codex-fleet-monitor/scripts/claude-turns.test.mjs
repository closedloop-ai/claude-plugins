import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { claudeMessages, claudeThreadState } from './claude-turns.mjs';
import { claudeSessionLine, readSessions, summarize } from './liveness.mjs';

/** A Claude writer's state dir with one process log per entry of `turns`. */
function writer(turns, { runner } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'claude-turns-'));
  writeFileSync(join(dir, 'w1.json'), JSON.stringify({ runtime: 'claude', threadId: 's1', cwd: '/w', turns: [] }));
  const logs = join(dir, 'w1.claude', 'turns');
  mkdirSync(logs, { recursive: true });
  turns.forEach(({ events, exit }, index) => {
    const base = join(logs, `${String(1_700_000_000_000 + index)}-t${index + 1}`);
    writeFileSync(`${base}.jsonl`, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
    if (exit) writeFileSync(`${base}.exit.json`, JSON.stringify(exit));
  });
  if (runner) {
    mkdirSync(join(dir, 'w1.claude', 'run.lock'));
    writeFileSync(join(dir, 'w1.claude', 'run.lock', 'owner.json'), JSON.stringify(runner));
  }
  return dir;
}

const said = (text) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const success = (text) => ({ type: 'result', subtype: 'success', is_error: false, result: text });
const line = (dir, status) => {
  const { thread, turn, progress, lastItem } = claudeThreadState(dir, 'w1', status);
  return summarize('w1', thread, turn, progress, lastItem);
};

test('ISS-15852 a Claude writer reads as the Codex liveness line: running, finished with its final words, or failed with a flag', () => {
  const live = () => 'live';
  const dead = () => 'dead';
  const running = writer([{ events: [{ type: 'system', session_id: 's1' }, said('Reading the code.')] }], { runner: { pid: 2, identity: 'x' } });
  assert.equal(line(running, live), 'w1 inProgress 2 -');
  // The runner died without recording how its process ended: a failed turn, never a silent "running".
  assert.equal(line(running, dead), 'w1 failed 2 ERROR');
  const finished = writer([{ events: [said('Opened the PR.'), success('Opened the PR.')], exit: { exitCode: 0, status: 'exited' } }]);
  assert.equal(line(finished, dead), 'w1 completed 2 - LAST "Opened the PR."');
  const limited = writer([{ events: [{ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } }, { type: 'result', subtype: 'error_during_execution', is_error: true }], exit: { exitCode: 1, status: 'failed' } }]);
  assert.equal(line(limited, dead), 'w1 failed 2 LIMIT');
  const crashed = writer([{ events: [], exit: { exitCode: 127, status: 'failed', error: 'spawn claude ENOENT' } }]);
  assert.equal(line(crashed, dead), 'w1 failed 0 ERROR');
});

test('ISS-15852 last messages come from the newest logs, oldest first, each with its own turn', () => {
  const dir = writer([
    { events: [said('First.'), success('First.')], exit: { exitCode: 0 } },
    { events: [said('Second.'), said('Third?'), success('Third?')], exit: { exitCode: 0 } },
  ]);
  assert.deepEqual(claudeMessages(dir, 'w1', 2, () => 'dead').map(({ turn, item }) => `${turn.id}:${turn.status}:${item.text}`),
    ['t2:completed:Second.', 't2:completed:Third?']);
  assert.deepEqual(claudeMessages(dir, 'w1', 5, () => 'dead').map(({ item }) => item.text), ['First.', 'Second.', 'Third?']);
});

test('ISS-15852 liveness reads a Claude writer without touching the App Server', async () => {
  const dir = writer([{ events: [success('Done?')], exit: { exitCode: 0 } }]);
  writeFileSync(join(dir, 'w2.json'), JSON.stringify({ threadId: 'codex-thread', cwd: '/w' }));
  assert.equal(claudeSessionLine(dir, 'w1'), 'w1 completed 1 - NEEDS-REPLY "Done?"');
  assert.equal(claudeSessionLine(dir, 'w1=s1'), 'w1 completed 1 - NEEDS-REPLY "Done?"', 'a sessions.txt line naming the session');
  assert.equal(claudeSessionLine(dir, 'w1=other'), null, 'another id is not this writer');
  assert.equal(claudeSessionLine(dir, 'w2'), null, 'a Codex record is left to the App Server');
  const calls = [];
  const client = { request: async (method) => { calls.push(method); throw new Error('no daemon'); } };
  assert.deepEqual(await readSessions(client, dir, ['w1', 'w2']), ['w1 completed 1 - NEEDS-REPLY "Done?"', 'w2 unreadable 0 READFAIL']);
  assert.ok(calls.every((method) => method === 'thread/read'), 'only the Codex writer was asked of the App Server');
});
