import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixture, PLUGIN_ROOT, remoteConfig, TIMEOUT, waitFor } from './fleet-test-support.mjs';
import { remotePreviewEvidence } from '../../vibe/scripts/dist/main-sync.mjs';
import { MARKETPLACE, OWN_PLUGIN } from '../../vibe/scripts/plugin-cli.mjs';
import { recordUsageReading } from '../../codex-fleet-monitor/scripts/usage-state.mjs';
import { PROVIDER_ROOT } from '../../vibe/scripts/test-fixtures.mjs';
import { enqueue, parseClaudeCli, providerReadTools, runClaude, runQueue } from './claude-session.mjs';
import { parseCli as parseCodexCli, run as runCodex } from './codex-session.mjs';
import { processInfo } from '../../vibe/scripts/session-processes.mjs';
import { activeClaudeProcess, runnerState } from '../../../lib/codex-fleet-monitor/scripts/claude-turns.mjs';
import { endClient, linkedVibeWorktreeFixture } from './codex-session-test-support.mjs';
import { readProcessIdentity } from '../../../shared/process-identity.mjs';

const SCRIPTS = fileURLToPath(new URL('.', import.meta.url));
const LIVENESS = join(PLUGIN_ROOT, 'lib', 'codex-fleet-monitor', 'scripts', 'liveness.mjs');
const LONG = { timeout: 60_000 };

// A fake Claude Code: `plugin list --json` names this vibe; a `-p` run logs its argv, stdin and cwd, prints a
// stream-json init, then holds until <gate> exists and prints an assistant message and a successful result.
function fakeClaude(ownerPid) {
  const identity = readProcessIdentity(ownerPid);
  assert.ok(identity, 'the test process has a readable identity');
  return `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
if (args.join(' ') === 'plugin list --json') {
  console.log(JSON.stringify([{ id: ${JSON.stringify(`${OWN_PLUGIN}@${MARKETPLACE}`)}, enabled: true, installPath: ${JSON.stringify(PLUGIN_ROOT)} }]));
  process.exit(0);
}
let input = '';
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', async () => {
  // The production runner is detached. Only the stand-in follows the test's lifetime.
  const { processIdentityStatus } = await import(${JSON.stringify(new URL('../../../shared/process-identity.mjs', import.meta.url).href)});
  const stopIfTestEnded = () => {
    if (processIdentityStatus(${ownerPid}, ${JSON.stringify(identity)}) === 'dead') process.exit(1);
  };
  stopIfTestEnded();
  setInterval(stopIfTestEnded, 250).unref();
  const session = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1];
  const out = (event) => process.stdout.write(JSON.stringify(event) + '\\n');
  out({ type: 'system', subtype: 'init', session_id: session });
  const finish = () => {
    out({ type: 'assistant', session_id: session, message: { content: [{ type: 'text', text: 'Pushed the fix. Should I open the PR?' }] } });
    out({ type: 'result', subtype: 'success', is_error: false, session_id: session, result: 'Pushed the fix. Should I open the PR?' });
    process.exit(0);
  };
  const gate = process.env.FAKE_CLAUDE_GATE;
  const parent = require('node:path').dirname(gate);
  // Record child completion independently of the runner. Its lock can outlive it.
  process.once('exit', () => {
    if (fs.existsSync(parent)) fs.writeFileSync(gate + '.' + process.pid + '.released', '');
  });
  process.once('SIGTERM', () => process.exit(143));
  const watcher = fs.watch(parent, () => release());
  function release() {
    if (!fs.existsSync(gate) && fs.existsSync(parent)) return;
    watcher.close();
    finish();
  }
  fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, input, cwd: process.cwd(), pid: process.pid }) + '\\n');
  release();
});
`;
}

/** Subscribe before reading the witness. Watch an existing ancestor while the runner creates a directory. */
function waitForFixture(directory, ready, description) {
  return new Promise((resolve, reject) => {
    let watcher;
    let watched;
    let settled = false;
    const done = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      watcher?.close();
      if (error) reject(error); else resolve();
    };
    const check = () => {
      if (settled) return;
      try {
        let parent = directory;
        while (!existsSync(parent)) parent = dirname(parent);
        if (parent !== watched) {
          const next = watch(parent, check);
          next.on('error', done);
          watcher?.close();
          watcher = next;
          watched = parent;
        }
        if (ready()) done();
      } catch (error) { done(error); }
    };
    const deadline = setTimeout(() => done(new Error('No fixture event for ' + description)), 15_000);
    check();
  });
}

/** fleet.sh's fixture with real Node for the Claude path and a gated fake Claude Code on PATH. */
function claudeFixture(t, config) {
  const f = fixture(config);
  const bin = join(f.root, 'bin');
  const installClaude = ownerPid => writeFileSync(join(bin, 'claude'), fakeClaude(ownerPid), { mode: 0o755 });
  installClaude(process.pid);
  // Only the board and provider admission stay recorded; everything the Claude path runs is real.
  writeFileSync(join(bin, 'node'), `#!/usr/bin/env bash\ncase "$1" in *board.mjs) printf "arg:%s\\n" "$@" >&2; exit 0;; esac\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
  chmodSync(join(bin, 'node'), 0o755);
  const worktree = join(f.root, 'checkout', '.claude', 'worktrees', 'vibe-iss-1');
  mkdirSync(worktree, { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q', '-b', 'vibe/iss-1', worktree]).status, 0);
  const calls = join(f.root, 'claude-calls.jsonl');
  const gate = join(f.root, 'claude-gate');
  const env = { HOME: join(f.root, 'home'), CLAUDE_BIN: join(bin, 'claude'), FAKE_CLAUDE_LOG: calls, FAKE_CLAUDE_GATE: gate };
  const fleet = f.run;
  const run = (args) => fleet(args, env);
  const brief = (name, text) => {
    const file = join(f.root, 'prompts', name);
    writeFileSync(file, text);
    return file;
  };
  const claudeCalls = () => {
    const text = existsSync(calls) ? readFileSync(calls, 'utf8') : '';
    return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map(line => JSON.parse(line));
  };
  const waitForCalls = count => waitForFixture(f.root, () => claudeCalls().length === count, count + ' Claude calls');
  t.after(async () => {
    writeFileSync(gate, '');
    const runners = [join(f.orch, 'sessions'), join(f.root, 'remote', 'sessions')]
      .flatMap(stateDir => existsSync(stateDir) ? readdirSync(stateDir)
        .filter(entry => entry.endsWith('.claude'))
        .map(entry => ({ stateDir, entry, name: entry.slice(0, -'.claude'.length) })) : []);
    await Promise.all(runners.map(({ stateDir, entry, name }) =>
      waitForFixture(join(stateDir, entry), () => !['live', 'unknown'].includes(runnerState(stateDir, name).status), name + ' runner release')));
    const children = new Set([
      ...claudeCalls().map(call => call.pid),
      ...runners.map(({ stateDir, name }) => activeClaudeProcess(stateDir, name)?.pid).filter(Boolean),
    ]);
    await Promise.all([...children].map(pid => waitForFixture(f.root,
      () => existsSync(gate + '.' + pid + '.released') || !processInfo(pid), 'Claude child release')));
    rmSync(f.root, { recursive: true, force: true });
  });
  Object.assign(f, { worktree, gate, run, brief, claudeCalls, waitForCalls, installClaude, env });
  return f;
}

/**
 * A provider at `dir` under made-up names, tracker server `acme` and graph server `acme-graph`, with the bundled
 * provider's graph operations and tracker reads and writes; returns its binding with the tickets and the graph.
 */
function acmeProvider(dir) {
  const { vibeProvider, data } = JSON.parse(readFileSync(join(PROVIDER_ROOT, 'provider.json'), 'utf8'));
  mkdirSync(join(dir, '.claude-plugin'), { recursive: true });
  writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'acme-provider' }));
  writeFileSync(join(dir, 'provider.json'), JSON.stringify({ vibeProvider, name: 'acme-provider', references: 'references',
    capabilities: { tickets: { needs: [] }, graph: { needs: [] } },
    data: { tickets: { ...data.tickets, server: 'acme' }, graph: { ...data.graph, server: 'acme-graph' } } }));
  return { state: 'bound', name: 'acme-provider', root: dir, capabilities: ['tickets', 'graph'] };
}

const exitRecords = (stateDir, name) => {
  const dir = join(stateDir, `${name}.claude`, 'turns');
  return existsSync(dir) ? readdirSync(dir).filter((entry) => entry.endsWith('.exit.json')).length : 0;
};

const waitForExits = (stateDir, name, count) => waitForFixture(join(stateDir, name + '.claude', 'turns'),
  () => exitRecords(stateDir, name) === count, name + ' turn completion');

const liveness = (f, stateDir, name) => spawnSync(process.execPath, [LIVENESS, stateDir, name], {
  encoding: 'utf8', env: { ...process.env, PATH: '/usr/bin:/bin' }, timeout: 20_000,
}).stdout.trim();

test('a local Claude turn starts a headless writer in the worktree, returns while it runs, and records a Codex-shaped session', LONG, async (t) => {
  const f = claudeFixture(t);
  const state = join(f.orch, 'sessions');
  const ran = f.run(['local', 'session', 'turn', 'w1', '--runtime', 'claude', '--prompt-file', f.brief('w1-start.md', 'Invoke vibe first for ISS-1.\n'),
    '--cwd', f.worktree, '--ticket', 'ISS-1']);
  assert.equal(ran.status, 0, ran.stderr);
  const [, sessionId, turnId] = /^w1 turn (\S+) (\S+)$/m.exec(ran.stdout) ?? [];
  assert.ok(sessionId, ran.stdout);
  // The board row is admitted with the Claude runtime, like a Codex writer's.
  assert.match(ran.stderr, /arg:--runtime\narg:claude/);
  // No usage was ever read here: the route warns and names a re-read, and the turn still went ahead.
  assert.match(ran.stderr, /usage-route WARN claude local UNREAD .*the move goes ahead/);
  const record = JSON.parse(readFileSync(join(state, 'w1.json'), 'utf8'));
  assert.deepEqual({ runtime: record.runtime, threadId: record.threadId, cwd: record.cwd, ticket: record.ticket, turn: record.turns[0].turnId },
    { runtime: 'claude', threadId: sessionId, cwd: f.worktree, ticket: 'ISS-1', turn: turnId });
  await f.waitForCalls(1);
  const [call] = f.claudeCalls();
  assert.equal(call.cwd, f.worktree);
  assert.deepEqual(call.args.slice(0, 6), ['-p', '--verbose', '--output-format', 'stream-json', '--session-id', sessionId]);
  assert.match(call.input, /^Invoke vibe first for ISS-1\./);
  assert.match(call.input, /From the fleet orchestrator, not the operator/);
  // A writer recorded as Claude keeps its runtime when the flag is left out.
  const reading = f.run(['local', 'session', 'last', 'w1']);
  assert.equal(reading.status, 0, reading.stderr);
  assert.match(reading.stdout, /^w1 inProgress \d+ -$/m);
  assert.match(liveness(f, state, 'w1'), /^w1 inProgress \d+ -$/, 'the watcher reads it with no Codex on PATH');
  writeFileSync(f.gate, '');
  await waitForExits(state, 'w1', 1);
  assert.equal(liveness(f, state, 'w1'), 'w1 completed 3 - NEEDS-REPLY "Pushed the fix. Should I open the PR?"');
  const final = f.run(['local', 'session', 'last', 'w1', '--runtime', 'claude']);
  assert.equal(final.stdout.trim(), `w1 completed 3 - NEEDS-REPLY "Pushed the fix. Should I open the PR?"\n--- turn ${turnId} completed\nPushed the fix. Should I open the PR?`);
});

test('killing the test process releases its detached runner and stand-in', LONG, async t => {
  const f = claudeFixture(t);
  const stateDir = join(f.orch, 'sessions');
  const script = `
    import { readFileSync } from 'node:fs';
    import { test } from 'node:test';
    import { runClaude } from ${JSON.stringify(new URL('./claude-session.mjs', import.meta.url).href)};
    const [stateDir, cwd, promptFile] = process.argv.slice(1);
    test('hold a fixture turn', async () => {
      readFileSync(0);
      await runClaude({ command: 'turn', stateDir, name: 'probe', cwd, promptFile });
      await new Promise(() => { setInterval(() => {}, 1000); });
    });
  `;
  const testProcess = spawn(process.execPath, ['--input-type=module', '-e', script,
    stateDir, f.worktree, f.prompt], { env: { ...process.env, ...f.bound, ...f.env }, stdio: ['pipe', 'ignore', 'ignore'] });
  const stopped = once(testProcess, 'exit');
  try {
    f.installClaude(testProcess.pid);
    testProcess.stdin.end();
    await f.waitForCalls(1);
    const { owner, status } = runnerState(stateDir, 'probe');
    const [{ pid }] = f.claudeCalls();
    assert.equal(status, 'live');
    assert.ok(processInfo(pid), 'the stand-in was running before the test stopped');
    assert.equal(testProcess.kill('SIGKILL'), true);
    assert.deepEqual(await stopped, [null, 'SIGKILL']);
    await waitFor(() => !processInfo(pid) && !processInfo(owner.pid), 5000);
  } finally {
    if (testProcess.exitCode === null && testProcess.signalCode === null) testProcess.kill('SIGKILL');
    await stopped;
  }
});

test('a Claude writer started through fleet.sh is listed for the watcher, may read the bound graph and tracker without a prompt, and is told to end its turn to ask', LONG, async (t) => {
  const f = claudeFixture(t);
  const state = join(f.orch, 'sessions');
  const provider = acmeProvider(join(f.root, 'acme-provider'));
  const ran = f.run(['local', 'session', 'turn', 'w1', '--runtime', 'claude', '--prompt-file', f.brief('w1-start.md', 'Invoke vibe first for ISS-1.\n'),
    '--cwd', f.worktree, '--ticket', 'ISS-1', '--lead-provider', JSON.stringify(provider)]);
  assert.equal(ran.status, 0, ran.stderr);
  assert.equal(readFileSync(join(f.orch, 'sessions.txt'), 'utf8'), 'local w1\n');
  await f.waitForCalls(1);
  const [call] = f.claudeCalls();
  const allowed = call.args[call.args.indexOf('--allowedTools') + 1].split(',');
  for (const tool of ['Read', 'Bash', 'mcp__acme-graph__sync_status', 'mcp__acme-graph__code_tests_for_changes',
    'mcp__acme__get-document', 'mcp__acme__get-document-comments', 'mcp__acme__search']) {
    assert.ok(allowed.includes(tool), `${tool} is not in ${allowed.join(',')}`);
  }
  assert.deepEqual(allowed.filter((tool) => /create|update|upload/.test(tool)), [], 'no tracker write is granted');
  // Exactly the provider's tracker reads, in the underscore and hyphen spellings, and nothing else of the tracker's.
  const { readOperations } = JSON.parse(readFileSync(join(provider.root, 'provider.json'), 'utf8')).data.tickets;
  assert.deepEqual(allowed.filter((tool) => tool.startsWith('mcp__acme__')).sort(),
    [...new Set(readOperations.flatMap((operation) => [`mcp__acme__${operation}`, `mcp__acme__${operation.replaceAll('_', '-')}`]))].sort());
  assert.match(call.input, /When you need an answer from the orchestrator, end your turn with the question as your last message/);
  assert.match(call.input, /^Final report: end it with the unchanged output of `node ".*pre-pr-lanes\.mjs" list --worktree ".+"`\. It is information only/m,
    'the brief asks for the lane list whatever its own text says');
  writeFileSync(f.gate, '');
  await waitForExits(state, 'w1', 1);
  // The listed name is what the watcher reads: the finished turn's question is its line.
  assert.equal(liveness(f, state, 'w1'), 'w1 completed 3 - NEEDS-REPLY "Pushed the fix. Should I open the PR?"');
});

test('a binding that claims only the graph grants its graph reads and no tracker tool', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-provider-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tools = providerReadTools({ ...acmeProvider(dir), capabilities: ['graph'] });
  assert.ok(tools.includes('mcp__acme-graph__sync_status'), tools.join(','));
  assert.deepEqual(tools.filter((tool) => tool.startsWith('mcp__acme__')), []);
});

test('a fresh with no provider binding, as over ssh, keeps the read-only tools its record grants and warns', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-fresh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // No chat names a binding: the remote host runs the fresh without the lead's.
  const ids = ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID'];
  const env = Object.fromEntries(ids.map((key) => [key, process.env[key]]));
  for (const key of ids) Reflect.deleteProperty(process.env, key);
  t.after(() => { for (const key of ids) if (env[key] === undefined) Reflect.deleteProperty(process.env, key); else process.env[key] = env[key]; });
  const granted = ['mcp__acme-graph__sync_status', 'mcp__acme__get_document'];
  writeFileSync(join(dir, 'w1.json'), JSON.stringify({ runtime: 'claude', threadId: 's1', cwd: dir, turns: [], readTools: granted }));
  const prompt = join(dir, 'fresh.md');
  writeFileSync(prompt, 'Start again from the plan.\n');
  const warnings = [];
  await runClaude({ command: 'fresh', stateDir: dir, name: 'w1', promptFile: prompt },
    { warn: (text) => warnings.push(text), start: () => {}, waitMs: 0 });
  const record = JSON.parse(readFileSync(join(dir, 'w1.json'), 'utf8'));
  assert.notEqual(record.threadId, 's1', 'the fresh started a new session');
  assert.deepEqual(record.readTools, granted);
  assert.ok(warnings.some((text) => /no provider binding could be read/.test(text)), warnings.join('\n'));
});

test('a remote Claude turn runs on the remote host, is steered there and read back, and ends with the turn-end check', LONG, async (t) => {
  const f = claudeFixture(t, '');
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root));
  const remoteState = join(f.root, 'remote', 'sessions');
  const started = f.run(['remote', 'session', 'turn', 'w1', '--runtime', 'claude', '--prompt-file', f.brief('w1-start.md', 'Invoke vibe first for ISS-1.\n'),
    '--cwd', f.worktree, '--ticket', 'ISS-1']);
  assert.equal(started.status, 0, started.stderr);
  const [, sessionId] = /^w1 turn (\S+) \S+$/m.exec(started.stdout) ?? [];
  assert.ok(sessionId, started.stdout);
  // The same marker and record a Codex writer leaves, with the Claude session as its thread.
  assert.deepEqual(JSON.parse(readFileSync(join(f.orch, 'sessions', 'w1.remote.json'), 'utf8')), { host: 'box', stateDir: remoteState });
  assert.ok(!existsSync(join(f.orch, 'sessions', 'w1.remote.pending.json')));
  assert.equal(readFileSync(join(f.orch, 'sessions.txt'), 'utf8'), 'remote w1\n', 'the watcher lists it as a remote writer');
  assert.equal(JSON.parse(readFileSync(join(remoteState, 'w1.json'), 'utf8')).threadId, sessionId);
  assert.ok(!readdirSync(remoteState).some((entry) => entry.includes('.preflight.')), 'the fleet claim was settled');
  // fleet.sh returned while the writer still runs.
  await f.waitForCalls(1);
  assert.equal(exitRecords(remoteState, 'w1'), 0);
  const steered = f.run(['remote', 'session', 'steer', 'w1', '--runtime', 'claude', '--prompt-file', f.brief('w1-steer.md', 'Also cover the empty state.\n')]);
  assert.equal(steered.status, 0, steered.stderr);
  assert.match(steered.stdout, new RegExp(`^w1 steer ${sessionId} \\S+$`, 'm'));
  assert.match(steered.stderr, /a turn is running, .*this steer is queued until that turn ends/);
  const during = f.run(['remote', 'session', 'last', 'w1', '--runtime', 'claude']).stdout;
  assert.match(during, /^w1 inProgress /m);
  assert.match(during, /^--- waiting steer queued \d{4}-\S+Z, not delivered yet: Also cover the empty state\.$/m);
  writeFileSync(f.gate, '');
  await waitForExits(remoteState, 'w1', 2);
  const [first, second] = f.claudeCalls();
  assert.equal(first.cwd, f.worktree);
  // The steer reached the same session, resumed, once the running turn ended.
  assert.deepEqual(second.args.slice(4, 6), ['--resume', sessionId]);
  assert.match(second.input, /^Also cover the empty state\./);
  const read = f.run(['remote', 'session', 'last', 'w1', '--runtime', 'claude', '--count', '2']);
  assert.equal(read.status, 0, read.stderr);
  assert.match(read.stdout, /^w1 completed 3 - NEEDS-REPLY "Pushed the fix\. Should I open the PR\?"$/m);
  assert.equal(read.stdout.match(/^--- turn \S+ completed$/gm).length, 2);
  assert.doesNotMatch(read.stdout, /waiting/, 'a delivered steer is no longer listed');
  const ended = f.run(['remote', 'session', 'end', 'w1', '--runtime', 'claude', '--reason', 'stopped']);
  assert.equal(ended.status, 0, ended.stderr);
  assert.match(ended.stdout, new RegExp(`^w1 ended ${sessionId} stopped$`, 'm'));
  const record = JSON.parse(readFileSync(join(remoteState, 'w1.json'), 'utf8'));
  assert.equal(record.ended.reason, 'stopped');
  assert.ok(record.turnEnd, 'the turn-end check ran and its result is on the record');
});

test('a Claude runner delivers a queued brief after the controller releases its lock during inspection', LONG, t => {
  const f = claudeFixture(t);
  const stateDir = join(f.orch, 'sessions');
  const name = 'aster';
  const lock = join(stateDir, name + '.json.control');
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: 987654, identity: 'previous controller', token: 'previous' }));
  writeFileSync(join(stateDir, name + '.json'), JSON.stringify({
    runtime: 'claude', threadId: 'aster-session', cwd: f.worktree, turns: [],
  }));
  writeFileSync(f.gate, '');

  const worker = `
    import assert from 'node:assert/strict';
    import { rmSync } from 'node:fs';
    import { enqueue, runQueue } from ${JSON.stringify(new URL('./claude-session.mjs', import.meta.url).href)};
    const [stateDir, name, lock] = process.argv.slice(1);
    enqueue(stateDir, name, { id: 'queued-brief', text: 'Deliver this brief.' });
    let released = false;
    process.exitCode = await runQueue(stateDir, name, {
      controlOptions: {
        identityOf(pid) {
          if (pid === process.pid) return 'current controller';
          rmSync(lock, { recursive: true });
          released = true;
          return null;
        },
      },
    });
    assert.equal(released, true, 'the previous controller released its lock during inspection');
  `;
  const ran = spawnSync(process.execPath, ['--input-type=module', '-e', worker, stateDir, name, lock], {
    env: { ...process.env, ...f.env }, encoding: 'utf8', timeout: LONG.timeout,
  });
  assert.equal(ran.status, 0, ran.stderr || ran.error?.message);
  assert.deepEqual(f.claudeCalls().map(call => call.input), ['Deliver this brief.']);
  assert.equal(exitRecords(stateDir, name), 1);
});

test('a Claude runner delivers a queued brief when the previous runner releases its lock before inspection', LONG, t => {
  const f = claudeFixture(t);
  const stateDir = join(f.orch, 'sessions');
  const name = 'aster';
  const lock = join(stateDir, name + '.claude', 'run.lock');
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(stateDir, name + '.json'), JSON.stringify({
    runtime: 'claude', threadId: 'aster-session', cwd: f.worktree, turns: [],
  }));
  writeFileSync(f.gate, '');

  const worker = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { enqueue, runQueue } from ${JSON.stringify(new URL('./claude-session.mjs', import.meta.url).href)};
    const [stateDir, name, lock] = process.argv.slice(1);
    enqueue(stateDir, name, { id: 'queued-brief', text: 'Deliver this brief.' });
    const mkdir = fs.mkdirSync;
    let released = false;
    fs.mkdirSync = (directory, ...args) => {
      try { return mkdir(directory, ...args); }
      catch (error) {
        if (directory === lock && error.code === 'EEXIST') {
          fs.rmSync(lock, { recursive: true });
          released = true;
        }
        throw error;
      }
    };
    syncBuiltinESMExports();
    process.exitCode = await runQueue(stateDir, name);
    assert.equal(released, true, 'the previous runner released its lock after mkdir reported contention');
  `;
  const ran = spawnSync(process.execPath, ['--input-type=module', '-e', worker, stateDir, name, lock], {
    env: { ...process.env, ...f.env }, encoding: 'utf8', timeout: LONG.timeout,
  });
  assert.equal(ran.status, 0, ran.stderr || ran.error?.message);
  assert.deepEqual(f.claudeCalls().map(call => call.input), ['Deliver this brief.']);
  assert.equal(exitRecords(stateDir, name), 1);
});

const REFUSED_BRANCH = /exact active owned session branch/;
for (const [label, moved] of [['whose worktree moved to another branch', true], ['whose worktree did not move', false]]) {
  test(`a Claude session ${label} starts each turn with a current record`, LONG, async t => {
    const { dir, worktree, recordPath, record } = linkedVibeWorktreeFixture(t);
    const saved = JSON.stringify({ ...record, mode: null });
    writeFileSync(recordPath, saved, { mode: 0o600 });
    const stateDir = join(dir, 'sessions');
    mkdirSync(stateDir);
    writeFileSync(join(stateDir, 'aster.json'), JSON.stringify({ runtime: 'claude', threadId: 'aster-session', cwd: worktree, turns: [] }));
    // Each turn logs the record its writer would read.
    const seen = join(dir, 'seen.jsonl');
    const bin = join(dir, 'claude');
    writeFileSync(bin, `#!${process.execPath}
const fs = require('fs');
const input = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(seen)}, JSON.stringify({ input, record: fs.readFileSync(${JSON.stringify(recordPath)}, 'utf8') }) + '\\n');
console.log(JSON.stringify({ type: 'result', session_id: 'aster-session' }));
`, { mode: 0o755 });
    const syncProblem = () => { try { remotePreviewEvidence(worktree); return ''; } catch (error) { return error.message; } };
    const turn = async id => {
      enqueue(stateDir, 'aster', { id, text: id });
      assert.equal(await runQueue(stateDir, 'aster', { bin }), 0);
      const last = readFileSync(seen, 'utf8').trim().split('\n').map(line => JSON.parse(line)).at(-1);
      assert.equal(last.input, id);
      return last.record;
    };
    assert.equal(await turn('first'), saved, 'a turn on the recorded branch writes nothing');
    if (moved) {
      assert.equal(spawnSync('git', ['-C', worktree, 'switch', '-qc', 'claude/ci-next']).status, 0);
      assert.match(syncProblem(), REFUSED_BRANCH);
    }
    const next = await turn('second');
    if (!moved) return assert.equal(next, saved);
    const current = JSON.parse(next);
    assert.equal(current.branch, 'claude/ci-next');
    assert.deepEqual(current.branchHistory.map(({ from, to }) => [from, to]), [['vibe/example', 'claude/ci-next']]);
    assert.equal(current.liveTicket, 'ISS-1');
    assert.doesNotMatch(syncProblem(), REFUSED_BRANCH, 'main sync accepts the moved session');
    // The function's own checks stay: a record of another worktree is left alone, and the brief is still delivered.
    const foreign = JSON.stringify({ ...current, worktree: dir });
    writeFileSync(recordPath, foreign);
    assert.equal(spawnSync('git', ['-C', worktree, 'switch', '-qc', 'claude/ci-third']).status, 0);
    assert.equal(await turn('third'), foreign);
  });
}

test('a remote Codex-to-Claude takeover keeps the worktree in place and sends the preamble plus the saved brief', LONG, async (t) => {
  const f = claudeFixture(t, '');
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root));
  const remoteState = join(f.root, 'remote', 'sessions');
  mkdirSync(join(remoteState, '.fleet-orchestrator'), { recursive: true });
  // The Codex writer's brief went out through an older shipment; only the stable store still holds it.
  writeFileSync(join(remoteState, '.fleet-orchestrator', 'w1-01-start.md'), '$vibe ISS-7 original brief: build the empty state.\n');
  const codex = { threadId: 'codex-thread-1', cwd: f.worktree, ticket: 'ISS-7',
    turns: [{ turnId: 'codex-turn-1', kind: 'turn', promptFile: join(remoteState, '.fleet-orchestrator.current', 'w1-01-start.md') }] };
  writeFileSync(join(remoteState, 'w1.json'), JSON.stringify(codex));
  mkdirSync(join(f.orch, 'sessions'), { recursive: true });
  writeFileSync(join(f.orch, 'sessions', 'w1.remote.json'), JSON.stringify({ host: 'box', stateDir: remoteState }));
  writeFileSync(join(f.orch, 'board.json'), JSON.stringify({ writers: { w1: { runtime: 'codex', where: 'remote', worktree: f.worktree, tickets: ['ISS-7'] } } }));
  const refsBefore = spawnSync('git', ['-C', f.worktree, 'for-each-ref'], { encoding: 'utf8' }).stdout;
  const taken = f.run(['remote', 'session', 'turn', 'w1', '--runtime', 'claude', '--prompt-file', f.brief('w1-takeover.md', 'Codex usage is at its limit; continue here.\n')]);
  assert.equal(taken.status, 0, taken.stderr);
  assert.match(taken.stderr, /takes over Codex thread codex-thread-1/);
  // The board row stays and becomes a Claude writer's.
  assert.match(taken.stderr, /arg:writer\narg:w1\narg:--runtime\narg:claude/);
  const record = JSON.parse(readFileSync(join(remoteState, 'w1.json'), 'utf8'));
  assert.equal(record.runtime, 'claude');
  assert.equal(record.cwd, f.worktree);
  assert.equal(record.ticket, 'ISS-7');
  assert.notEqual(record.threadId, 'codex-thread-1');
  assert.equal(record.takeover.fromThreadId, 'codex-thread-1');
  assert.deepEqual(JSON.parse(readFileSync(record.takeover.archived, 'utf8')), codex);
  await f.waitForCalls(1);
  const [call] = f.claudeCalls();
  assert.equal(call.cwd, f.worktree, 'the Claude writer runs in the Codex writer\'s worktree');
  assert.match(call.input, new RegExp(`^Invoke ${OWN_PLUGIN}:vibe first: resume the vibe session for ISS-7`));
  assert.match(call.input, /^Takeover: a Codex vibe session wrote this branch and stopped/m);
  assert.match(call.input, /Codex usage is at its limit; continue here\./);
  assert.match(call.input, /Saved brief of the Codex writer \(.*w1-01-start\.md\):\n\n\$vibe ISS-7 original brief: build the empty state\./);
  assert.equal(spawnSync('git', ['-C', f.worktree, 'for-each-ref'], { encoding: 'utf8' }).stdout, refsBefore, 'no scratch ref');
  assert.match(liveness(f, remoteState, 'w1'), /^w1 inProgress /);
});

// fleet.sh executes the shipped Codex session over loopback. The fake App Server answers over stdio.
function remoteCodexAppServer(f, { replies = {}, errors = {} } = {}) {
  const rpcLog = join(f.root, 'codex-requests.jsonl');
  const frames = new URL('../../../lib/codex-fleet-monitor/scripts/liveness.mjs', import.meta.url).href;
  writeFileSync(join(f.root, 'bin', 'codex'), `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const args = process.argv.slice(2);
if (args[0] === 'plugin' && args[1] === 'list') {
  console.log(JSON.stringify({ installed: [{ name: ${JSON.stringify(OWN_PLUGIN)}, installed: true, enabled: true, source: { path: ${JSON.stringify(PLUGIN_ROOT)} } }] }));
} else if (args[0] === 'app-server' && args[1] === 'daemon') {
  console.log(JSON.stringify({ socketPath: '/fixture/app-server.sock' }));
} else if (args[0] === 'app-server' && args[1] === 'proxy') {
  import(${JSON.stringify(frames)}).then(({ decodeFrames, encodeFrame }) => {
    const responses = {
      initialize: {}, 'hooks/list': { data: [{ hooks: [{ pluginId: 'vibe-core@fixture-market', key: 'fixture-hook', trustStatus: 'trusted', enabled: true }] }] },
      'thread/start': { thread: { id: 'remote-codex-thread' } }, 'thread/name/set': {},
      'threadSection/list': { data: [], nextCursor: null }, 'threadSection/create': { section: { id: 'workers' } },
      'thread/section/move': {}, 'turn/start': { turn: { id: 'remote-turn' } },
      ...${JSON.stringify(replies)},
    };
    const failures = ${JSON.stringify(errors)};
    let buffer = Buffer.alloc(0);
    let upgraded = false;
    process.stdin.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const end = buffer.indexOf('\\r\\n\\r\\n');
        if (end < 0) return;
        const key = /Sec-WebSocket-Key: ([^\\r\\n]+)/i.exec(buffer.subarray(0, end).toString())[1];
        const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        process.stdout.write('HTTP/1.1 101 Switching Protocols\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
        buffer = buffer.subarray(end + 4);
        upgraded = true;
      }
      const decoded = decodeFrames(buffer);
      buffer = decoded.remainder;
      for (const frame of decoded.frames) {
        if (frame.opcode !== 1) continue;
        const { id, method, params } = JSON.parse(frame.payload.toString());
        if (id === undefined) continue;
        appendFileSync(${JSON.stringify(rpcLog)}, JSON.stringify({ method, params }) + '\\n');
        const error = failures[method] ?? (Object.hasOwn(responses, method) ? null
          : 'unexpected fixture request: ' + method + ' ' + (params?.threadId ?? ''));
        const response = error ? { id, error: { code: -32602, message: error } } : { id, result: responses[method] };
        process.stdout.write(encodeFrame(JSON.stringify(response)));
      }
    });
  });
} else process.exitCode = 2;
`, { mode: 0o755 });
  return () => readFileSync(rpcLog, 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

test('remote fresh moves a Claude writer to Codex through the remote session route', LONG, (t) => {
  const f = claudeFixture(t, '');
  const { worktree, recordPath, record } = linkedVibeWorktreeFixture(t);
  writeFileSync(recordPath, JSON.stringify(record));
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root));
  const remoteState = join(f.root, 'remote', 'sessions');
  const claudeDir = join(remoteState, 'w1.claude');
  const remoteRecord = join(remoteState, 'w1.json');
  mkdirSync(claudeDir, { recursive: true });
  const prior = { runtime: 'claude', threadId: 'prior-claude-thread', cwd: worktree, ticket: 'ISS-1', turns: [] };
  writeFileSync(remoteRecord, JSON.stringify(prior));
  writeFileSync(join(claudeDir, 'runner.log'), 'fixture Claude evidence');
  mkdirSync(join(f.orch, 'sessions'), { recursive: true });
  const marker = join(f.orch, 'sessions', 'w1.remote.json');
  const ownership = { host: 'box', stateDir: remoteState };
  writeFileSync(marker, JSON.stringify(ownership));
  writeFileSync(join(f.orch, 'board.json'), JSON.stringify({ writers: { w1: { runtime: 'claude', where: 'remote', worktree } } }));

  const calls = remoteCodexAppServer(f);

  const moved = f.run(['remote', 'session', 'fresh', 'w1', '--runtime', 'codex', '--prompt-file', f.prompt]);
  assert.equal(moved.status, 0, moved.stderr);
  assert.match(moved.stdout, /^w1 turn remote-codex-thread remote-turn$/m);
  assert.match(moved.stderr, /arg:writer\narg:w1\narg:--runtime\narg:codex/);
  const next = JSON.parse(readFileSync(remoteRecord, 'utf8'));
  assert.equal(next.threadId, 'remote-codex-thread');
  assert.equal(next.cwd, worktree);
  assert.equal(next.ticket, prior.ticket);
  assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), ownership);
  assert.equal(readFileSync(join(f.orch, 'sessions.txt'), 'utf8'), 'remote w1\n');
  assert.equal(existsSync(join(f.orch, 'sessions', 'w1.json')), false);
  const archiveDir = join(remoteState, 'archive');
  const [archived] = readdirSync(archiveDir).filter(entry => entry.endsWith('.json'));
  assert.deepEqual(JSON.parse(readFileSync(join(archiveDir, archived), 'utf8')), prior);
  assert.equal(readFileSync(join(archiveDir, archived.replace(/\.json$/, '.claude'), 'runner.log'), 'utf8'), 'fixture Claude evidence');
  assert.equal(existsSync(claudeDir), false);
  const requests = calls();
  assert.equal(requests.find(call => call.method === 'thread/start')?.params.cwd, worktree);
  assert.equal(requests.find(call => call.method === 'thread/name/set')?.params.name, 'w1 · ISS-1');
  assert.ok(requests.every(call => !JSON.stringify(call.params ?? {}).includes(prior.threadId)));
});

test('a remote Codex writer with a missing rollout can start fresh in its saved worktree', LONG, (t) => {
  const f = claudeFixture(t, '');
  const { worktree, recordPath, record } = linkedVibeWorktreeFixture(t);
  writeFileSync(recordPath, JSON.stringify(record));
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root));
  const remoteState = join(f.root, 'remote', 'sessions');
  const sessions = join(f.orch, 'sessions');
  const name = 'aster';
  const marker = join(sessions, name + '.remote.json');
  const pending = join(sessions, name + '.remote.pending.json');
  const remoteRecord = join(remoteState, name + '.json');
  const ownership = { host: 'box', stateDir: remoteState };
  const threadId = 'lost-aster-thread';
  const prior = { cwd: worktree, threadId, ticket: record.ticket, turns: [] };
  mkdirSync(remoteState, { recursive: true });
  mkdirSync(sessions, { recursive: true });
  writeFileSync(remoteRecord, JSON.stringify(prior));
  writeFileSync(marker, JSON.stringify(ownership));

  const errors = {
    'thread/resume': 'no rollout found for thread id ' + threadId,
    'thread/turns/list': 'thread not loaded: ' + threadId,
    'thread/archive': 'thread not loaded: ' + threadId,
  };
  remoteCodexAppServer(f, { replies: { 'thread/read': { thread: { id: threadId, status: { type: 'active' } } } }, errors });
  const run = (command) => f.run(['remote', 'session', command, name, '--prompt-file', f.prompt]);
  const turn = run('turn');
  assert.equal(turn.status, 2, turn.stderr);
  assert.match(turn.stderr, /no rollout found.*remote session fresh aster --runtime codex --prompt-file <brief>/);
  assert.equal(existsSync(pending), false);
  assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), ownership);
  assert.deepEqual(JSON.parse(readFileSync(remoteRecord, 'utf8')), prior);

  const unreadableActive = run('fresh');
  assert.notEqual(unreadableActive.status, 0);
  assert.deepEqual(JSON.parse(readFileSync(remoteRecord, 'utf8')), prior);

  const calls = remoteCodexAppServer(f, {
    replies: { 'thread/read': { thread: { id: threadId, status: { type: 'notLoaded' } } } }, errors,
  });
  const fresh = run('fresh');
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.match(fresh.stdout, /^aster turn remote-codex-thread remote-turn$/m);
  const next = JSON.parse(readFileSync(remoteRecord, 'utf8'));
  assert.equal(next.threadId, 'remote-codex-thread');
  assert.equal(next.cwd, worktree);
  assert.equal(next.ticket, prior.ticket);
  assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), ownership);
  assert.equal(existsSync(pending), false);
  assert.equal(calls().find(call => call.method === 'thread/start')?.params.cwd, worktree);
  const archiveDir = join(remoteState, 'archive');
  const [archived] = readdirSync(archiveDir);
  assert.deepEqual(JSON.parse(readFileSync(join(archiveDir, archived), 'utf8')), prior);
});

test('fresh switches an archived or idle Codex writer to Claude in place', LONG, async t => {
  const f = claudeFixture(t);
  const stateDir = join(f.orch, 'sessions');
  mkdirSync(stateDir);
  const prompt = f.brief('move.md', 'Continue the existing work.\n');
  const codex = { threadId: 'T1', cwd: f.worktree, turns: [] };
  const archivedCodex = { ...codex,
    ended: { reason: 'stopped', at: '2026-12-11T19:00:00Z' }, archivedAt: '2026-12-11T19:00:01Z' };
  writeFileSync(join(stateDir, 'archived.json'), JSON.stringify(archivedCodex));
  const moved = f.run(['local', 'session', 'fresh', 'archived', '--runtime', 'claude', '--prompt-file', prompt]);
  assert.equal(moved.status, 0, moved.stderr);
  await f.waitForCalls(1);
  const next = JSON.parse(readFileSync(join(stateDir, 'archived.json'), 'utf8'));
  assert.equal(next.runtime, 'claude');
  assert.equal(next.cwd, codex.cwd);
  assert.notEqual(next.threadId, codex.threadId);
  assert.deepEqual(JSON.parse(readFileSync(next.takeover.archived, 'utf8')), archivedCodex);
  writeFileSync(f.gate, '');
  await waitForExits(stateDir, 'archived', 1);

  const idlePath = join(stateDir, 'idle.json');
  writeFileSync(idlePath, JSON.stringify(codex));
  const fresh = parseClaudeCli(['fresh', stateDir, 'idle', '--prompt-file', prompt]);
  const deps = app => ({ connectCodex: () => ({ ...app, initialize() {}, close() {} }),
    start() {}, waitMs: 0, warn() {} });
  const busy = endClient('inProgress', { 'thread/archive': {} });
  await assert.rejects(runClaude(fresh, deps(busy)), /thread T1 has a running turn/);
  assert.deepEqual(JSON.parse(readFileSync(idlePath, 'utf8')), codex);
  assert.ok(!busy.calls.some(call => call.method === 'thread/archive'));
  const idle = endClient('completed', { 'thread/archive': {} });
  assert.match(await runClaude(fresh, deps(idle)), /^idle turn /);
  assert.deepEqual(idle.calls.find(call => call.method === 'thread/archive')?.params, { threadId: 'T1' });
  const idleNext = JSON.parse(readFileSync(idlePath, 'utf8'));
  assert.equal(idleNext.runtime, 'claude');
  assert.equal(idleNext.cwd, codex.cwd);
  assert.deepEqual(JSON.parse(readFileSync(idleNext.takeover.archived, 'utf8')), codex);
});

test('a failed Claude usage reading on the target machine warns and recommends a route, and the turn goes ahead', LONG, async (t) => {
  const f = claudeFixture(t);
  const now = Date.now();
  recordUsageReading(f.orch, { runtime: 'claude', machine: 'local', source: 'snapshot', status: 'readfail',
    readAt: new Date(now - 60_000).toISOString(), line: 'claude-usage local unreadable READFAIL' });
  recordUsageReading(f.orch, { runtime: 'claude', machine: 'remote', source: 'snapshot', status: 'ok',
    readAt: new Date(now - 30_000).toISOString(), line: 'claude-usage remote session=under80% week=under80%' });
  const ran = f.run(['local', 'session', 'turn', 'w2', '--runtime', 'claude', '--prompt-file', f.brief('w2.md', 'Invoke vibe first for ISS-2.\n'),
    '--cwd', f.worktree]);
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stderr, /^usage-route WARN claude local READFAIL,STALE read=\S+ source=snapshot last-good=none; the move goes ahead$/m);
  assert.match(ran.stderr, /^usage-route recommend claude on remote: claude-usage remote session=under80% week=under80% read=\S+ source=snapshot$/m);
  await f.waitForCalls(1);
});

test('Claude status guidance names commands that accept the advertised flags', async t => {
  const f = claudeFixture(t);
  const state = join(f.orch, 'sessions');
  const cli = args => spawnSync(process.execPath, [join(SCRIPTS, 'claude-session.mjs'), ...args], { encoding: 'utf8' });
  const shared = [state, 'w1'];
  const reload = cli(['reload', ...shared]);
  assert.match(reload.stderr, /end --runtime claude --reason stopped/);
  assert.match(reload.stderr, /fresh --runtime claude --prompt-file <file>/);
  mkdirSync(state);
  writeFileSync(join(state, 'w1.json'), JSON.stringify({ runtime: 'claude', cwd: f.worktree, threadId: 'claude-thread' }));
  const stopped = cli(['end', ...shared, '--reason', 'stopped']);
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.match(cli(['end', ...shared, '--reason', 'arbitrary']).stderr, /end needs --reason stopped\|merged/);
  const fresh = parseClaudeCli(['fresh', ...shared, '--prompt-file', f.prompt]);
  assert.match(await runClaude(fresh, { start() {}, waitMs: 0, warn() {} }), /^w1 turn /);

});

test('an authorized Claude interrupt stops the recorded child and runner and holds the queue', LONG, async t => {
  const f = claudeFixture(t);
  const stateDir = join(f.orch, 'sessions');
  const { worktree, recordPath, record } = linkedVibeWorktreeFixture(t);
  writeFileSync(recordPath, JSON.stringify(record));
  const started = f.run(['local', 'session', 'turn', 'w1', '--runtime', 'claude', '--prompt-file', f.prompt, '--cwd', worktree]);
  assert.equal(started.status, 0, started.stderr);
  await f.waitForCalls(1);
  const fresh = ['fresh', stateDir, 'w1', '--prompt-file', f.prompt];
  const interruptUsage = /session interrupt --runtime claude --incident <id> --reason <operator-authorized reason>/;
  await assert.rejects(runClaude(parseClaudeCli(fresh)), interruptUsage);
  const app = { request() { assert.fail('a busy Claude writer must not reach the Codex App Server'); } };
  await assert.rejects(runCodex(app, parseCodexCli(fresh)), interruptUsage);
  const stateFile = join(stateDir, 'w1.json');
  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  const child = JSON.parse(readFileSync(join(stateDir, 'w1.claude', 'active-child.json'), 'utf8'));
  const steered = f.run(['local', 'session', 'steer', 'w1', '--prompt-file', f.prompt]);
  assert.equal(steered.status, 0, steered.stderr);
  const options = parseClaudeCli(['interrupt', stateDir, 'w1', '--incident', 'incident-one', '--reason', 'Stop the fixture writer']);
  const result = await runClaude(options, { authorizeStop: async input => {
    assert.deepEqual(input, { program: f.orch, incident: 'incident-one', worker: 'w1', thread: state.threadId,
      turn: child.turnId, reason: 'Stop the fixture writer' });
  } });
  assert.match(result, /^w1 interrupted /);
  const stopped = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(stopped.ended.reason, 'stopped');
  assert.ok(stopped.interrupt.completedAt);
  assert.equal(f.claudeCalls().length, 1);
  assert.match(f.run(['local', 'session', 'last', 'w1']).stdout, /^w1 interrupted /m);
});

test('fleet stop-owned accepts the recorded Claude runner and child', LONG, async t => {
  const f = claudeFixture(t);
  const { worktree, recordPath, record } = linkedVibeWorktreeFixture(t);
  writeFileSync(recordPath, JSON.stringify(record));
  const started = f.run(['local', 'session', 'turn', 'w1', '--runtime', 'claude', '--prompt-file', f.prompt, '--cwd', worktree]);
  assert.equal(started.status, 0, started.stderr);
  await f.waitForCalls(1);
  const runnerFile = join(f.orch, 'sessions', 'w1.claude', 'run.lock', 'owner.json');
  const runner = JSON.parse(readFileSync(runnerFile, 'utf8')).pid;
  const child = f.claudeCalls()[0].pid;
  const owned = join(f.env.HOME, '.claude', 'vibe', 'owned-pids.json.d');
  const stillRunning = (pid) => {
    const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
    return state.status === 0 && /^(?!Z)\S/.test(state.stdout.trim());
  };
  try {
    // Stop the runner first so that a stopped child cannot make the runner exit normally.
    for (const pid of [runner, child]) {
      assert.ok(Number.isSafeInteger(pid) && pid > 1 && stillRunning(pid));
      const stopped = f.run(['local', 'stop-owned', String(pid)]);
      assert.equal(stopped.status, 0, stopped.stderr);
      const witness = JSON.parse(readFileSync(join(owned, String(pid)), 'utf8'));
      assert.equal(witness.cwd, f.orch);
      assert.ok(witness.started);
      await waitFor(() => !stillRunning(pid));
    }
  } finally {
    writeFileSync(f.gate, '');
    await waitFor(() => !stillRunning(child) && !stillRunning(runner));
  }
});

test('fleet stop-owned refuses a live PID missing from the ownership record', LONG, async t => {
  const f = claudeFixture(t);
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  const exited = once(child, 'exit');
  t.after(async () => { child.stdin.end(); await exited; });
  await once(child, 'spawn');
  assert.ok(Number.isSafeInteger(child.pid) && child.pid > 1 && child.kill(0));
  const refused = f.run(['local', 'stop-owned', String(child.pid)]);
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, new RegExp(`pid ${child.pid} is not recorded as this session's own`));
  assert.ok(child.kill(0), 'the live, unrecorded process was left alone');
});

test("Claude fleet dispatch gets real experiment counts and leaves incomplete searches advisory", LONG, async t => {
  const f = claudeFixture(t);
  writeFileSync(join(f.orch, "rulings.md"), "");
  writeFileSync(join(f.orch, "experiments.md"), "");
  const prompt = f.brief("experiment.md", "$vibe #1\nCompare samples.\nRulings and ledger searched: fabricated results\n");
  const turn = name => f.run(["local", "session", "turn", name, "--runtime", "claude", "--prompt-file", prompt,
    "--cwd", f.worktree, "--experiment", "retention"]);
  const valid = turn("complete");
  assert.equal(valid.status, 0, valid.stderr);
  await f.waitForCalls(1);
  assert.match(f.claudeCalls()[0].input, /rulings completed: 0 matches; ledger completed: 0 matches/);
  assert.doesNotMatch(f.claudeCalls()[0].input, /fabricated results/);
  rmSync(join(f.orch, "rulings.md"));
  const missing = turn("missing");
  assert.equal(missing.status, 0, missing.stderr);
  assert.match(missing.stderr, /could not read rulings\.md/);
  await f.waitForCalls(2);
  assert.match(f.claudeCalls()[1].input, /Experiment dispatch unavailable/);
  writeFileSync(f.gate, "");
  await Promise.all(["complete", "missing"].map(name => waitForExits(join(f.orch, "sessions"), name, 1)));
});
