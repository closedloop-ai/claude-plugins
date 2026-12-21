import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { linkedVibeWorktreeFixture } from './codex-session-test-support.mjs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { parseSession } from '../../../lib/codex-fleet-monitor/scripts/liveness.mjs';
import { launchWriter, loadState, parseCli, requireResumeSession, run, saveState } from './codex-session.mjs';
import { launchCwd, vibeHookTrustProblem } from './writer-launch.mjs';
import { VIBE_CORE_INSTALL } from '../../../shared/vibe-core.mjs';
import { APPROVE_HOOKS, approveHooksStep } from '../../vibe/scripts/vibe-core-hooks.mjs';
import { vibeCore } from "../../../shared/vibe-core.mjs";

const { readProcessIdentity } = await vibeCore("shared/process-identity.mjs");
import { bindProviderInProcess, BUILT_PROVIDER_SESSION_SCRIPT, makeCheckout, makeHome, PROVIDER_BINDING, runNode } from "../../vibe/scripts/test-fixtures.mjs";

// Tracker checks run only with a tracker bound, so these run bound to the provider this repository ships (spawned scripts inherit it).
bindProviderInProcess(after);

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function fixture(t) {
  const { dir, repo, worktree, recordPath, record } = linkedVibeWorktreeFixture(t);
  const promptFile = join(dir, 'prompt.md');
  writeFileSync(promptFile, `$vibe ISS-1\nProvider: ${PROVIDER_BINDING.name}\n`);
  const stateDir = join(dir, 'state');
  const options = (ticket = 'ISS-1') => parseCli(['turn', stateDir, 'writer', '--prompt-file', promptFile,
    '--cwd', worktree, '--ticket', ticket, '--model', 'm', '--effort', 'high']);
  return { dir, repo, worktree, promptFile, stateDir, recordPath, record, options };
}

function client() {
  const calls = [];
  const replies = { 'thread/start': { thread: { id: 'T1' } }, 'thread/resume': {}, 'thread/name/set': {},
    'threadSection/list': { data: [], nextCursor: null }, 'threadSection/create': { section: { id: 'S1' } },
    'thread/section/move': {}, 'turn/start': { turn: { id: 'U1' } } };
  return { calls, request: async (method, params) => {
    calls.push({ method, params });
    if (!(method in replies)) throw new Error(`unexpected ${method}`);
    return replies[method];
  } };
}

test('AC-1 AC-4: new writer refuses a linked Vibe worktree without a record before thread start', async (t) => {
  const f = fixture(t);
  const app = client();
  await assert.rejects(run(app, f.options()), /needs an owned Vibe-created session/);
  assert.deepEqual(app.calls, []);
  assert.equal(loadState(f.stateDir, 'writer'), null);
});

test('AC-1 AC-4: new writer accepts a matching active record in a Vibe-shaped linked worktree', async (t) => {
  const f = fixture(t);
  writeFileSync(f.recordPath, JSON.stringify(f.record));
  const app = client();
  assert.equal(await run(app, f.options()), 'writer turn T1 U1');
  assert.equal(app.calls[0].method, 'thread/start');
  assert.equal(existsSync(join(f.stateDir, 'writer.launch.json')), false);
});

async function assertClaudeFresh(t, ended) {
  const f = fixture(t);
  writeFileSync(f.recordPath, JSON.stringify(f.record));
  const prior = { runtime: 'claude', cwd: f.worktree, threadId: 'claude-thread', model: 'fixture-model', turns: [],
    ...(ended ? { ended } : {}) };
  saveState(f.stateDir, 'writer', prior);
  const claude = join(f.stateDir, 'writer.claude');
  mkdirSync(claude);
  writeFileSync(join(claude, 'runner.log'), 'previous turn');
  const app = client();
  const fresh = parseCli(['fresh', f.stateDir, 'writer', '--prompt-file', f.promptFile]);
  await run(app, fresh);
  const replacement = loadState(f.stateDir, 'writer');
  assert.equal(replacement.threadId, 'T1');
  assert.equal(replacement.cwd, f.worktree);
  assert.equal(replacement.ended, undefined);
  assert.ok(app.calls.every(({ params }) => !JSON.stringify(params ?? {}).includes(prior.threadId)));
  assert.ok(!app.calls[0].params.model);
  const archive = join(f.stateDir, 'archive');
  const [record] = readdirSync(archive).filter(name => name.endsWith('.json'));
  assert.deepEqual(JSON.parse(readFileSync(join(archive, record), 'utf8')), prior);
  assert.equal(readFileSync(join(archive, record.replace(/\.json$/, '.claude'), 'runner.log'), 'utf8'), 'previous turn');
  assert.equal(existsSync(claude), false);
  assert.deepEqual(parseSession('writer=claude-thread', f.stateDir), { label: 'writer', threadId: 'T1' });
}

test('fresh moves an idle Claude writer and preserves its evidence without sending its ID to Codex', async t => {
  await assertClaudeFresh(t);
});

test('fresh moves an ended Claude writer and archives its stop record', async t => {
  await assertClaudeFresh(t, { reason: 'stopped', at: '2026-12-11T19:00:00Z' });
});

test('AC-1: a durable launch journal precedes thread creation and survives a pre-save failure', async (t) => {
  const f = fixture(t);
  writeFileSync(f.recordPath, JSON.stringify(f.record));
  const journal = join(f.stateDir, 'writer.launch.json');
  const app = { request: async (method) => {
    if (method === 'thread/start') {
      const saved = JSON.parse(readFileSync(journal, 'utf8'));
      assert.equal(saved.phase, 'may-have-started');
      assert.equal(saved.launcher.pid, process.pid);
      assert.match(saved.launcher.identity, /\S/);
      return { thread: { id: 'T1' } };
    }
    if (method === 'turn/start') {
      const saved = JSON.parse(readFileSync(journal, 'utf8'));
      assert.equal(saved.phase, 'thread-created');
      assert.equal(saved.threadId, 'T1');
      throw new Error('simulated failure before state save');
    }
    if (['thread/name/set', 'threadSection/list', 'threadSection/create', 'thread/section/move'].includes(method)) {
      return method === 'threadSection/list' ? { data: [], nextCursor: null }
        : method === 'threadSection/create' ? { section: { id: 'S1' } } : {};
    }
    throw new Error(`unexpected ${method}`);
  } };
  await assert.rejects(run(app, f.options()), /simulated failure before state save/);
  assert.equal(loadState(f.stateDir, 'writer'), null);
  assert.equal(JSON.parse(readFileSync(journal, 'utf8')).phase, 'thread-created');
});

test('AC-1: accepted turn journal keeps both thread and turn ids before state save', async (t) => {
  const f = fixture(t);
  writeFileSync(f.recordPath, JSON.stringify(f.record));
  const journal = join(f.stateDir, 'writer.launch.json');
  const app = { request: async (method) => {
    if (method === 'thread/start') return { thread: { id: 'T1' } };
    if (method === 'turn/start') {
      mkdirSync(join(f.stateDir, 'writer.json'));
      return { turn: { id: 'U1' } };
    }
    if (['thread/name/set', 'threadSection/list', 'threadSection/create', 'thread/section/move'].includes(method)) {
      return method === 'threadSection/list' ? { data: [], nextCursor: null }
        : method === 'threadSection/create' ? { section: { id: 'S1' } } : {};
    }
    throw new Error(`unexpected ${method}`);
  } };
  await assert.rejects(run(app, f.options()));
  const saved = JSON.parse(readFileSync(journal, 'utf8'));
  assert.equal(saved.phase, 'turn-created');
  assert.equal(saved.threadId, 'T1');
  assert.equal(saved.turnId, 'U1');
});

function preparedJournal(f, launcher) {
  mkdirSync(f.stateDir, { recursive: true });
  const journal = join(f.stateDir, 'writer.launch.json');
  writeFileSync(journal, JSON.stringify({ phase: 'prepared', cwd: f.worktree, launcher }));
  return journal;
}

test('a local new writer retries after its exact prepared launcher has died', async (t) => {
  const f = fixture(t);
  writeFileSync(f.recordPath, JSON.stringify(f.record));
  const journal = preparedJournal(f, { pid: 999999, identity: 'dead launcher' });
  const app = client();
  assert.equal(await run(app, f.options()), 'writer turn T1 U1');
  assert.equal(app.calls[0].method, 'thread/start');
  assert.equal(existsSync(journal), false);
});

test('a live or uncertain prepared launcher blocks a local new writer', async (t) => {
  const f = fixture(t);
  writeFileSync(f.recordPath, JSON.stringify(f.record));
  const exact = readProcessIdentity(process.pid);
  assert.ok(exact);
  const journal = preparedJournal(f, { pid: process.pid, identity: exact });
  const app = client();
  await assert.rejects(run(app, f.options()), /launch|exists|busy/i);
  assert.deepEqual(app.calls, []);
  assert.equal(JSON.parse(readFileSync(journal, 'utf8')).launcher.identity, exact);
  writeFileSync(journal, JSON.stringify({ phase: 'prepared', launcher: { pid: process.pid } }));
  await assert.rejects(run(app, f.options()), /launch|exists|busy/i);
  assert.ok(existsSync(journal));
  writeFileSync(journal, JSON.stringify({ phase: 'may-have-started', launcher: { pid: 999999, identity: 'dead' } }));
  await assert.rejects(run(app, f.options()), /launch|exists|busy/i);
  assert.ok(existsSync(journal));
});

test('a reused PID with a different birth identity permits local prepared retry', async (t) => {
  const f = fixture(t);
  writeFileSync(f.recordPath, JSON.stringify(f.record));
  const journal = preparedJournal(f, { pid: process.pid, identity: 'prior birth' });
  const app = client();
  assert.equal(await run(app, f.options()), 'writer turn T1 U1');
  assert.equal(app.calls[0].method, 'thread/start');
  assert.equal(existsSync(journal), false);
});

test('a saved local session coexists with an old prepared journal without replacing its thread', async (t) => {
  const f = fixture(t);
  writeFileSync(f.recordPath, JSON.stringify(f.record));
  saveState(f.stateDir, 'writer', { threadId: 'T1', cwd: f.worktree, ticket: 'ISS-1', model: 'm', effort: 'high', turns: [] });
  const journal = preparedJournal(f, { pid: 999999, identity: 'dead launcher' });
  const app = client();
  assert.equal(await run(app, f.options()), 'writer turn T1 U1');
  assert.equal(app.calls[0].method, 'thread/resume');
  assert.ok(existsSync(journal));
});

test('AC-1: an active Vibe record with an optional operator name is admitted', async (t) => {
  const f = fixture(t);
  writeFileSync(f.recordPath, JSON.stringify({ ...f.record, operator: { ...f.record.operator, name: null } }));
  const first = client();
  assert.equal(await run(first, f.options()), 'writer turn T1 U1');
  assert.equal(first.calls[0].method, 'thread/start');

  const operatorWithoutName = { ...f.record.operator };
  delete operatorWithoutName.name;
  writeFileSync(f.recordPath, JSON.stringify({ ...f.record, operator: operatorWithoutName }));
  const second = client();
  assert.equal(await run(second, { ...f.options(), stateDir: join(f.dir, 'second-state') }), 'writer turn T1 U1');
  assert.equal(second.calls[0].method, 'thread/start');
});

test('new writer refuses an inactive record and accepts active work on a different ticket', async (t) => {
  const f = fixture(t);
  const app = client();
  writeFileSync(f.recordPath, JSON.stringify({ ...f.record, status: 'stopped' }));
  await assert.rejects(run(app, f.options()), /needs an owned Vibe-created session/);
  assert.equal(existsSync(join(f.stateDir, 'writer.launch.json')), false, 'pre-thread refusal clears only its prepared journal');
  assert.deepEqual(app.calls, []);
  writeFileSync(f.recordPath, JSON.stringify({ ...f.record, ticket: 'ISS-2', liveTicket: 'ISS-2' }));
  assert.equal(await run(app, f.options()), 'writer turn T1 U1');
  assert.equal(loadState(f.stateDir, 'writer').ticket, 'ISS-1');
});

test('new writer records the brief ticket when it differs from --ticket', async (t) => {
  const f = fixture(t);
  writeFileSync(f.recordPath, JSON.stringify(f.record));
  const app = client();
  writeFileSync(f.promptFile, `$vibe ISS-2\nProvider: ${PROVIDER_BINDING.name}\n`);
  assert.equal(await run(app, f.options()), 'writer turn T1 U1');
  assert.equal(loadState(f.stateDir, 'writer').ticket, 'ISS-2');
  assert.equal(JSON.parse(readFileSync(f.recordPath, 'utf8')).ticket, 'ISS-2');
});

test('new writer accepts a brief without an explicit ticket', async (t) => {
  const f = fixture(t);
  writeFileSync(f.recordPath, JSON.stringify(f.record));
  const app = client();
  const withoutFlag = parseCli(['turn', f.stateDir, 'writer', '--prompt-file', f.promptFile,
    '--cwd', f.worktree, '--model', 'm', '--effort', 'high']);
  writeFileSync(f.promptFile, `$vibe resume this session\nProvider: ${PROVIDER_BINDING.name}\n`);
  assert.equal(await run(app, withoutFlag), 'writer turn T1 U1');
  assert.equal(JSON.parse(readFileSync(f.recordPath, 'utf8')).ticket, 'ISS-1');
});

test('a new writer takes its ticket from --ticket when the brief names none', async (t) => {
  const f = fixture(t);
  writeFileSync(f.recordPath, JSON.stringify(f.record));
  writeFileSync(f.promptFile, `$vibe resume this session\nProvider: ${PROVIDER_BINDING.name}\n`);
  const app = client();
  assert.equal(await run(app, f.options('ISS-2')), 'writer turn T1 U1');
  assert.equal(loadState(f.stateDir, 'writer').ticket, 'ISS-2');
});

test('new writer accepts a PRD-origin Vibe session after its live ISS becomes canonical', async (t) => {
  const f = fixture(t);
  writeFileSync(f.recordPath, JSON.stringify({ ...f.record, ticket: 'PRD-9', liveTicket: 'ISS-1' }));
  const app = client();
  writeFileSync(f.promptFile, `$vibe PRD-9\nProvider: ${PROVIDER_BINDING.name}\n`);
  assert.equal(await run(app, f.options('PRD-9')), 'writer turn T1 U1');
  assert.equal(loadState(f.stateDir, 'writer').ticket, 'PRD-9');
});

test('new writer rejects git init plus a hand-written record outside Vibe creation topology', async (t) => {
  const f = fixture(t);
  const fake = join(f.dir, 'standalone');
  execFileSync('git', ['init', '-q', '-b', 'vibe/example', fake]);
  writeFileSync(join(git(fake, 'rev-parse', '--absolute-git-dir'), 'vibe-session.json'), JSON.stringify(f.record));
  const app = client();
  await assert.rejects(run(app, { ...f.options(), cwd: fake }), /needs an owned Vibe-created session/);
  assert.deepEqual(app.calls, []);
});

test('new writer rejects a linked record without Vibe ticket provenance', async (t) => {
  const f = fixture(t);
  const record = { ...f.record };
  delete record.liveTicketCreatedBySession;
  writeFileSync(f.recordPath, JSON.stringify(record));
  const app = client();
  await assert.rejects(run(app, f.options()), /ticket ownership provenance/);
  assert.deepEqual(app.calls, []);
});

test('AC-2 AC-4: new writer still accepts a not-yet-existing worktree path', async (t) => {
  const f = fixture(t);
  const future = join(f.repo, '.claude', 'worktrees', 'vibe-future-worktree');
  const app = client();
  assert.equal(await run(app, { ...f.options(), cwd: future }), 'writer turn T1 U1');
  assert.equal(existsSync(future), false);
  assert.equal(app.calls[0].method, 'thread/start');
});

test('the fleet startup turn with a tracker outage creates its requested worktree and reports the advisory', async t => {
  const f = fixture(t);
  const home = makeHome("fleet-ticket-start-");
  t.after(home.cleanup);
  const checkout = join(home.root, 'checkout');
  makeCheckout({ root: home.root, home: home.home, checkout });
  const operatorEmail = git(checkout, 'log', '-1', '--format=%ae');
  const worktree = join(checkout, '.claude', 'worktrees', 'vibe-iss-1');
  const threadId = 'fixture-fleet-thread';
  const startupDir = join(home.home, '.codex', 'vibe', 'plugin-version');
  mkdirSync(startupDir, { recursive: true });
  writeFileSync(join(startupDir, threadId + '.json'), JSON.stringify({
    conversation: threadId, status: 'current',
    provider: { ...PROVIDER_BINDING, state: 'unprobed', capabilities: [] },
  }));

  const app = client();
  const request = app.request;
  app.request = async (method, params) => {
    const reply = await request(method, params);
    if (method === 'thread/start') return { thread: { id: threadId } };
    if (method !== 'turn/start') return reply;
    assert.ok(params.input.some(item => item.text?.includes('$vibe ISS-1')));
    assert.equal(params.threadId, threadId);
    assert.equal(params.cwd, checkout);
    assert.equal(existsSync(worktree), false);
    // Stand in for the writer's first tool call at the App Server boundary.
    const started = runNode(BUILT_PROVIDER_SESSION_SCRIPT, ['new', '--repo', checkout, '--worktree', worktree,
      '--slug', 'iss-1', '--summary', 'Fleet startup', '--mode', 'seeded', '--ticket', 'ISS-1',
      '--operator-id', 'fixture', '--operator-email', operatorEmail], home.home,
      { CODEX_THREAD_ID: params.threadId, CLAUDE_CODE_SESSION_ID: '' }, undefined, { cwd: params.cwd });
    assert.equal(started.status, 0, started.stderr + JSON.stringify(started.json));
    assert.match(started.stderr, /VIBE_POLICY_ADVISORY .*"code":"SESSION_PROVIDER_UNPROBED".*"recorded":true/);
    assert.equal(started.json.session.liveTicket, null);
    return reply;
  };

  assert.equal(await run(app, { ...f.options(), cwd: worktree }), `writer turn ${threadId} U1`);
  const metadata = git(worktree, 'rev-parse', '--absolute-git-dir');
  const record = JSON.parse(readFileSync(join(metadata, 'vibe-session.json'), 'utf8'));
  assert.equal(record.ticket, 'ISS-1');
  assert.equal(record.liveTicket, null);
  assert.equal(record.provider.state, 'none');
  assert.equal(loadState(f.stateDir, 'writer').cwd, worktree);
});

test('AC-3: saved writer with an active linked Vibe record resumes its existing thread', async (t) => {
  const f = fixture(t);
  writeFileSync(f.recordPath, JSON.stringify(f.record));
  saveState(f.stateDir, 'writer', { threadId: 'T1', cwd: f.worktree, ticket: 'ISS-1', model: 'm', effort: 'high', turns: [] });
  assert.equal(requireResumeSession(loadState(f.stateDir, 'writer'), f.worktree).branch, 'vibe/example');
  const app = client();
  const options = parseCli(['turn', f.stateDir, 'writer', '--prompt-file', f.promptFile]);
  assert.equal(await run(app, options), 'writer turn T1 U1');
  assert.equal(app.calls[0].method, 'thread/resume');
});

test('direct CLI refuses an unrecorded linked worktree before App Server connection', (t) => {
  const f = fixture(t);
  const bin = join(f.dir, 'bin');
  mkdirSync(bin);
  const codex = join(bin, 'codex');
  writeFileSync(codex, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ socketPath: join(f.dir, 'missing.sock') })}'\n`);
  chmodSync(codex, 0o755);
  const result = spawnSync(process.execPath, [new URL('./codex-session.mjs', import.meta.url).pathname,
    'turn', f.stateDir, 'writer', '--prompt-file', f.promptFile, '--cwd', f.worktree,
    '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high'], { encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /needs an owned Vibe-created session/);
  assert.equal(loadState(f.stateDir, 'writer'), null);
});

// Codex runs hooks in the thread's cwd, and a not-yet-existing worktree path can run
// none, so a fleet writer's first $vibe turn recorded no load evidence for its own thread.
test('a new thread whose cwd does not exist yet starts in the checkout that owns the worktree path', async (t) => {
  const f = fixture(t);
  const future = join(f.repo, '.claude', 'worktrees', 'vibe-future');
  const app = client();
  assert.equal(await run(app, { ...f.options(), cwd: future }), 'writer turn T1 U1');
  assert.equal(app.calls.find((call) => call.method === 'thread/start').params.cwd, f.repo);
  assert.equal(app.calls.find((call) => call.method === 'turn/start').params.cwd, f.repo);
  assert.equal(loadState(f.stateDir, 'writer').cwd, future, 'the session stays bound to the worktree vibe new creates');
  assert.equal(existsSync(future), false);
});

test('a new writer whose missing cwd is not under a checkout is refused at launch with the fix', async (t) => {
  const f = fixture(t);
  assert.throws(() => launchCwd(join(f.dir, 'future-worktree')),
    /does not exist.*<checkout>\/\.claude\/worktrees\/<name>.*main checkout.*vibe new/s);
  assert.throws(() => launchCwd(join(f.dir, 'loose', '.claude', 'worktrees', 'vibe-x')), /does not exist/);
  assert.equal(launchCwd(f.worktree), f.worktree);
  const result = spawnSync(process.execPath, [new URL('./codex-session.mjs', import.meta.url).pathname,
    'turn', f.stateDir, 'writer', '--prompt-file', f.promptFile, '--cwd', join(f.dir, 'future-worktree'),
    '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high'], { encoding: 'utf8' });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /future-worktree does not exist.*vibe new creates it/s);
  assert.equal(loadState(f.stateDir, 'writer'), null);
});

// a first turn that ended before vibe new (a refused load check, a question, an early
// stop) left a thread fleet.sh refused every later turn on.
test('a thread whose first turn created no session accepts a $vibe recovery turn for the same ticket and worktree', async (t) => {
  const f = fixture(t);
  const future = join(f.repo, '.claude', 'worktrees', 'vibe-future');
  saveState(f.stateDir, 'writer', { threadId: 'T1', cwd: future, ticket: 'ISS-1', model: 'm', effort: 'high', turns: [{ turnId: 'U0', kind: 'turn' }] });
  const saved = loadState(f.stateDir, 'writer');
  assert.equal(requireResumeSession(saved, future, '$vibe ISS-1 continue\n'), null);
  const app = client();
  const options = parseCli(['turn', f.stateDir, 'writer', '--prompt-file', f.promptFile]);
  assert.equal(await run(app, options), 'writer turn T1 U1');
  assert.deepEqual(app.calls.map((call) => call.method), ['thread/resume', 'turn/start']);
  assert.equal(app.calls[0].params.cwd, f.repo);
  assert.equal(loadState(f.stateDir, 'writer').turns.length, 2);
});

test('a thread with no session accepts a new ticket in its own worktree through a recovery brief', async (t) => {
  const f = fixture(t);
  const future = join(f.repo, '.claude', 'worktrees', 'vibe-future');
  saveState(f.stateDir, 'writer', { threadId: 'T1', cwd: future, ticket: 'ISS-1', model: 'm', effort: 'high', turns: [] });
  const saved = loadState(f.stateDir, 'writer');
  assert.throws(() => requireResumeSession(saved, future, 'keep going\n'), /no vibe session record.*\$vibe recovery brief/s);
  assert.equal(requireResumeSession(saved, future, '$vibe ISS-2\n'), null);
  assert.throws(() => requireResumeSession(saved, f.worktree, '$vibe ISS-1\n'), /bound to/);
  git(f.worktree, 'switch', '-qc', 'vibe/other');
  assert.equal(requireResumeSession({ ...saved, cwd: f.worktree }, f.worktree, '$vibe ISS-1\n'), null);
  writeFileSync(f.promptFile, 'keep going\n');
  const result = spawnSync(process.execPath, [new URL('./codex-session.mjs', import.meta.url).pathname,
    'turn', f.stateDir, 'writer', '--prompt-file', f.promptFile], { encoding: 'utf8' });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /no vibe session record .* yet; send a \$vibe recovery brief/);
  assert.equal(loadState(f.stateDir, 'writer').turns.length, 0);
});

test('a saved writer recovers its existing branch and records it with the dirty tree intact', async (t) => {
  const f = fixture(t);
  git(f.worktree, '-c', 'user.name=Test', '-c', 'user.email=fixture.invalid', 'commit', '--allow-empty', '-qm', 'already committed work');
  writeFileSync(join(f.worktree, 'README'), 'staged change\n');
  git(f.worktree, 'add', 'README');
  writeFileSync(join(f.worktree, 'README'), 'unstaged change\n');
  writeFileSync(join(f.worktree, 'notes'), 'untracked change\n');
  const before = git(f.worktree, 'status', '--short');
  saveState(f.stateDir, 'writer', { threadId: 'T1', cwd: f.worktree, ticket: 'ISS-1', model: 'm', effort: 'high', turns: [] });
  const saved = loadState(f.stateDir, 'writer');
  assert.throws(() => requireResumeSession(saved, f.worktree, 'keep going'), /no vibe session record/);
  assert.equal(requireResumeSession(saved, f.worktree, '$vibe ISS-2'), null);
  assert.equal(requireResumeSession(saved, f.worktree, '$vibe ISS-1'), null);
  const app = client();
  assert.equal(await run(app, f.options(), { control: { identityOf: () => 'fixture controller' } }), 'writer turn T1 U1');
  assert.equal(app.calls[0].params.cwd, f.worktree);
  const created = spawnSync(process.execPath, [new URL('../../vibe/scripts/vibe-sessions.mjs', import.meta.url).pathname,
    'new', '--recover', '--worktree', f.worktree, '--slug', 'example', '--summary', 'Example', '--ticket', 'ISS-1',
    '--operator-id', f.record.operator.id, '--operator-email', f.record.operator.email, '--operator-name', f.record.operator.name], { encoding: 'utf8' });
  assert.equal(created.status, 0, created.stdout + created.stderr);
  const record = requireResumeSession(saved, f.worktree, 'continue');
  assert.equal(record.liveTicket, 'ISS-1');
  assert.equal(record.baseCommit, f.record.baseCommit);
  assert.equal(git(f.worktree, 'status', '--short'), before);
  assert.equal(git(f.worktree, 'show', ':README'), 'staged change');
  assert.equal(readFileSync(join(f.worktree, 'README'), 'utf8'), 'unstaged change\n');
  assert.equal(readFileSync(join(f.worktree, 'notes'), 'utf8'), 'untracked change\n');
});

// Codex pins plugin hook approval to the whole bundle, so every vibe-core release leaves
// its hooks "modified" and failing until they are approved again.
test('a writer launch is refused while any vibe-core Codex hook is not trusted, naming the fix', async (t) => {
  const f = fixture(t);
  const listing = (trustStatus) => ({ data: [{ cwd: f.repo, hooks: [
    { key: 'vibe-core@fixture-market:hooks/hooks.json:user_prompt_submit:0:0', pluginId: 'vibe-core@fixture-market', trustStatus, enabled: true },
    { key: 'vibe-core@fixture-market:hooks/hooks.json:pre_tool_use:0:0', pluginId: 'vibe-core@fixture-market', trustStatus: 'trusted', enabled: true },
    { key: '/fixture/.codex/hooks.json:user_prompt_submit:0:0', pluginId: null, trustStatus: 'untrusted', enabled: true },
  ] }] });
  const future = join(f.repo, '.claude', 'worktrees', 'vibe-future');
  const modified = client();
  modified.request = async (method, params) => {
    modified.calls.push({ method, params });
    if (method === 'hooks/list') return listing('modified');
    throw new Error(`unexpected ${method}`);
  };
  await assert.rejects(launchWriter(modified, { ...f.options(), cwd: future }),
    new RegExp(escapeRegExp(`vibe-core@fixture-market:hooks/hooks.json:user_prompt_submit:0:0 is modified); ${APPROVE_HOOKS}`), 's'));
  assert.deepEqual(modified.calls.map((call) => call.method), ['hooks/list']);
  assert.deepEqual(modified.calls[0].params, { cwds: [f.repo] });
  assert.equal(loadState(f.stateDir, 'writer'), null);

  const trusted = client();
  const request = trusted.request;
  trusted.request = async (method, params) => (method === 'hooks/list' ? listing('trusted') : request(method, params));
  assert.equal(await launchWriter(trusted, { ...f.options(), cwd: future }), 'writer turn T1 U1');
});

// An older vibe registers its own hooks and vibe-core's stand down beside it, so the launch judges those.
test('beside an older vibe the launch check judges the vibe hooks that will run, and demands no vibe-core', async () => {
  const listing = (hooks) => ({ request: async () => ({ data: [{ cwd: '/x', hooks }] }) });
  const hook = (pluginId, trustStatus) => ({ key: `${pluginId}:hooks/hooks.json:pre_tool_use:0:0`, pluginId, trustStatus, enabled: true });
  assert.match(await vibeHookTrustProblem(listing([hook('vibe@fixture-market', 'modified'), hook('vibe-core@fixture-market', 'trusted')]), '/x'),
    new RegExp(`^${escapeRegExp(`vibe's Codex hooks cannot run (vibe@fixture-market:hooks/hooks.json:pre_tool_use:0:0 is modified); ${approveHooksStep('the vibe plugin', 'vibe')}`)}`));
  assert.equal(await vibeHookTrustProblem(listing([hook('vibe@fixture-market', 'trusted')]), '/x'), null, 'an older vibe needs no vibe-core');
  assert.equal(await vibeHookTrustProblem(listing([hook('vibe@fixture-market', 'trusted'), hook('vibe-core@fixture-market', 'modified')]), '/x'), null,
    "vibe-core's hooks stand down beside an older vibe, so they do not decide");
});

test('an App Server without hooks/list refuses with the upgrade step; other listing failures retain their cause', async () => {
  const old = { request: async () => { throw new Error('unknown variant `hooks/list`'); } };
  assert.match(await vibeHookTrustProblem(old, '/x'), /cannot prove hook trust; update it/);
  const broken = { request: async () => { throw new Error('socket closed'); } };
  assert.match(await vibeHookTrustProblem(broken, '/x'), /could not list Codex hooks: socket closed/);
  const disabled = { request: async () => ({ data: [{ hooks: [{ key: 'vibe-core@fixture-market:k', pluginId: 'vibe-core@fixture-market', trustStatus: 'trusted', enabled: false }] }] }) };
  assert.match(await vibeHookTrustProblem(disabled, '/x'), /vibe-core@fixture-market:k is disabled/);
});

// vibe 1.1.71 ships no hooks of its own, and Codex installs no plugin dependency, so a vibe
// update without vibe-core leaves every guard off; the launch says how to add it.
test('a writer launch is refused when vibe-core lists no hooks, naming the add command and /hooks', async () => {
  const listing = (hooks) => ({ request: async () => ({ data: [{ cwd: '/x', hooks }] }) });
  const userHook = { key: '/fixture/.codex/hooks.json:user_prompt_submit:0:0', pluginId: null, trustStatus: 'trusted', enabled: true };
  for (const hooks of [[], [userHook]]) {
    assert.equal(await vibeHookTrustProblem(listing(hooks), '/x'),
      `vibe-core's Codex hooks are not installed, so vibe's guards cannot run; run \`${VIBE_CORE_INSTALL.codex}\`, then ${APPROVE_HOOKS}, then launch again`);
  }
  const core = { key: 'vibe-core@fixture-market:hooks/hooks.json:pre_tool_use:0:0', pluginId: 'vibe-core@fixture-market', trustStatus: 'trusted', enabled: true };
  assert.equal(await vibeHookTrustProblem(listing([userHook, core]), '/x'), null);
});

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
