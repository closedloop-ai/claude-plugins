import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixture, HAS_MAC_BASH32, loadEvidence, lostRaceMkdirPath, pinMacBash, PLUGIN_ROOT, remoteConfig, remotePluginLookup, startFleet, successfulRemoteWriter, TIMEOUT, waitFor, writeLoopbackSsh, writeRemoteCodexStub } from './fleet-test-support.mjs';
import { readAssembled } from '../../vibe/scripts/skill-split.mjs';
import { bindProvider, makeHome, PROVIDER_BINDING } from '../../vibe/scripts/test-fixtures.mjs';
import { OWN_PLUGIN } from "../../vibe/scripts/plugin-cli.mjs";
import { importSpecifiers } from "../../handoff/scripts/source-imports.mjs";
import { both, fakeCli, mainFiles, marketplace, run as runVersion, sandbox, SCRIPT as VERSION_SCRIPT } from "../../vibe/scripts/plugin-version-test-support.mjs";
import { slotPayloadCommand } from '../../../lib/vibe/scripts/slot-payload-argv.mjs';

const SCRIPTS = fileURLToPath(new URL('.', import.meta.url));
const FLEET = join(SCRIPTS, 'fleet.sh');
const ADMISSION = join(SCRIPTS, 'fleet-admission.sh');
const LOAD_CHECK = join(SCRIPTS, 'load-check.sh');
const REMOTE_TRANSITION_WAIT_ATTEMPTS = 600;
const VIBE_CORE_LOAD = /\b(?:vibeCore|runVibeCoreMain)\("([^"]+)"\)/g;
function shippedRoot(f) {
  return realpathSync(join(f.root, 'remote', 'sessions', '.fleet-orchestrator.current'));
}
/** Exercise the shipped remote launcher while keeping App Server calls inside a nonexistent test socket. */
function realRemoteSession(f) {
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root, 'CODEX_EFFORT=high\n'));
  writeFileSync(join(f.root, 'bin', 'node'), `#!/usr/bin/env bash\n${remotePluginLookup}case "$1" in *ship-plugins.mjs|*work-dir.mjs|*rulings-check.mjs|*skill-freshness.mjs|*owned-state.mjs|*fleet-remote-evidence.mjs|*/vibe/scripts/provider.mjs|*codex-session.mjs) exec ${JSON.stringify(process.execPath)} "$@";; esac\nprintf "arg:%s\\n" "$@"\n`);
  chmodSync(join(f.root, 'bin', 'node'), 0o755);
  writeFileSync(join(f.root, 'bin', 'codex'), `#!${process.execPath}\nif (process.argv.slice(2).join(' ') === 'app-server daemon start') console.log(JSON.stringify({ socketPath: ${JSON.stringify(join(f.root, 'missing.sock'))} }));\nelse console.log(JSON.stringify({ installed: [{ name: ${JSON.stringify(OWN_PLUGIN)}, installed: true, enabled: true, source: { path: ${JSON.stringify(PLUGIN_ROOT)} } }] }));\n`);
  chmodSync(join(f.root, 'bin', 'codex'), 0o755);
  const worktree = join(f.root, 'pre-made-worktree');
  const created = spawnSync('git', ['init', '-q', '-b', 'vibe/example', worktree], { encoding: 'utf8' });
  assert.equal(created.status, 0, created.stderr);
  return worktree;
}

function remotePlugin(root, version, withGate) {
  mkdirSync(join(root, '.codex-plugin'), { recursive: true });
  mkdirSync(join(root, 'skills', 'vibe'), { recursive: true });
  mkdirSync(join(root, 'skills', 'fleet-orchestrator'), { recursive: true });
  mkdirSync(join(root, 'skills', 'handoff', 'scripts'), { recursive: true });
  writeFileSync(join(root, '.codex-plugin', 'plugin.json'), JSON.stringify({ name: 'vibe', version }));
  writeFileSync(join(root, 'skills', 'vibe', 'SKILL.md'), '# vibe\n');
  writeFileSync(join(root, 'skills', 'fleet-orchestrator', 'SKILL.md'), '# fleet\n');
  if (withGate) writeFileSync(join(root, 'skills', 'handoff', 'scripts', 'handoff-gate.mjs'), 'export {};\n');
}

test('remote review runs the target host installation and refuses a stale root before launch', TIMEOUT, (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root));
  const installed = join(f.root, 'remote enabled plugin');
  const stale = join(f.root, 'old cache');
  const script = join(installed, 'skills/vibe/scripts/dist/codex-reviewer.mjs');
  mkdirSync(dirname(script), { recursive: true });
  mkdirSync(stale);
  writeFileSync(script, '// Fixture launcher: the loopback SSH node shim records its arguments.');
  const env = { FAKE_REMOTE_PLUGIN_ROOT: installed };
  const args = ['run', '--orch-dir', '/target program', '--worktree', "/target's worktree", '--brief', '/target brief'];
  const ran = f.run(['remote', 'review', ...args], env);
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(f.argv(ran), [script, ...args]);
  const refused = f.run(['remote', 'review', '--plugin-root', stale, ...args], env);
  assert.equal(refused.status, 78, refused.stderr);
  assert.match(refused.stderr, /differs from the verified installed root/);
  assert.deepEqual(f.argv(refused), []);
});

test('a single machine needs no config: local sessions use <orchDir>/sessions', TIMEOUT, () => {
  const f = fixture();
  const result = f.run(['local', 'session', 'last', 'w1']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.argv(result), [join(SCRIPTS, 'codex-session.mjs'), 'last', join(f.orch, 'sessions'), 'w1']);
  assert.ok(existsSync(join(f.orch, 'sessions')));
});

test('session last routes a disjoint helper through its recorded turn', TIMEOUT, t => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const directory = join(f.orch, 'disjoint-helpers', 'proof');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'turn.json'), '{"threadId":"thread","turnId":"turn"}');
  const result = f.run(['local', 'session', 'last', 'proof']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.argv(result), [join(SCRIPTS, 'codex-disjoint-helper.mjs'), f.orch, 'last', 'proof']);

  const sessions = join(f.orch, 'sessions');
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, 'proof.json'), '{}');
  const writer = f.run(['local', 'session', 'last', 'proof']);
  assert.equal(writer.status, 0, writer.stderr);
  assert.deepEqual(f.argv(writer), [join(SCRIPTS, 'codex-session.mjs'), 'last', sessions, 'proof']);
});

test('fresh and turn carry only the owning program and configured host into the writer launcher', TIMEOUT, (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const program = join(f.root, 'programs', 'example');
  const state = join(program, 'sessions');
  mkdirSync(state, { recursive: true });
  writeFileSync(join(program, 'config.env'), 'REMOTE_HOST=fixture-user@fixture-box\n');
  writeFileSync(join(program, 'rulings.md'), '# Rulings\n');
  writeFileSync(join(program, 'plugin-version.json'), readFileSync(join(f.orch, 'plugin-version.json')));
  writeFileSync(join(state, 'w1.json'), JSON.stringify({ threadId: 'test', cwd: '/wt', ticket: 'ISS-1', loadedSkill: loadEvidence('test') }));
  const call = (command, args = []) => spawnSync('bash', [FLEET, program, 'local', 'session', command, 'w1', '--prompt-file', f.prompt, ...args], {
    encoding: 'utf8', env: { ...process.env, ...f.bound, CLAUDE_CODE_SESSION_ID: '', CODEX_THREAD_ID: '' },
  });
  for (const command of ['turn', 'fresh']) {
    const result = call(command);
    assert.equal(result.status, 0, result.stderr);
    const argv = f.argv(result);
    const context = argv.indexOf('--fleet-context');
    assert.notEqual(context, -1);
    assert.deepEqual(JSON.parse(argv[context + 1]), { program: 'example', remoteHost: 'fixture-box' });
  }
  const spoof = call('turn', ['--fleet-context={"program":"other","remoteHost":"other-box"}']);
  assert.equal(spoof.status, 2);
  assert.match(spoof.stderr, /comes from this program's configuration/);
});

/** Run the real parser at the session process boundary without starting a writer. */
function sessionParserFixture(t) {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const program = join(f.orch, 'programs', 'example');
  const localState = join(program, 'sessions');
  const remoteState = join(f.root, 'remote', 'sessions');
  for (const dir of [localState, remoteState]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'w1.json'), JSON.stringify({ threadId: 'w1', cwd: '/wt', loadedSkill: loadEvidence('w1') }));
  }
  writeFileSync(join(localState, 'w1.remote.json'), JSON.stringify({ host: 'box', stateDir: remoteState }));
  writeFileSync(join(f.orch, 'current'), 'example\n');
  writeFileSync(join(program, 'config.env'), remoteConfig(f.root,
    'CODEX_MODEL=fixture-lead\nCODEX_EFFORT=high\nCODEX_WORKER_MODEL=fixture-code\nCODEX_EXPLORER_MODEL=fixture-explorer\n'));
  writeFileSync(join(program, 'rulings.md'), '# Rulings\n');
  writeFileSync(join(program, 'plugin-version.json'), readFileSync(join(f.orch, 'plugin-version.json')));
  const probe = join(f.root, 'parse-session.mjs');
  writeFileSync(probe, `
    import { pathToFileURL } from 'node:url';
    const [script, ...args] = process.argv.slice(2);
    const { parseCli } = await import(pathToFileURL(script));
    console.log('session-parsed:', JSON.stringify(parseCli(args)));
  `);
  const node = join(f.root, 'bin', 'node');
  writeFileSync(node, readFileSync(node, 'utf8').replace('case "$1" in ',
    `case "$1" in *codex-session.mjs) exec ${JSON.stringify(process.execPath)} ${JSON.stringify(probe)} "$@";; `));
  return {
    prompt: f.prompt,
    parse(where, command, ...args) {
      const result = f.run([where, 'session', command, 'w1', ...args]);
      assert.equal(result.status, 0, `${where} session ${command}: ${result.stderr}`);
      const receipt = result.stdout.match(/^session-parsed: (.+)$/m);
      assert.ok(receipt, `${where} session ${command} reached the parser`);
      const parsed = JSON.parse(receipt[1]);
      assert.equal(parsed.command, command);
      assert.equal(parsed.stateDir, where === 'local' ? localState : remoteState);
      return parsed;
    },
  };
}

for (const where of ['local', 'remote']) {
  test(`fleet ${where} sends steer, turn and fresh with program context through the session parser`, TIMEOUT, t => {
    const { parse, prompt } = sessionParserFixture(t);
    for (const command of ['steer', 'turn', 'fresh']) {
      const { fleetContext, promptFile } = parse(where, command, '--prompt-file', prompt);
      assert.ok(promptFile.endsWith('/w1-01-start.md'));
      assert.deepEqual(fleetContext, {
        program: 'example', remoteHost: 'box', codeModel: 'fixture-code', explorerModel: 'fixture-explorer',
      });
    }
  });

  test(`fleet ${where} session options are accepted by the session parser`, TIMEOUT, t => {
    const { parse, prompt } = sessionParserFixture(t);
    for (const command of ['turn', 'steer', 'fresh']) {
      parse(where, command, '--prompt-file', prompt, '--experiment', 'retention');
    }
    parse(where, 'reload', '--retry');
    parse(where, 'last');
    parse(where, 'end', '--reason', 'stopped');
    parse(where, 'interrupt', '--incident', 'fixture-incident', '--reason', 'fixture');
  });
}

test('local turn, steer and reload send the target Codex installed root to skill-freshness and the session', TIMEOUT, () => {
  const f = fixture();
  const installed = join(f.root, 'installed');
  mkdirSync(join(installed, '.codex-plugin'), { recursive: true });
  mkdirSync(join(installed, 'skills', 'fleet-orchestrator'), { recursive: true });
  writeFileSync(join(installed, '.codex-plugin', 'plugin.json'), readFileSync(join(PLUGIN_ROOT, '.codex-plugin', 'plugin.json')));
  writeFileSync(join(installed, 'skills', 'fleet-orchestrator', 'SKILL.md'), readFileSync(join(PLUGIN_ROOT, 'skills', 'fleet-orchestrator', 'SKILL.md')));
  writeFileSync(join(f.orch, 'plugin-version.json'), JSON.stringify({ status: 'current', runtime: 'codex', checkedAt: 'now', loadedSkill: loadEvidence('test', 'codex', installed), harnesses: [] }));
  const env = { FAKE_REMOTE_PLUGIN_ROOT: installed };
  for (const command of ['turn', 'steer', 'reload']) {
    if (command !== 'turn') writeFileSync(join(f.orch, 'sessions', 'w1.json'), JSON.stringify({ threadId: 'T1', cwd: '/wt', ticket: 'ISS-1', loadedSkill: loadEvidence('T1', 'codex', installed), turns: [] }));
    const result = f.run(['local', 'session', command, 'w1', '--prompt-file', f.prompt], env);
    assert.equal(result.status, 0, `${command}: ${result.stderr}`);
    assert.deepEqual(f.argv(result).slice(1), [command, join(f.orch, 'sessions'), 'w1', '--prompt-file', f.prompt, '--plugin-root', installed]);
  }
  const unresolved = f.run(['local', 'session', 'reload', 'w1', '--prompt-file', f.prompt], { FAKE_REMOTE_PLUGIN_ROOT: join(f.root, 'missing') });
  assert.equal(unresolved.status, 2);
  assert.match(unresolved.stderr, /cannot verify the active Codex plugin\. Stop any owned retry with fleet\.sh <program> local stop-owned <recorded-pid>\. Update or enable the target Codex installation, then run fleet\.sh <program> local session reload <name>\. If reload cannot complete, use session fresh with a resume brief\./,
    "a version mismatch names the version-independent stop, migration, reload and same-writer relaunch");
  assert.deepEqual(f.argv(unresolved), []);
});

test('fleet session turn records missing overlap evidence and dispatches the new writer', TIMEOUT, (t) => {
  const f = fixture('CODEX_MODEL=m\nCODEX_EFFORT=high\n');
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const shim = join(f.root, 'bin', 'node');
  const text = readFileSync(shim, 'utf8');
  writeFileSync(shim, text.replace('case "$1" in ', 'case "$1" in *board.mjs) exec ' + JSON.stringify(process.execPath) + ' "$@";; '));
  const program = join(f.orch, 'programs', 'example');
  mkdirSync(program, { recursive: true });
  writeFileSync(join(f.orch, 'current'), 'example\n');
  writeFileSync(join(program, 'plugin-version.json'), readFileSync(join(f.orch, 'plugin-version.json')));
  const board = join(program, 'board.json');
  writeFileSync(board, JSON.stringify({ writers: { prior: { tickets: ['ISS-2'], repo: 'example/repo', pr: '7' } } }));
  const result = f.run(['local', 'session', 'turn', 'w1', '--ticket', 'ISS-1', '--prompt-file', f.prompt, '--cwd', '/wt']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /^Warning \[ASSIGNMENT_OVERLAP_UNVERIFIED\]: check overlap of ISS-1 and ISS-2/m);
  assert.match(result.stderr, /^VIBE_POLICY_ADVISORY \{.*"code":"ASSIGNMENT_OVERLAP_UNVERIFIED".*"recorded":true/m);
  assert.deepEqual(JSON.parse(readFileSync(board, 'utf8')).writers.w1.tickets, ['ISS-1']);
  assert.match(readFileSync(join(program, 'vibe-policy-advisories.jsonl'), 'utf8'), /check overlap of ISS-1 and ISS-2/);
  assert.equal(f.argv(result)[1], 'turn');

  const duplicate = f.run(['local', 'session', 'turn', 'w2', '--ticket', 'ISS-1', '--prompt-file', f.prompt, '--cwd', '/wt']);
  assert.equal(duplicate.status, 2, duplicate.stderr);
  assert.match(duplicate.stderr, /ISS-1 already belongs to writer w1/);
  assert.deepEqual(f.argv(duplicate), []);
});

test('a follow-up reaches the session before the priority note, even if the board rejects it', TIMEOUT, t => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const shim = join(f.root, 'bin', 'node');
  const text = readFileSync(shim, 'utf8');
  const order = join(f.root, 'launch-order');
  const orderFile = JSON.stringify(order);
  writeFileSync(shim, text.replace('case "$1" in ', 'case "$1" in ' +
    `*board.mjs) echo "board:$3" >> ${orderFile}; exit 2;; ` +
    `*codex-session.mjs) if [ "$2" = turn ]; then echo turn >> ${orderFile}; fi;; `));
  mkdirSync(join(f.orch, 'sessions'), { recursive: true });
  writeFileSync(join(f.orch, 'sessions', 'w1.json'), '{"threadId":"fixture","cwd":"/wt"}');
  writeFileSync(join(f.orch, 'board.json'), '{"priority":{"order":["first"]}}');
  const run = f.run(['local', 'session', 'turn', 'w1', '--prompt-file', f.prompt]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(f.argv(run)[1], 'turn');
  assert.equal(readFileSync(order, 'utf8'), 'turn\nboard:priority-note\n');
  assert.match(run.stderr, /WARN could not check follow-up priority/);
});

test('turn takes model and effort from config unless given; other commands get neither', TIMEOUT, () => {
  const f = fixture();
  writeFileSync(join(f.orch, 'config.env'), `LOCAL_STATE_DIR=${f.root}/state\nCODEX_MODEL=main-model\nCODEX_EFFORT=high\n`);
  const turn = f.argv(f.run(['local', 'session', 'turn', 'w1', '--prompt-file', f.prompt, '--cwd', '/wt']));
  assert.deepEqual(turn.slice(1), ['turn', join(f.root, 'state'), 'w1', '--prompt-file', f.prompt, '--cwd', '/wt', '--model', 'main-model', '--effort', 'high', '--plugin-root', PLUGIN_ROOT]);
  const explicit = f.argv(f.run(['local', 'session', 'turn', 'w1', '--prompt-file', f.prompt, '--effort=medium', '--model', 'other']));
  assert.deepEqual(explicit.slice(4), ['--prompt-file', f.prompt, '--effort=medium', '--model', 'other', '--plugin-root', PLUGIN_ROOT]);
  mkdirSync(join(f.root, 'state'), { recursive: true });
  writeFileSync(join(f.root, 'state', 'w1.json'), JSON.stringify({ threadId: 'test', cwd: '/wt', loadedSkill: loadEvidence('test') }));
  const steer = f.argv(f.run(['local', 'session', 'steer', 'w1', '--prompt-file', f.prompt]));
  assert.deepEqual(steer.slice(4), ['--prompt-file', f.prompt, '--plugin-root', PLUGIN_ROOT]);
});

test("a writer's first turn lists it once in the watcher's sessions.txt, after the lines already there", TIMEOUT, () => {
  const f = fixture();
  const sessions = join(f.orch, 'sessions.txt');
  writeFileSync(sessions, 'remote w1\nlocal w0 T0');
  const first = f.run(['local', 'session', 'turn', 'w1', '--prompt-file', f.prompt, '--cwd', '/wt']);
  assert.equal(f.argv(first)[1], 'turn', first.stderr);
  assert.equal(readFileSync(sessions, 'utf8'), 'remote w1\nlocal w0 T0\nlocal w1\n');
  writeFileSync(join(f.orch, 'sessions', 'w1.json'), JSON.stringify({ threadId: 'T1', cwd: '/wt', loadedSkill: loadEvidence('T1'), turns: [] }));
  for (const command of ['turn', 'fresh']) assert.equal(f.argv(f.run(['local', 'session', command, 'w1', '--prompt-file', f.prompt]))[1], command);
  assert.equal(readFileSync(sessions, 'utf8'), 'remote w1\nlocal w0 T0\nlocal w1\n', 'a later turn or fresh adds no second line');
  rmSync(sessions);
  assert.equal(f.argv(f.run(['local', 'session', 'fresh', 'w1', '--prompt-file', f.prompt]))[1], 'fresh');
  assert.equal(readFileSync(sessions, 'utf8'), 'local w1\n', 'a fresh of a writer missing from the list adds it');
});

test('a local turn its session script refuses lists no writer for the watcher', TIMEOUT, () => {
  const f = fixture();
  const fake = join(f.root, 'bin', 'node');
  writeFileSync(fake, readFileSync(fake, 'utf8').replace('#!/usr/bin/env bash\n',
    '#!/usr/bin/env bash\n[[ "$1" == *codex-session.mjs && "$2" == turn ]] && { echo "codex-session: a new session needs --cwd" >&2; exit 2; }\n'));
  const refused = f.run(['local', 'session', 'turn', 'w1', '--prompt-file', f.prompt, '--cwd', '/wt']);
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /codex-session: a new session needs --cwd/);
  assert.equal(existsSync(join(f.orch, 'sessions.txt')), false, 'a refused start lists nothing');
});

test('prompt preflight delegates stale turns to checked idle migration, admits ordinary and reload steers and warns on deleted scripts', TIMEOUT, () => {
  const f = fixture('CODEX_MODEL=m\nCODEX_EFFORT=high\n');
  mkdirSync(join(f.orch, 'sessions'), { recursive: true });
  writeFileSync(join(f.orch, 'sessions', 'w1.json'), JSON.stringify({ threadId: 'same-chat', cwd: '/wt', loadedSkill: { ...loadEvidence('same-chat'), version: '1.0.85' } }));
  let result = f.run(['local', 'session', 'steer', 'w1', '--prompt-file', f.prompt]);
  assert.equal(result.status, 0, result.stderr);
  writeFileSync(f.prompt, 'VIBE_SKILL_RELOAD v1');
  result = f.run(['local', 'session', 'steer', 'w1', '--prompt-file', f.prompt]);
  assert.equal(result.status, 0, result.stderr);
  writeFileSync(f.prompt, '$vibe ISS-1\n');
  result = f.run(['local', 'session', 'turn', 'w1', '--prompt-file', f.prompt, '--cwd', '/wt']);
  assert.equal(result.status, 0, result.stderr); // Idle migration replaces blanket stale-turn refusal.
  assert.ok(f.argv(result).includes('--plugin-root'));
  result = f.run(['local', 'session', 'turn', 'w1', '--prompt-file', f.prompt, '--plugin-root', '/old/release']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /bound to the target host installation/);
  writeFileSync(join(f.orch, 'sessions', 'w1.json'), JSON.stringify({ threadId: 'reloaded', cwd: '/wt', loadedSkill: loadEvidence('reloaded') }));
  writeFileSync(f.prompt, '$vibe ISS-1\nRun handoff/scripts/qa-merge-order.mjs.\n');
  result = f.run(['local', 'session', 'turn', 'w1', '--prompt-file', f.prompt, '--cwd', '/wt']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /Warning \[SKILL_FRESHNESS\]: \S*qa-merge-order\.mjs: plugin script does not exist/);
  writeFileSync(f.prompt, '$vibe ISS-1\nRun handoff/scripts/handoff-gate.mjs.\n');
  result = f.run(['local', 'session', 'turn', 'w1', '--prompt-file', f.prompt, '--cwd', '/wt']);
  assert.equal(result.status, 0, result.stderr);
});

test('a remote turn refreshes the four program documents before starting the writer', TIMEOUT, (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const worktree = successfulRemoteWriter(f);
  const remoteHome = join(f.root, 'remote');
  const remote = join(remoteHome, 'programs', 'example');
  const program = join(f.orch, 'programs', 'example');
  mkdirSync(remote, { recursive: true });
  mkdirSync(program, { recursive: true });
  writeFileSync(join(f.orch, 'current'), 'example\n');
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root, `REMOTE_FLEET_HOME=${remoteHome}\n`));
  writeFileSync(join(program, 'plugin-version.json'), readFileSync(join(f.orch, 'plugin-version.json')));
  const files = {
    'rulings.md': [program, '# Rulings\n- Current ruling\n'],
    'standing-rulings.md': [f.orch, '# Standing rulings\n- Current standing rule\n'],
    'lessons.md': [f.orch, '# Lessons\n- Current lesson\n'],
    'experiments.md': [program, '# Experiments\n- Current experiment\n'],
  };
  for (const [name, [dir, content]] of Object.entries(files)) writeFileSync(join(dir, name), content);
  writeFileSync(join(remote, 'rulings.md'), '# Rulings\n');
  const launcher = join(f.root, 'bin', 'node');
  writeFileSync(launcher, readFileSync(launcher, 'utf8').replace('*codex-session.mjs) mkdir',
    `*codex-session.mjs) cmp ${JSON.stringify(join(program, 'rulings.md'))} "\${3%/sessions}/rulings.md" || exit 91; mkdir`));
  const result = f.run(['remote', 'session', 'turn', 'writer', '--prompt-file', f.prompt, '--cwd', worktree]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  for (const [name, [, content]] of Object.entries(files)) {
    assert.equal(readFileSync(join(remote, name), 'utf8'), content, name);
  }
  assert.equal(readFileSync(join(remoteHome, 'standing-rulings.md'), 'utf8'), files['standing-rulings.md'][1]);
  assert.equal(readFileSync(join(remoteHome, 'lessons.md'), 'utf8'), files['lessons.md'][1]);
});

test('a remote-only ruling comes back to the primary before a remote turn', TIMEOUT, (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const worktree = successfulRemoteWriter(f);
  const remote = join(f.root, 'remote');
  mkdirSync(remote);
  const primaryFile = join(f.orch, 'rulings.md');
  const remoteFile = join(remote, 'rulings.md');
  writeFileSync(primaryFile, '# Rulings\n- Primary addition\n');
  writeFileSync(remoteFile, '# Rulings\n- Remote addition\n');
  const result = f.run(['remote', 'session', 'turn', 'writer', '--prompt-file', f.prompt, '--cwd', worktree]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(readFileSync(primaryFile, 'utf8'), '# Rulings\n- Primary addition\n- Remote addition\n');
  assert.equal(readFileSync(remoteFile, 'utf8'), readFileSync(primaryFile, 'utf8'));
});

test('steer and fresh merge independent additions and refuse conflicting edits before launch', TIMEOUT, (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const worktree = successfulRemoteWriter(f);
  const remote = join(f.root, 'remote');
  const primaryFile = join(f.orch, 'rulings.md');
  const remoteFile = join(remote, 'rulings.md');
  const original = '# Rulings\n- Shared edit target\n';
  writeFileSync(primaryFile, original);
  const first = f.run(['remote', 'session', 'turn', 'writer', '--prompt-file', f.prompt, '--cwd', worktree]);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  writeFileSync(primaryFile, original + '- Primary addition\n');
  writeFileSync(remoteFile, original + '- Remote addition\n');
  const steer = f.run(['remote', 'session', 'steer', 'writer', '--prompt-file', f.prompt]);
  assert.equal(steer.status, 0, steer.stdout + steer.stderr);
  const shared = original + '- Primary addition\n- Remote addition\n';
  assert.equal(readFileSync(primaryFile, 'utf8'), shared);
  assert.equal(readFileSync(remoteFile, 'utf8'), shared);
  writeFileSync(primaryFile, shared.replace('Shared edit target', 'Primary replacement'));
  writeFileSync(remoteFile, shared.replace('Shared edit target', 'Remote replacement'));
  const fresh = f.run(['remote', 'session', 'fresh', 'writer', '--prompt-file', f.prompt, '--cwd', worktree]);
  assert.equal(fresh.status, 77);
  assert.match(fresh.stderr, /rulings\.md: conflicting edits to the same line/);
  assert.deepEqual(f.argv(fresh), []);
  assert.match(readFileSync(primaryFile, 'utf8'), /Primary replacement/);
  assert.match(readFileSync(remoteFile, 'utf8'), /Remote replacement/);

  writeFileSync(remoteFile, readFileSync(primaryFile, 'utf8') + '- After reconciliation\n');
  const resolved = f.run(['remote', 'session', 'fresh', 'writer', '--prompt-file', f.prompt, '--cwd', worktree]);
  assert.equal(resolved.status, 0, resolved.stdout + resolved.stderr);
  assert.match(readFileSync(primaryFile, 'utf8'), /After reconciliation/);
  assert.equal(readFileSync(remoteFile, 'utf8'), readFileSync(primaryFile, 'utf8'));
});

test('an active remote writer can receive an ordinary steer with older skill evidence', TIMEOUT, (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root));
  const remoteState = join(f.root, 'remote', 'sessions');
  mkdirSync(remoteState, { recursive: true });
  writeFileSync(join(remoteState, 'w1.json'), JSON.stringify({
    threadId: 'remote-writer', cwd: '/wt', loadedSkill: { ...loadEvidence('remote-writer'), version: '1.0.85' },
  }));
  const result = f.run(['remote', 'session', 'steer', 'w1', '--prompt-file', f.prompt]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(f.argv(result).includes('steer'));
});

test('remote session steer and reload use an already-running writer on an older target release', TIMEOUT, (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root));
  const remoteRoot = join(f.root, 'remote-vibe');
  remotePlugin(remoteRoot, '1.0.85', true);
  const remoteState = join(f.root, 'remote', 'sessions');
  mkdirSync(remoteState, { recursive: true });
  writeFileSync(join(remoteState, 'w1.json'), JSON.stringify({ threadId: 'remote-writer', cwd: '/wt',
    loadedSkill: { ...loadEvidence('remote-writer'), version: '1.0.84' } }));
  writeFileSync(f.prompt, 'Please stop after the current check.\n');
  const env = { FAKE_REMOTE_PLUGIN_ROOT: remoteRoot };
  for (const [command, extra] of [['steer', ['--prompt-file', f.prompt]], ['reload', []]]) {
    const result = f.run(['remote', 'session', command, 'w1', ...extra], env);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(f.argv(result).slice(1, 4), [command, remoteState, 'w1']);
    assert.deepEqual(f.argv(result).slice(-2), ['--plugin-root', remoteRoot]);
  }
});

test('a remote session ships the scripts and prompt file and runs in the remote state dir', TIMEOUT, () => {
  const f = fixture();
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root, 'CODEX_EFFORT=high\n'));
  const result = f.run(['remote', 'session', 'turn', 'w1', '--prompt-file', f.prompt, '--cwd', '/remote wt']);
  assert.equal(result.status, 0, result.stderr);
  const shipped = shippedRoot(f);
  const allArgv = f.argv(result);
  const launchCheck = allArgv.indexOf(join(shipped, 'plugins/vibe/skills/fleet-orchestrator/scripts/launch-check.mjs'));
  assert.deepEqual(allArgv.slice(launchCheck + 1), ['codex', join(f.root, 'remote', 'sessions'), 'w1'], 'the new writer then gets its launch check');
  const remoteArgv = allArgv.slice(0, launchCheck);
  assert.deepEqual(remoteArgv.slice(0, -2), [
    join(shipped, 'plugins/vibe/skills/fleet-orchestrator/scripts/codex-session.mjs'), 'turn', join(f.root, 'remote', 'sessions'), 'w1',
    '--prompt-file', join(shipped, 'w1-01-start.md'), '--cwd', '/remote wt', '--effort', 'high',
      '--plugin-root', PLUGIN_ROOT, '--lead-provider', '{"state":"none"}',
  ]);
  assert.equal(remoteArgv.at(-2), '--fleet-claim');
  assert.match(remoteArgv.at(-1), /\/w1\.preflight\.[^/]+\.json$/);
  for (const file of ['codex-fleet-monitor/scripts/liveness.mjs', 'fleet-orchestrator/scripts/codex-session.mjs', 'fleet-orchestrator/scripts/slot-lock.sh', 'fleet-orchestrator/scripts/load-check.sh', 'fleet-orchestrator/scripts/request-visual.mjs', 'fleet-orchestrator/scripts/fleet-admission.sh', 'fleet-orchestrator/scripts/fleet-atomic-install.sh']) {
    assert.ok(existsSync(join(shipped, "plugins", "vibe", "skills", file)), file);
  }
  assert.equal(readFileSync(join(shipped, 'w1-01-start.md'), 'utf8'), '$vibe ISS-1\n');
  assert.match(readFileSync(join(f.root, 'ssh-args'), 'utf8'), /^-o\nConnectTimeout=10\n-o\nServerAliveInterval=15\nbox\n/);
  assert.deepEqual(JSON.parse(readFileSync(join(f.orch, 'sessions', 'w1.remote.json'), 'utf8')),
    { host: 'box', stateDir: join(f.root, 'remote', 'sessions') });
  // A scratch lease is renewed in the ledger of the machine that runs the stack.
  const renewal = f.run(['remote', 'scratch-renew', 'lane-db', 'fixture-token', '7200']);
  assert.equal(renewal.status, 0, renewal.stderr);
  const renewArgv = f.argv(renewal);
  assert.ok(renewArgv[0].endsWith('/helpers.mjs'), renewArgv[0]);
  assert.deepEqual(renewArgv.slice(renewArgv.indexOf('scratch-renew')),
    ['scratch-renew', 'lane-db', '--owner-token', 'fixture-token', '--ttl-seconds', '7200']);
});

test("a remote new writer is launched with this lead's binding, since the remote host has no chat of the lead's", TIMEOUT, (t) => {
  const f = fixture();
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root, 'CODEX_EFFORT=high\n'));
  const lead = makeHome('fleet-lead-chat-');
  t.after(lead.cleanup);
  const result = f.run(['remote', 'session', 'turn', 'w1', '--prompt-file', f.prompt, '--cwd', '/remote wt'], { HOME: lead.home, ...bindProvider(lead.home) });
  assert.equal(result.status, 0, result.stderr);
  const argv = f.argv(result);
  const passed = JSON.parse(argv[argv.indexOf('--lead-provider') + 1]);
  assert.deepEqual([passed.state, passed.name], ['bound', PROVIDER_BINDING.name]);
});

test('a remote new writer refuses an existing worktree without a Vibe record on the target host', TIMEOUT, () => {
  const f = fixture();
  const worktree = realRemoteSession(f);
  const result = f.run(['remote', 'session', 'turn', 'writer', '--prompt-file', f.prompt, '--cwd', worktree,
    '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high']);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /existing --cwd .* needs an owned Vibe-created session: no vibe session record.*first \$vibe turn must create it before any resume/);
  assert.match(result.stderr, /pr-takeover.*--adopt-branch.*new --recover/);
  assert.equal(existsSync(join(f.root, 'remote', 'sessions', 'writer.json')), false);
  assert.equal(existsSync(join(f.orch, 'sessions', 'writer.remote.json')), false);
  assert.equal(existsSync(join(f.orch, 'sessions', 'writer.remote.pending.json')), false);
  const rejected = readdirSync(join(f.root, 'remote', 'sessions')).filter((name) => name === 'writer.preflight-rejected.json');
  assert.equal(rejected.length, 1, 'the refusal has a durable pre-start receipt');
  const receipt = JSON.parse(readFileSync(join(f.root, 'remote', 'sessions', rejected[0]), 'utf8'));
  assert.equal(receipt.stage, 'preflight-rejected');
  assert.match(receipt.attempt, /^\d+-\d+-\d+$/);
});

test('a refused remote new writer preserves an existing local remote marker byte for byte', TIMEOUT, () => {
  const f = fixture();
  const worktree = realRemoteSession(f);
  const marker = join(f.orch, 'sessions', 'writer.remote.json');
  mkdirSync(dirname(marker), { recursive: true });
  const previous = `{"host":"box", "stateDir":${JSON.stringify(join(f.root, 'remote', 'sessions'))}}\n`;
  writeFileSync(marker, previous);
  const result = f.run(['remote', 'session', 'turn', 'writer', '--prompt-file', f.prompt, '--cwd', worktree,
    '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high']);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /existing --cwd .* needs an owned Vibe-created session: no vibe session record.*first \$vibe turn must create it before any resume/);
  assert.equal(readFileSync(marker, 'utf8'), previous);
  assert.equal(existsSync(join(f.orch, 'sessions', 'writer.remote.pending.json')), false);
});

test('current pre-start refusal wins over an unrelated saved remote state', TIMEOUT, () => {
  const f = fixture();
  const worktree = realRemoteSession(f);
  const marker = join(f.orch, 'sessions', 'writer.remote.json');
  mkdirSync(dirname(marker), { recursive: true });
  const previous = `{"host":"box", "stateDir":${JSON.stringify(join(f.root, 'remote', 'sessions'))}}\n`;
  writeFileSync(marker, previous);
  const remoteStateDir = join(f.root, 'remote', 'sessions');
  mkdirSync(remoteStateDir, { recursive: true });
  const priorState = '{"threadId":"prior-thread","cwd":"/fixture","turns":[]}\n';
  writeFileSync(join(remoteStateDir, 'writer.json'), priorState);
  const result = f.run(['remote', 'session', 'turn', 'writer', '--prompt-file', f.prompt, '--cwd', worktree,
    '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high']);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.equal(readFileSync(marker, 'utf8'), previous);
  assert.equal(readFileSync(join(remoteStateDir, 'writer.json'), 'utf8'), priorState);
  assert.equal(existsSync(join(f.orch, 'sessions', 'writer.remote.pending.json')), false);
});

test('a conflicting prior-host marker refuses a new remote start without losing ownership', TIMEOUT, () => {
  const f = fixture();
  const worktree = successfulRemoteWriter(f);
  const marker = join(f.orch, 'sessions', 'writer.remote.json');
  mkdirSync(dirname(marker), { recursive: true });
  const prior = '{"host":"prior-host","stateDir":"prior-state"}\n';
  writeFileSync(marker, prior);
  const result = f.run(['remote', 'session', 'turn', 'writer', '--prompt-file', f.prompt, '--cwd', worktree,
    '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high']);
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /existing remote marker.*different|conflicting remote marker/i);
  assert.equal(readFileSync(marker, 'utf8'), prior);
  assert.equal(existsSync(join(f.root, 'remote', 'sessions', 'writer.json')), false);
  assert.equal(existsSync(join(f.orch, 'sessions', 'writer.remote.pending.json')), false);
});

test('remote turn establishes local marker readiness before starting the writer', TIMEOUT, () => {
  const f = fixture();
  const worktree = successfulRemoteWriter(f);
  writeFileSync(join(f.orch, 'sessions'), 'not a directory\n');
  const result = f.run(['remote', 'session', 'turn', 'writer', '--prompt-file', f.prompt, '--cwd', worktree,
    '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high']);
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.equal(existsSync(join(f.root, 'remote', 'sessions', 'writer.json')), false,
    'no remote thread may start when its local ownership marker cannot be prepared');
});

test('a legacy pending directory blocks another remote turn without overwriting its evidence', TIMEOUT, () => {
  const f = fixture();
  const worktree = successfulRemoteWriter(f);
  const legacy = join(f.orch, 'sessions', 'writer.remote.pending');
  mkdirSync(legacy, { recursive: true });
  const partial = '{"pid":';
  writeFileSync(join(legacy, 'owner.json'), partial);
  const result = f.run(['remote', 'session', 'turn', 'writer', '--prompt-file', f.prompt, '--cwd', worktree,
    '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high']);
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.equal(readFileSync(join(legacy, 'owner.json'), 'utf8'), partial);
  assert.equal(existsSync(join(f.root, 'remote', 'sessions', 'writer.json')), false);
});

test('remote marker promotion failure retains a recoverable pending record', TIMEOUT, () => {
  const f = fixture();
  const worktree = successfulRemoteWriter(f);
  const failedOnce = join(f.root, 'marker-promotion-failed');
  writeFileSync(join(f.root, 'bin', 'mv'), `#!/usr/bin/env bash\nif [[ "$2" == *.remote.json && ! -e ${JSON.stringify(failedOnce)} ]]; then : > ${JSON.stringify(failedOnce)}; exit 1; fi\nexec /bin/mv "$@"\n`);
  chmodSync(join(f.root, 'bin', 'mv'), 0o755);
  const marker = join(f.orch, 'sessions', 'writer.remote.json');
  const pending = join(f.orch, 'sessions', 'writer.remote.pending.json');
  const result = f.run(['remote', 'session', 'turn', 'writer', '--prompt-file', f.prompt, '--cwd', worktree,
    '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high']);
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.ok(existsSync(join(f.root, 'remote', 'sessions', 'writer.json')), 'the remote launcher succeeded');
  assert.equal(existsSync(marker), false);
  assert.ok(existsSync(pending), 'prepared marker survives for exact recovery');
  const recovered = f.run(['remote', 'session', 'recover-marker', 'writer']);
  assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
  assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')),
    { host: 'box', stateDir: join(f.root, 'remote', 'sessions') });
  assert.equal(existsSync(pending), false);
});

test('recover-marker uses the host and state directory saved in pending after config changes', TIMEOUT, () => {
  const f = fixture();
  const worktree = successfulRemoteWriter(f);
  const failedOnce = join(f.root, 'marker-promotion-failed');
  writeFileSync(join(f.root, 'bin', 'mv'), `#!/usr/bin/env bash\nif [[ "$2" == *.remote.json && ! -e ${JSON.stringify(failedOnce)} ]]; then : > ${JSON.stringify(failedOnce)}; exit 1; fi\nexec /bin/mv "$@"\n`);
  chmodSync(join(f.root, 'bin', 'mv'), 0o755);
  const marker = join(f.orch, 'sessions', 'writer.remote.json');
  const pending = join(f.orch, 'sessions', 'writer.remote.pending.json');
  const first = f.run(['remote', 'session', 'turn', 'writer', '--prompt-file', f.prompt, '--cwd', worktree,
    '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high']);
  assert.notEqual(first.status, 0, first.stdout + first.stderr);
  assert.ok(existsSync(pending));
  writeFileSync(join(f.orch, 'config.env'), 'REMOTE_SHELL="bash -c"\n');
  const recovered = f.run(['remote', 'session', 'recover-marker', 'writer']);
  assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
  assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')),
    { host: 'box', stateDir: join(f.root, 'remote', 'sessions') });
  assert.equal(existsSync(pending), false);
  assert.match(readFileSync(join(f.root, 'ssh-args'), 'utf8'), /\nbox\n/);
});

test('an ambiguous remote failure after state creation keeps a recoverable pending marker', TIMEOUT, () => {
  const f = fixture();
  const worktree = successfulRemoteWriter(f, 1);
  const pending = join(f.orch, 'sessions', 'writer.remote.pending.json');
  const marker = join(f.orch, 'sessions', 'writer.remote.json');
  const result = f.run(['remote', 'session', 'turn', 'writer', '--prompt-file', f.prompt, '--cwd', worktree,
    '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high']);
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.ok(existsSync(join(f.root, 'remote', 'sessions', 'writer.json')));
  assert.ok(existsSync(pending));
  assert.equal(existsSync(marker), false);
  const recovered = f.run(['remote', 'session', 'recover-marker', 'writer']);
  assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
  assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')),
    { host: 'box', stateDir: join(f.root, 'remote', 'sessions') });
  assert.equal(existsSync(pending), false);
});

test('thread acceptance before remote state save never clears pending ownership', TIMEOUT, () => {
  const f = fixture();
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root, 'CODEX_EFFORT=high\n'));
  writeFileSync(join(f.root, 'bin', 'node'), `#!/usr/bin/env bash\n${remotePluginLookup}case "$1" in *ship-plugins.mjs|*work-dir.mjs|*rulings-check.mjs|*skill-freshness.mjs|*owned-state.mjs|*fleet-remote-evidence.mjs|*/vibe/scripts/provider.mjs) exec ${JSON.stringify(process.execPath)} "$@";; *codex-session.mjs) mkdir -p "$3"; printf '%s\\n' '{"phase":"thread-created","threadId":"accepted-thread"}' > "$3/$4.launch.json"; exit 1;; esac\nprintf "arg:%s\\n" "$@"\n`);
  chmodSync(join(f.root, 'bin', 'node'), 0o755);
  const result = f.run(['remote', 'session', 'turn', 'writer', '--prompt-file', f.prompt,
    '--cwd', join(f.root, 'future-worktree'), '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high']);
  assert.notEqual(result.status, 0);
  const pending = join(f.orch, 'sessions', 'writer.remote.pending.json');
  assert.ok(existsSync(pending));
  assert.equal(existsSync(join(f.orch, 'sessions', 'writer.remote.json')), false);
  const recovered = f.run(['remote', 'session', 'recover-marker', 'writer']);
  assert.notEqual(recovered.status, 0, 'a journal naming an accepted thread cannot prove absence');
  assert.ok(existsSync(pending));
});

test('missing state without an attempt-bound refusal receipt keeps pending ownership', TIMEOUT, () => {
  const f = fixture();
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root, 'CODEX_EFFORT=high\n'));
  writeFileSync(join(f.root, 'bin', 'node'), `#!/usr/bin/env bash\n${remotePluginLookup}case "$1" in *ship-plugins.mjs|*work-dir.mjs|*rulings-check.mjs|*skill-freshness.mjs|*owned-state.mjs|*fleet-remote-evidence.mjs|*/vibe/scripts/provider.mjs) exec ${JSON.stringify(process.execPath)} "$@";; *codex-session.mjs) mkdir -p "$3"; printf '%s\\n' '{"phase":"may-have-started"}' > "$3/$4.launch.json"; exit 1;; esac\nprintf "arg:%s\\n" "$@"\n`);
  chmodSync(join(f.root, 'bin', 'node'), 0o755);
  const result = f.run(['remote', 'session', 'turn', 'writer', '--prompt-file', f.prompt,
    '--cwd', join(f.root, 'future-worktree'), '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high']);
  assert.notEqual(result.status, 0);
  const pending = join(f.orch, 'sessions', 'writer.remote.pending.json');
  assert.ok(existsSync(pending));
  const recovered = f.run(['remote', 'session', 'recover-marker', 'writer']);
  assert.notEqual(recovered.status, 0);
  assert.ok(existsSync(pending));
  assert.equal(existsSync(join(f.orch, 'sessions', 'writer.remote.json')), false);
});

test('concurrent recovery cannot clear an in-flight remote launch before state appears', TIMEOUT, async () => {
  const f = fixture();
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root, 'CODEX_EFFORT=high\n'));
  const release = join(f.root, 'release-remote-launch');
  writeFileSync(join(f.root, 'bin', 'node'), `#!/usr/bin/env bash\n${remotePluginLookup}case "$1" in *ship-plugins.mjs|*work-dir.mjs|*rulings-check.mjs|*skill-freshness.mjs|*owned-state.mjs|*fleet-remote-evidence.mjs|*/vibe/scripts/provider.mjs) exec ${JSON.stringify(process.execPath)} "$@";; *codex-session.mjs) mkdir -p "$3"; printf '%s\\n' '{"phase":"may-have-started"}' > "$3/$4.launch.json"; while [ ! -f ${JSON.stringify(release)} ]; do sleep 0.05; done; printf '%s\\n' '{"threadId":"remote-thread","cwd":"/fixture"}' > "$3/$4.json"; exit 0;; esac\nprintf "arg:%s\\n" "$@"\n`);
  chmodSync(join(f.root, 'bin', 'node'), 0o755);
  const child = spawn('bash', [FLEET, f.orch, 'remote', 'session', 'turn', 'writer', '--prompt-file', f.prompt,
    '--cwd', join(f.root, 'future-worktree'), '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high'], {
    env: { ...process.env, PATH: `${join(f.root, 'bin')}:${process.env.PATH}`, SLOT_LOCK_DIR: join(f.root, 'locks') },
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdout.resume();
  const stopped = new Promise((resolve) => child.on('close', (status) => resolve(status)));
  const pending = join(f.orch, 'sessions', 'writer.remote.pending.json');
  try {
    for (let attempt = 0; attempt < REMOTE_TRANSITION_WAIT_ATTEMPTS && (!existsSync(pending)
      || !existsSync(join(f.root, 'remote', 'sessions', 'writer.launch.json'))); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(existsSync(pending), stderr);
    assert.ok(existsSync(join(f.root, 'remote', 'sessions', 'writer.launch.json')), stderr);
    const recovered = f.run(['remote', 'session', 'recover-marker', 'writer']);
    assert.notEqual(recovered.status, 0, recovered.stdout + recovered.stderr);
    assert.match(recovered.stderr, /dispatch.*(?:active|in flight)/i);
    assert.ok(existsSync(pending));
  } finally {
    writeFileSync(release, 'continue\n');
    const status = await stopped;
    assert.equal(status, 0, stderr);
  }
  assert.deepEqual(JSON.parse(readFileSync(join(f.orch, 'sessions', 'writer.remote.json'), 'utf8')),
    { host: 'box', stateDir: join(f.root, 'remote', 'sessions') });
  assert.equal(existsSync(pending), false);
});

test('signal-stopped dispatch keeps uncertain thread-before-state ownership for recovery', TIMEOUT, async () => {
  const f = fixture();
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root, 'CODEX_EFFORT=high\n'));
  const release = join(f.root, 'release-crashed-launch');
  writeFileSync(join(f.root, 'bin', 'node'), `#!/usr/bin/env bash\n${remotePluginLookup}case "$1" in *ship-plugins.mjs|*work-dir.mjs|*rulings-check.mjs|*skill-freshness.mjs|*owned-state.mjs|*fleet-remote-evidence.mjs|*/vibe/scripts/provider.mjs) exec ${JSON.stringify(process.execPath)} "$@";; *codex-session.mjs) mkdir -p "$3"; printf '%s\\n' '{"phase":"may-have-started"}' > "$3/$4.launch.json"; while [ ! -f ${JSON.stringify(release)} ]; do sleep 0.05; done; exit 1;; esac\nprintf "arg:%s\\n" "$@"\n`);
  chmodSync(join(f.root, 'bin', 'node'), 0o755);
  const child = spawn('bash', [FLEET, f.orch, 'remote', 'session', 'turn', 'writer', '--prompt-file', f.prompt,
    '--cwd', join(f.root, 'future-worktree'), '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high'], {
    env: { ...process.env, PATH: `${join(f.root, 'bin')}:${process.env.PATH}`, SLOT_LOCK_DIR: join(f.root, 'locks') },
  });
  child.stdout.resume(); child.stderr.resume();
  const exited = new Promise((resolve) => child.on('exit', resolve));
  const closed = new Promise((resolve) => child.on('close', resolve));
  const pending = join(f.orch, 'sessions', 'writer.remote.pending.json');
  try {
    for (let attempt = 0; attempt < REMOTE_TRANSITION_WAIT_ATTEMPTS && (!existsSync(pending)
      || !existsSync(join(f.root, 'remote', 'sessions', 'writer.launch.json'))); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(existsSync(pending));
    assert.ok(existsSync(join(f.root, 'remote', 'sessions', 'writer.launch.json')));
    child.kill('SIGTERM');
    await exited;
    const recovered = f.run(['remote', 'session', 'recover-marker', 'writer']);
    assert.notEqual(recovered.status, 0, recovered.stdout + recovered.stderr);
    assert.ok(existsSync(pending));
    assert.equal(existsSync(join(f.orch, 'sessions', 'writer.remote.json')), false);
  } finally {
    writeFileSync(release, 'stop\n');
    await closed;
  }
});

for (const stage of ['marker', 'owner']) {
  test(`a signal during ${stage} preparation leaves no published pending owner and permits retry`, TIMEOUT, async () => {
    const f = fixture();
    const worktree = successfulRemoteWriter(f);
    const entered = join(f.root, 'entered-preparation');
    const release = join(f.root, 'release-preparation');
    const realJq = spawnSync('sh', ['-c', 'command -v jq'], { encoding: 'utf8' }).stdout.trim();
    const match = stage === 'marker' ? '--arg host' : '--argjson pid';
    writeFileSync(join(f.root, 'bin', 'jq'), `#!/usr/bin/env bash\nif [[ "$*" == *${JSON.stringify(match)}* ]]; then ${stage === 'owner' ? "printf '{'" : ':'}; : > ${JSON.stringify(entered)}; while [ ! -f ${JSON.stringify(release)} ]; do sleep 0.05; done; exit 1; fi\nexec ${JSON.stringify(realJq)} "$@"\n`);
    chmodSync(join(f.root, 'bin', 'jq'), 0o755);
    const child = spawn('bash', [FLEET, f.orch, 'remote', 'session', 'turn', 'writer', '--prompt-file', f.prompt,
      '--cwd', worktree, '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high'], {
      env: { ...process.env, PATH: `${join(f.root, 'bin')}:${process.env.PATH}`, SLOT_LOCK_DIR: join(f.root, 'locks') },
    });
    child.stdout.resume(); child.stderr.resume();
    const closed = new Promise((resolve) => child.on('close', resolve));
    try {
      for (let attempt = 0; attempt < 200 && !existsSync(entered); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(existsSync(entered), `${stage} preparation was not reached`);
      child.kill('SIGTERM');
    } finally {
      writeFileSync(release, 'stop\n');
      await closed;
    }
    assert.equal(existsSync(join(f.orch, 'sessions', 'writer.remote.pending.json')), false,
      'an incomplete staging area must not publish or block the pending owner name');
    rmSync(join(f.root, 'bin', 'jq'));
    const retried = f.run(['remote', 'session', 'turn', 'writer', '--prompt-file', f.prompt, '--cwd', worktree,
      '--ticket', 'ISS-1', '--model', 'm', '--effort', 'high']);
    assert.equal(retried.status, 0, retried.stdout + retried.stderr);
    assert.ok(existsSync(join(f.orch, 'sessions', 'writer.remote.json')));
  });
}

test('remote cleanup requests the owning host inventory and returns verdicts with the exact board', TIMEOUT, (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root));
  writeFileSync(join(f.orch, 'board.json'), JSON.stringify({ writers: { w1: { where: 'remote', pr: '42' } } }));
  const remoteRoot = join(f.root, 'remote-vibe-cleanup');
  const version = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.codex-plugin', 'plugin.json'))).version;
  remotePlugin(remoteRoot, version, true);
  const result = f.run(['remote', 'cleanup'], { FAKE_REMOTE_PLUGIN_ROOT: remoteRoot });
  assert.equal(result.status, 0, result.stderr);
  const shipped = shippedRoot(f);
  assert.deepEqual(JSON.parse(readFileSync(join(shipped, 'board.json'), 'utf8')),
    { writers: { w1: { where: 'remote', pr: '42' } } });
  assert.deepEqual(f.argv(result), [join(remoteRoot, 'skills', 'vibe', 'scripts', 'e2e-lock.mjs'),
    'cleanup-sweep', 'sweep', '--orch-dir', shipped, '--where', 'remote', '--state-dir', join(f.root, 'remote', 'sessions'),
    '--verdicts', join(shipped, 'cleanup-verdicts.json')]);
  assert.match(readFileSync(join(shipped, 'cleanup-verdicts.json'), 'utf8'), /^arg:.*e2e-lock\.mjs\narg:cleanup-sweep\narg:verdicts\narg:--requests\narg:.*requests\.json/,
    'this host makes PR verdicts from the owning host requests and ships them beside the board');
});

test("remote cleanup uses either enabled matching installation and reports mismatches", TIMEOUT, (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(join(f.orch, "config.env"), remoteConfig(f.root));
  writeFileSync(join(f.orch, "board.json"), JSON.stringify({ writers: {} }));
  const version = JSON.parse(readFileSync(join(PLUGIN_ROOT, ".codex-plugin", "plugin.json"))).version;
  const oldCodex = join(f.root, "old Codex");
  const matchingCodex = join(f.root, "matching Codex");
  const oldClaude = join(f.root, "old Claude");
  const matchingClaude = join(f.root, "matching Claude");
  for (const [root, ver] of [[oldCodex, "0.0.1"], [oldClaude, "0.0.2"], [matchingClaude, version], [matchingCodex, version]]) {
    remotePlugin(root, ver, true);
  }

  const calls = join(f.root, "cleanup-calls");
  const node = join(f.root, "bin", "node");
  const shim = readFileSync(node, "utf8");
  writeFileSync(node, shim.replace("#!/usr/bin/env bash\n", `#!/usr/bin/env bash
if [[ "$1" == */e2e-lock.mjs && "$2" == cleanup-sweep && "$3" != verdicts ]]; then
  printf '%s %s\\n' "$3" "$1" >> ${JSON.stringify(calls)}
fi
`));
  const run = (installPath, enabled = true, codexRoot = oldCodex) => {
    writeFileSync(calls, "");
    const entries = [{ id: `${OWN_PLUGIN}@fixture-marketplace`, installPath, enabled }];
    writeFileSync(join(f.root, "bin", "claude"), `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(entries)}'\n`);
    return f.run(["remote", "cleanup"], { FAKE_REMOTE_PLUGIN_ROOT: codexRoot });
  };

  const matching = run(matchingClaude);
  assert.equal(matching.status, 0, matching.stderr);
  const helper = join(matchingClaude, "skills", "vibe", "scripts", "e2e-lock.mjs");
  assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), [`requests ${helper}`, `sweep ${helper}`]);

  const bothMatch = run(matchingClaude, true, matchingCodex);
  assert.equal(bothMatch.status, 0, bothMatch.stderr);
  const codexHelper = join(matchingCodex, "skills", "vibe", "scripts", "e2e-lock.mjs");
  assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), [`requests ${codexHelper}`, `sweep ${codexHelper}`]);

  const neither = run(oldClaude);
  assert.equal(neither.status, 1);
  assert.equal(readFileSync(calls, "utf8"), "");
  assert.match(neither.stderr, /found Codex 0[.]0[.]1, Claude 0[.]0[.]2/);

  const disabled = run(matchingClaude, false);
  assert.equal(disabled.status, 1);
  assert.equal(readFileSync(calls, "utf8"), "");
  assert.match(disabled.stderr, /found Codex 0[.]0[.]1\)/);

  writeFileSync(join(f.root, "bin", "codex"), "#!/bin/sh\nprintf '%s\\n' '{\"installed\":[]}'\n");
  const onlyClaude = run(matchingClaude);
  assert.equal(onlyClaude.status, 0, onlyClaude.stderr);
  assert.deepEqual(readFileSync(calls, "utf8").trim().split("\n"), [`requests ${helper}`, `sweep ${helper}`]);
});

test('remote preflight uses the target host plugin and target actor state', TIMEOUT, () => {
  const f = fixture();
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root, 'CODEX_EFFORT=high\n'));
  writeFileSync(f.prompt, '$vibe ISS-1\nRun handoff/scripts/handoff-gate.mjs.\n');
  const remoteRoot = join(f.root, 'remote-vibe');
  remotePlugin(remoteRoot, '1.0.85', true);
  let result = f.run(['remote', 'session', 'turn', 'w1', '--prompt-file', f.prompt, '--cwd', '/remote wt'], { FAKE_REMOTE_PLUGIN_ROOT: remoteRoot });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /Warning \[SKILL_FRESHNESS\]: target host has vibe 1\.0\.85/);
  assert.equal(existsSync(join(f.orch, 'sessions', 'w1.remote.pending.json')), false,
    'a skill-freshness advisory leaves no pending attempt behind');
  writeFileSync(join(remoteRoot, '.codex-plugin', 'plugin.json'), JSON.stringify({ name: 'vibe', version: JSON.parse(readFileSync(join(PLUGIN_ROOT, '.codex-plugin', 'plugin.json'))).version }));
  rmSync(join(remoteRoot, 'skills', 'handoff', 'scripts', 'handoff-gate.mjs'));
  result = f.run(['remote', 'session', 'turn', 'w1', '--prompt-file', f.prompt, '--cwd', '/remote wt'], { FAKE_REMOTE_PLUGIN_ROOT: remoteRoot });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /Warning \[SKILL_FRESHNESS\]: \S*handoff-gate\.mjs: plugin script does not exist/);
  assert.equal(existsSync(join(f.orch, 'sessions', 'w1.remote.pending.json')), false);
  writeFileSync(join(remoteRoot, 'skills', 'handoff', 'scripts', 'handoff-gate.mjs'), 'export {};\n');
  result = f.run(['remote', 'session', 'turn', 'w1', '--prompt-file', f.prompt, '--cwd', '/remote wt'], { FAKE_REMOTE_PLUGIN_ROOT: remoteRoot });
  assert.equal(result.status, 0, result.stderr);
});

// A writer thread saved before vibe 1.1.23 has no loadedSkill and nothing can add one; refusing it
// stranded every running fleet writer the moment vibe updated.
test('a writer thread saved before loaded-skill evidence keeps working, local and remote, with its scripts still checked', TIMEOUT, () => {
  const f = fixture('CODEX_MODEL=m\nCODEX_EFFORT=high\n');
  const legacy = { threadId: 'pre-1-1-23', cwd: '/wt', model: 'm', effort: 'high', turns: [{ turnId: 'U1', kind: 'turn', promptFile: f.prompt }], ticket: 'ISS-1' };
  mkdirSync(join(f.orch, 'sessions'), { recursive: true });
  writeFileSync(join(f.orch, 'sessions', 'w1.json'), JSON.stringify(legacy));
  writeFileSync(f.prompt, 'Continue with the review fixes.\n');
  for (const command of ['turn', 'steer']) {
    const result = f.run(['local', 'session', command, 'w1', '--prompt-file', f.prompt]);
    assert.equal(result.status, 0, `${command}: ${result.stderr}`);
    assert.match(result.stderr, /predates loaded-skill evidence \(vibe before 1\.1\.23\); its loaded skill is not checked/);
  }
  writeFileSync(f.prompt, 'Run handoff/scripts/qa-merge-order.mjs.\n');
  const removed = f.run(['local', 'session', 'steer', 'w1', '--prompt-file', f.prompt]);
  assert.equal(removed.status, 0, removed.stdout + removed.stderr);
  assert.match(removed.stdout + removed.stderr, /Warning \[SKILL_FRESHNESS\]: \S*qa-merge-order\.mjs: plugin script does not exist/);
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root, 'CODEX_EFFORT=high\n'));
  mkdirSync(join(f.root, 'remote', 'sessions'), { recursive: true });
  writeFileSync(join(f.root, 'remote', 'sessions', 'w1.json'), JSON.stringify(legacy));
  writeFileSync(f.prompt, 'Continue with the review fixes.\n');
  const remote = f.run(['remote', 'session', 'turn', 'w1', '--prompt-file', f.prompt, '--cwd', '/remote wt']);
  assert.equal(remote.status, 0, remote.stderr);
  assert.match(remote.stderr, /predates loaded-skill evidence/);
});

// A module codex-session.mjs imports that fleet.sh does not ship fails every remote session at load time.
test('a remote session ships every module codex-session.mjs and skill-freshness.mjs import, transitively', TIMEOUT, () => {
  const f = fixture();
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root, 'CODEX_EFFORT=high\n'));
  const result = f.run(['remote', 'session', 'last', 'w1']);
  assert.equal(result.status, 0, result.stderr);
  const shipped = shippedRoot(f);
  // The shipped tree is vibe laid out as a checkout; vibe's scripts reach its lib/** modules through vibeCore().
  const plugins = join(SCRIPTS, '..', '..', '..', '..');
  const pending = ['vibe/skills/fleet-orchestrator/scripts/codex-session.mjs', 'vibe/skills/fleet-orchestrator/scripts/skill-freshness.mjs'];
  const seen = new Set();
  while (pending.length) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    assert.ok(existsSync(join(shipped, 'plugins', file)), `${file} is imported but not shipped`);
    const source = readFileSync(join(plugins, file), 'utf8');
    for (const spec of importSpecifiers(file, source)) {
      if (/^\.{1,2}\//.test(spec)) pending.push(relative(plugins, join(plugins, dirname(file), spec)));
    }
    for (const [, spec] of source.matchAll(VIBE_CORE_LOAD)) pending.push(join('vibe', spec));
  }
  assert.ok(seen.has('vibe/skills/codex-fleet-monitor/scripts/thread-sidebar.mjs'));
  assert.ok(seen.has('vibe/lib/vibe/scripts/session-record.mjs'));
  assert.ok(seen.has('vibe/skills/vibe/scripts/dist/main-sync.mjs'));
});

test('remote without REMOTE_HOST fails and names the missing key', TIMEOUT, () => {
  const f = fixture('CODEX_EFFORT=high\n');
  const result = f.run(['remote', 'session', 'last', 'w1']);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /set REMOTE_HOST in .*config\.env/);
});

test('remote without the codex CLI names the missing prerequisite and target host', TIMEOUT, () => {
  const f = fixture();
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root));
  rmSync(join(f.root, 'bin', 'codex'));
  const result = f.run(['remote', 'session', 'last', 'w1'], { PATH: `${join(f.root, 'bin')}:/usr/bin:/bin` });
  assert.equal(result.status, 127, result.stdout + result.stderr);
  assert.match(result.stderr, /fleet: codex CLI is missing on remote host box/);
  assert.match(result.stderr, /install Codex CLI/);
  assert.doesNotMatch(result.stderr, /bash:.*codex: command not found/);
});

test('slot runs in the given dir with the machine\'s heavy slot count', TIMEOUT, () => {
  const f = fixture('HEAVY_SLOTS=3\n');
  const locks = join(f.root, 'locks');
  for (const n of [1, 2]) {
    mkdirSync(join(locks, `heavy-${n}.lock`), { recursive: true });
    writeFileSync(join(locks, `heavy-${n}.lock`, 'pid'), `${process.pid}\n`);
  }
  const result = f.run(['local', 'slot', 'heavy', 'w1 tests', f.root, 'bash', '-c', 'pwd; ls "$SLOT_LOCK_DIR"']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${f.root}\nheavy-1.lock\nheavy-2.lock\nheavy-3.lock\n`);
  const single = f.run(['local', 'slot', 'shared', 'w1 shared', f.root, 'ls', locks]);
  assert.equal(single.stdout, 'heavy-1.lock\nheavy-2.lock\nheavy-3.free\nshared-1.lock\n');
});

test('heavy measurement payloads record starts and continue past the budget', TIMEOUT, t => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const shim = join(f.root, 'bin', 'node');
  writeFileSync(shim, readFileSync(shim, 'utf8').replace('case "$1" in ',
    'case "$1" in -e|*fleet-run-record.mjs) exec ' + JSON.stringify(process.execPath) + ' "$@";; '));
  const setup = spawnSync(process.execPath, [join(SCRIPTS, 'fleet-run-record.mjs'), 'budget', f.orch, '--runs', '1', '--hours', '4'], { encoding: 'utf8' });
  assert.equal(setup.status, 0, setup.stderr);
  for (let n = 0; n < 3; n++) {
    const result = f.run(['local', 'slot', 'heavy', 'finch', f.root, '--measurement', 'TASK-1', '1', 'echo', 'measured']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^measured$/m);
    if (n > 0) assert.match(result.stderr, new RegExp(`^EXPERIMENT-BUDGET TASK-1 attempt=1 runs=${n + 1}/1`, 'm'));
    else assert.doesNotMatch(result.stderr, /EXPERIMENT-BUDGET/);
  }
  const ledger = JSON.parse(readFileSync(join(f.orch, 'experiment-budget.json'), 'utf8'));
  assert.equal(ledger.tickets['TASK-1']['1'].charged, 3);
  assert.equal(Object.values(ledger.executions).filter(run => run.finding && run.status === 'started').length, 2);
});

test('remote measurements charge only witnessed starts in the submitting program', { timeout: 45_000 }, async t => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root));
  const shim = join(f.root, 'bin', 'node');
  writeFileSync(shim, readFileSync(shim, 'utf8').replace('case "$1" in ',
    'case "$1" in -e|*slot-run.mjs|*fleet-run-record.mjs) exec ' + JSON.stringify(process.execPath) + ' "$@";; '));
  const slot = ['remote', 'slot', 'heavy', 'finch', f.root];
  const args = ['--measurement', 'TASK-1', '1', 'echo', 'measured'];
  const charged = () => JSON.parse(readFileSync(join(f.orch, 'experiment-budget.json'), 'utf8')).tickets['TASK-1']['1'].charged;
  const attached = f.run([...slot, ...args]);
  assert.equal(attached.status, 0, attached.stderr);
  assert.equal(charged(), 1);
  const detached = f.run([...slot, '--detach', ...args]);
  assert.equal(detached.status, 0, detached.stderr);
  const id = detached.stdout.trim().split('\n').at(-1);
  assert.match(id, /^[0-9a-f-]{36}$/);
  const poll = () => f.run(['remote', 'slot-status', id]);
  await waitFor(() => poll().stdout.includes('"status":"finished"'));
  assert.equal(poll().status, 0);
  assert.equal(charged(), 2);
});

test('a remote slot uses REMOTE_HEAVY_SLOTS and the remote dir', TIMEOUT, () => {
  const f = fixture();
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root, 'HEAVY_SLOTS=1\nREMOTE_HEAVY_SLOTS=2\n'));
  const locks = join(f.root, 'locks');
  mkdirSync(join(locks, 'heavy-1.lock'), { recursive: true });
  writeFileSync(join(locks, 'heavy-1.lock', 'pid'), `${process.pid}\n`);
  const dir = join(f.root, 'remote wt');
  mkdirSync(dir);
  const result = f.run(['remote', 'slot', 'heavy', 'w2', dir, 'bash', '-c', 'pwd; ls "$SLOT_LOCK_DIR"']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${dir}\nheavy-1.lock\nheavy-2.lock\n`);
});

test('the execution host E2E lease is independent of the numbered heavy cap', TIMEOUT, (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const config = join(f.orch, 'config.env');
  const leaseDir = join(f.root, 'e2e-lease');
  const preload = join(f.root, 'e2e-lease-fixture.mjs');
  // Keep the actual machine lease untouched. The loopback SSH process uses the same isolated fixture.
  writeFileSync(preload, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { MACHINE_SLOT } from ${JSON.stringify(new URL('../../../lib/vibe/scripts/machine-stack-slot.mjs', import.meta.url).href)};
    for (const method of ['lstatSync', 'realpathSync', 'openSync']) {
      const original = fs[method];
      fs[method] = (file, ...args) => original(
        typeof file === 'string' && (file === MACHINE_SLOT || file.startsWith(MACHINE_SLOT + '/'))
          ? ${JSON.stringify(leaseDir)} + file.slice(MACHINE_SLOT.length) : file, ...args);
    }
    syncBuiltinESMExports();
  `);
  const env = { NODE_OPTIONS: `--import=${preload}` };
  const run = (where, slot = 'heavy') => f.run([where, 'slot', slot, 'writer', f.root, 'echo', 'ran'], env);
  for (const where of ['local', 'remote']) {
    const cap = (count) => writeFileSync(config, remoteConfig(f.root, `HEAVY_SLOTS=${count}\nREMOTE_HEAVY_SLOTS=${count}\n`));
    cap(1);
    mkdirSync(leaseDir);
    writeFileSync(join(leaseDir, 'owner'), where === 'local' ? 'writer web E2E since 09:41' : JSON.stringify({
      owner: 'writer', label: 'writer web E2E', ticket: 'TASK-4', composeProject: 'fixture-web',
    }));
    const admitted = run(where);
    assert.equal(admitted.status, 0, `${where}: ${admitted.stderr}`);
    assert.equal(admitted.stdout, 'ran\n');
    assert.equal(run(where, 'shared').stdout, 'ran\n');
    cap(2);
    assert.equal(run(where).stdout, 'ran\n');
    const other = join(f.root, 'locks', 'heavy-2.lock');
    mkdirSync(other);
    writeFileSync(join(other, 'pid'), String(process.pid));
    assert.equal(run(where).stdout, 'ran\n', 'the E2E holder does not consume the second numbered slot');
    writeFileSync(join(other, 'pid'), String(spawnSync('true').pid));
    assert.equal(run(where).stdout, 'ran\n', 'a stale numbered slot does not use the remaining place');
    rmSync(other, { recursive: true });
    cap(1);
    rmSync(leaseDir, { recursive: true });
    const free = run(where);
    assert.equal(free.status, 0, free.stderr);
    assert.equal(free.stdout, 'ran\n');
  }
});

async function admissionRefusals(macBash) {
  const f = fixture();
  const versionFile = join(f.root, 'admission.bash-version');
  if (macBash) pinMacBash(f);
  const pinned = macBash ? { env: { ...process.env, PATH: `${join(f.root, 'bin')}:${process.env.PATH}` } } : {};
  const versionPart = macBash ? `printf %s "$BASH_VERSION" > ${versionFile}; ` : '';
  const marker = join(f.root, 'first-heavy-started');
  const first = spawn('bash', [ADMISSION, f.orch, 'same-owner', 'tree-a', 'ordinary', 'lane-a', 'bash', '-c', `${versionPart}touch ${marker}; sleep 3`], pinned);
  await waitFor(() => existsSync(marker));
  if (macBash) assert.match(readFileSync(versionFile, 'utf8'), /^3\./, 'the admission ran under macOS bash 3.2');
  const duplicate = spawnSync('bash', [ADMISSION, f.orch, 'same-owner', 'tree-a', 'ordinary', 'lane-a', 'true'], { ...pinned, encoding: 'utf8' });
  assert.equal(duplicate.status, 75);
  assert.match(duplicate.stderr, /duplicate heavy work/);
  assert.equal(await new Promise((resolve) => first.once('exit', resolve)), 0);

  const fullMarker = join(f.root, 'full-corpus-started');
  const full = spawn('bash', [ADMISSION, f.orch, 'eval-a', 'tree-a', 'full-corpus', 'lane-a', 'bash', '-c', `touch ${fullMarker}; sleep 3`], pinned);
  await waitFor(() => existsSync(fullMarker));
  const overlap = spawnSync('bash', [ADMISSION, f.orch, 'eval-b', 'tree-a', 'full-corpus', 'lane-b', 'true'], { ...pinned, encoding: 'utf8' });
  assert.equal(overlap.status, 75);
  assert.match(overlap.stderr, /another full-corpus pass/);
  assert.equal(await new Promise((resolve) => full.once('exit', resolve)), 0);
  assert.match(readFileSync(FLEET, 'utf8'), /fleet-admission\.sh.*--fleet-admitted/s,
    'local and remote slot calls both pass through the coordinator admission wrapper');
}

test('duplicate heavy work and full-corpus passes are refused fleet-wide before queueing twice', { timeout: 30_000 },
  () => admissionRefusals(false));

test('under macOS /bin/bash 3.2, duplicate heavy work and full-corpus passes are refused fleet-wide before queueing twice',
  { timeout: 30_000, skip: !HAS_MAC_BASH32 && 'needs macOS /bin/bash 3.2' }, () => admissionRefusals(true));

test('an admission whose owner pid is still being written is not taken over', TIMEOUT, (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const starting = join(f.orch, '.fleet-admission', 'full-corpus.lock');
  mkdirSync(starting, { recursive: true });
  writeFileSync(join(starting, 'pid'), '');
  const admit = () => spawnSync('bash', [ADMISSION, f.orch, 'eval-b', 'tree-a', 'full-corpus', 'lane-b', 'true'], { encoding: 'utf8' });
  assert.equal(admit().status, 75);
  writeFileSync(join(starting, 'pid'), `${spawnSync('true').pid}\n`);
  assert.equal(admit().status, 0, 'a recorded dead owner is still replaced');
});

test('an admission that another launch created at the same moment is refused', TIMEOUT, (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const held = join(f.orch, '.fleet-admission', 'full-corpus.lock');
  mkdirSync(held, { recursive: true });
  writeFileSync(join(held, 'pid'), `${process.pid}\n`);
  const second = spawnSync('bash', [ADMISSION, f.orch, 'eval-b', 'tree-a', 'full-corpus', 'lane-b', 'echo', 'ran'],
    { encoding: 'utf8', env: { ...process.env, PATH: lostRaceMkdirPath(f.root) } });
  assert.equal(second.status, 75, second.stderr);
  assert.equal(second.stdout, '');
  assert.equal(readFileSync(join(held, 'pid'), 'utf8'), `${process.pid}\n`);
});

test('different heavy lanes share a tree and local and remote duplicates share an admission key', TIMEOUT, async (t) => {
  const f = fixture();
  const local = join(f.root, 'local');
  const remote = join(f.root, 'remote-checkout');
  const started = join(f.root, 'lane-started');
  const release = join(f.root, 'release-lane');
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root, 'HEAVY_SLOTS=2\nREMOTE_HEAVY_SLOTS=2\n'));
  const git = (...args) => {
    const result = spawnSync('git', args, { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  git('init', '--quiet', local);
  git('-C', local, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@local', '-c', 'commit.gpgsign=false',
    'commit', '--quiet', '--allow-empty', '-m', 'source');
  git('clone', '--quiet', local, remote);
  const command = ['bash', '-c', 'touch "$1"; while [ ! -f "$2" ]; do sleep 0.1; done', 'lane', started, release];
  const first = startFleet(f, ['local', 'slot', 'heavy', 'owner', local, ...command], { CODEX_THREAD_ID: '', CLAUDE_CODE_SESSION_ID: '' });
  t.after(async () => {
    writeFileSync(release, '');
    await first.exited;
    rmSync(f.root, { recursive: true, force: true });
  });
  await waitFor(() => existsSync(started));
  const distinct = f.run(['remote', 'slot', 'heavy', 'owner', remote, 'printf', 'other lane ran\n']);
  assert.equal(distinct.status, 0, distinct.stderr);
  assert.equal(distinct.stdout, 'other lane ran\n');
  const duplicate = f.run(['remote', 'slot', 'heavy', 'owner', remote, ...command]);
  assert.equal(duplicate.status, 75, duplicate.stdout + duplicate.stderr);
  assert.match(duplicate.stderr, /duplicate heavy work/);
});

test('output of the remote login shell never joins the tree a heavy slot is admitted on', TIMEOUT, () => {
  const f = fixture();
  const remote = join(f.root, 'remote-checkout');
  const shell = join(f.root, 'login-shell');
  writeFileSync(shell, '#!/usr/bin/env bash\nprintf "welcome, no newline"\nbash -c "$1"\nstatus=$?\nprintf "goodbye\\n"\nexit $status\n');
  chmodSync(shell, 0o755);
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root).replace('"bash -c"', `"${shell}"`));
  for (const args of [['init', '--quiet', remote], ['-C', remote, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@local',
    '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'source']]) assert.equal(spawnSync('git', args).status, 0);
  const ran = f.run(['remote', 'slot', 'heavy', 'owner', remote, 'printf', 'lane ran\n']);
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, /lane ran/);
  // Outside a repository the worktree path stands in for the tree.
  const plain = join(f.root, 'plain');
  mkdirSync(plain);
  assert.equal(f.run(['remote', 'slot', 'heavy', 'owner', plain, 'true']).status, 0);
});

test('remote slot stages and invokes one plugin script with vibe\'s plugin root and nothing from vibe-core', TIMEOUT, () => {
  const f = fixture();
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root));
  const result = f.run(['remote', 'slot', 'shared', 'writer', f.root, '--shipped-plugin-script',
    'handoff/scripts/frozen-render.mjs', '--worktree', f.root]);
  assert.equal(result.status, 0, result.stderr);
  const shipped = join(shippedRoot(f), 'plugins');
  assert.ok(existsSync(join(shipped, 'vibe', 'skills', 'handoff', 'scripts', 'frozen-render.mjs')));
  assert.ok(existsSync(join(shipped, 'vibe', '.codex-plugin', 'plugin.json')));
  assert.equal(existsSync(join(shipped, 'vibe-core')), false);
  assert.match(result.stdout, /frozen-render\.mjs/);
  const escaped = f.run(['local', 'slot', 'shared', 'writer', f.root, '--shipped-plugin-script', '../handoff/scripts/frozen-render.mjs']);
  assert.equal(escaped.status, 2);
  assert.match(escaped.stderr, /skills-relative mjs path/);
});

test('AC 11 an installed plugin script must be one lib/ or skills/ mjs path and never comes with a shipped one', TIMEOUT, () => {
  const f = fixture();
  for (const args of [['../lib/vibe/scripts/workflow-lane-replay.mjs'], ['lib/../skills/x.mjs'], ['scripts/x.mjs'], ['lib/vibe/scripts/x.sh'],
    ['lib/vibe/scripts/workflow-lane-replay.mjs', '--shipped-plugin-script', 'handoff/scripts/frozen-render.mjs']]) {
    const refused = f.run(['local', 'slot', 'shared', 'writer', f.root, '--installed-plugin-script', ...args]);
    assert.equal(refused.status, 2, args.join(' '));
    assert.match(refused.stderr, /fleet: installed plugin script must be a lib\/ or skills\/ mjs path, without --shipped-plugin-script/);
  }
});

test('two fleet remote commands survive overlapping extraction into separate stages', TIMEOUT, async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root));
  const probe = join(f.root, 'extract');
  mkdirSync(probe);
  const tar = join(f.root, 'bin', 'tar');
  // Report the historical tar collision if both real remote shell invocations target one directory.
  writeFileSync(tar, `#!/usr/bin/env bash
if [[ "\${1:-}" != -C || "\${3:-}" != -xf ]]; then exec /usr/bin/tar "$@"; fi
probe=${JSON.stringify(probe)}
destination=$2
collision_guard=$destination.extracting
printf '%s\n' "$destination" > "$probe/$SHIP_TEST_SIDE.path"
if ! mkdir "$collision_guard" 2>/dev/null; then
  touch "$probe/$SHIP_TEST_SIDE.ready"
  printf "tar: Can't create 'plugins/vibe/.codex-plugin/plugin.json': File exists\n" >&2
  exit 1
fi
trap 'rmdir "$collision_guard"' EXIT
touch "$probe/$SHIP_TEST_SIDE.ready"
for (( attempt=0; attempt<150; attempt++ )); do
  if [[ -f "$probe/first.ready" && -f "$probe/second.ready" ]]; then /usr/bin/tar "$@"; exit $?; fi
  sleep 0.05
done
exit 72
`, { mode: 0o755 });

  const start = (side, script) => startFleet(f, ['remote', 'slot', side, side, f.root,
    '--shipped-plugin-script', script, '--help'], { SHIP_TEST_SIDE: side, CODEX_THREAD_ID: '', CLAUDE_CODE_SESSION_ID: '' });
  const firstScript = 'handoff/scripts/frozen-render.mjs';
  const secondScript = 'handoff/scripts/review-gap-rules.mjs';
  const runs = [start('first', firstScript), start('second', secondScript)];
  const results = await Promise.all(runs.map((run) => run.exited));
  assert.deepEqual(results.map(({ code }) => code), [0, 0], results.map(({ stderr }) => stderr).join('\n'));
  const destinations = ['first', 'second'].map((side) => readFileSync(join(probe, `${side}.path`), 'utf8').trim());
  assert.notEqual(...destinations, 'each archive has a private destination during forced overlap');
  for (const [index, script] of [firstScript, secondScript].entries()) {
    const args = f.argv(results[index]);
    const suffix = `/plugins/vibe/skills/${script}`;
    const command = args.find((arg) => arg.endsWith(suffix));
    assert.ok(command, `dispatched ${script}`);
    const generation = command.slice(0, -suffix.length);
    assert.ok(existsSync(command));
    assert.ok(existsSync(join(generation, 'plugins/vibe/.codex-plugin/plugin.json')));
    assert.ok(generation.startsWith(join(f.root, 'remote', 'sessions', '.fleet-orchestrator.generations', 'generation-')));
  }
});

test('typed local and remote E2E build slots route a post-acquisition disk preflight', TIMEOUT, () => {
  const f = fixture();
  const head = committedHead(f.root);
  const local = f.run(['local', 'slot', 'heavy', 'writer', f.root, '--expected-head', head, '--containerized-e2e-build',
    'node', 'e2e/run-containerized.sh']);
  assert.equal(local.status, 0, local.stderr);
  assert.ok(f.argv(local).some((arg) => arg.endsWith('e2e-lock.mjs')), 'local slot has disk preflight');
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root));
  const remote = f.run(['remote', 'slot', 'heavy', 'writer', f.root, '--expected-head', head, '--containerized-e2e-build',
    'node', 'e2e/run-containerized.sh']);
  assert.equal(remote.status, 0, remote.stderr);
  const installed = join(PLUGIN_ROOT, 'skills', 'vibe', 'scripts', 'e2e-lock.mjs');
  assert.ok(f.argv(remote).includes(installed), 'remote slot invokes the version-checked installed helper');
  const refused = f.run(['remote', 'slot', 'heavy', 'writer', f.root, '--expected-head', head, '--containerized-e2e-build',
    'node', 'e2e/run-containerized.sh'], { FAKE_REMOTE_PLUGIN_ROOT: join(f.root, 'missing-vibe') });
  assert.equal(refused.status, 78);
  assert.match(refused.stderr, /remote vibe plugin is missing or not version/);
  // e2e-lock.mjs decides which image builder a run gets from the build itself, so it must see past every wrapper made here.
  for (const argv of [f.argv(local), f.argv(remote)]) {
    assert.deepEqual(slotPayloadCommand(argv.slice(argv.indexOf('fleet-verify-head') - 3)), ['node', 'e2e/run-containerized.sh']);
  }
  // Either harness's install can hold the matching version; a refusal names what each one has.
  const version = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.codex-plugin', 'plugin.json'))).version;
  const [older, oldest, matching] = [['older', '0.0.2'], ['oldest', '0.0.1'], ['matching one', version]].map(([name, found]) => {
    remotePlugin(join(f.root, name), found, true);
    return join(f.root, name);
  });
  const launch = (codex, claude) => f.run(['remote', 'slot', 'heavy', 'writer', f.root, '--expected-head', head, '--containerized-e2e-build',
    'node', 'e2e/run-containerized.sh'], { FAKE_REMOTE_PLUGIN_ROOT: codex, FAKE_REMOTE_CLAUDE_ROOT: claude });
  for (const [codex, claude] of [[older, matching], [matching, older], [join(f.root, 'none'), matching]]) {
    const started = launch(codex, claude);
    assert.equal(started.status, 0, started.stderr);
    assert.ok(f.argv(started).includes(join(matching, 'skills', 'vibe', 'scripts', 'e2e-lock.mjs')), started.stdout);
  }
  const neither = launch(older, oldest);
  assert.equal(neither.status, 78);
  assert.ok(neither.stderr.includes(`not version ${version} (found Codex 0.0.2, Claude 0.0.1); heavy build not started`), neither.stderr);
  assert.deepEqual(f.argv(neither), []);
});

test('deterministic runner and Dagger e-2-e build shapes get preflight; --no-build skips it', TIMEOUT, () => {
  const f = fixture();
  const head = committedHead(f.root);
  const runner = f.run(['local', 'slot', 'heavy', 'writer', f.root, '--expected-head', head, 'node', 'e2e/run-containerized.sh']);
  assert.equal(runner.status, 0, runner.stderr);
  assert.ok(f.argv(runner).some((arg) => arg.endsWith('e2e-lock.mjs')));
  const dagger = join(f.root, 'bin', 'dagger');
  writeFileSync(dagger, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const built = f.run(['local', 'slot', 'heavy', 'writer', f.root, '--expected-head', head, 'dagger', 'call', 'e-2-e']);
  assert.equal(built.status, 0, built.stderr);
  assert.ok(f.argv(built).some((arg) => arg.endsWith('e2e-lock.mjs')));
  const reused = f.run(['local', 'slot', 'heavy', 'writer', f.root, '--expected-head', head, 'node', 'e2e/run-containerized.sh', '--no-build']);
  assert.equal(reused.status, 0, reused.stderr);
  assert.ok(f.argv(reused).includes('run'), 'the machine stack lock covers image reuse');
  assert.ok(!f.argv(reused).includes('check'), 'image reuse needs no disk probe');
});

test('ordinary heavy checks have no Docker admission preflight', TIMEOUT, () => {
  const f = fixture();
  writeFileSync(join(f.root, 'bin', 'df'), "#!/bin/sh\nprintf '%s\\n' 'Filesystem 1024-blocks Used Available Capacity Mounted on' '/dev/disk 100000000 1 62499999 1% /'\n", { mode: 0o755 });
  for (const command of ['lint', 'typecheck', 'test', 'storybook']) {
    const result = f.run(['local', 'slot', 'heavy', 'writer', f.root, 'node', command],
      { VIBE_E2E_DOCKER: join(f.root, 'missing-docker') });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(f.argv(result).some((arg) => arg.endsWith('e2e-lock.mjs')), false, command);
  }
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root));
  const remote = f.run(['remote', 'slot', 'heavy', 'writer', f.root, 'node', 'typecheck'],
    { VIBE_E2E_DOCKER: join(f.root, 'missing-docker') });
  assert.equal(remote.status, 0, remote.stderr);
  assert.equal(f.argv(remote).some((arg) => arg.endsWith('e2e-lock.mjs')), false);
});

/** Share the Darwin probes between the admission tests and the old-gate revert proofs. */
function memoryGateFixture(t, limits = '') {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root, limits));
  const bin = join(f.root, 'bin');
  const home = join(f.root, 'vm-settings-home');
  const settingsDir = join(home, 'Library', 'Group Containers', 'group.com.docker');
  mkdirSync(settingsDir, { recursive: true });
  const settings = join(settingsDir, 'settings-store.json');
  const vmLimit = '{"memoryMiB":24576}\n';
  writeFileSync(settings, vmLimit);
  for (const [name, script] of Object.entries({
    uname: 'if [ "$1" = -s ]; then echo Darwin; else exec /usr/bin/uname "$@"; fi',
    sysctl: `case "$*" in
      '-n vm.loadavg') echo '{ 0 0 0 }';;
      '-n kern.memorystatus_vm_pressure_level') case "$TEST_PRESSURE" in unreadable) exit 1;; *) echo "$TEST_PRESSURE";; esac;;
      '-n kern.memorystatus_level') case "$TEST_FREE" in unreadable) exit 1;; *) echo "$TEST_FREE";; esac;;
      '-n hw.memsize') echo "$TEST_RAM";;
      *) echo "unexpected sysctl: $*" >&2; exit 1;;
    esac`,
    ps: `if [ "$*" = '-ww -ax -o pid= -o comm=' ]; then
      if [ "$TEST_VM" = remote ]; then
        echo '123 /VM.xpc/Contents/MacOS/com.apple.Virtualization.VirtualMachine'
        echo '456 /VM.xpc/Contents/MacOS/com.apple.Virtualization.VirtualMachine'
      else
        echo '123 /Applications/Docker.app/Contents/MacOS/com.docker.virtualization'
      fi
    elif [ "$*" = '-p 123 -o rss=' ]; then echo "$TEST_RSS_KIB"
    else exec /bin/ps "$@"; fi`,
    lsof: `case "$*" in
      '-b -w -p 123 -Fn') echo 'n/disks/Docker.raw';;
      '-b -w -p 456 -Fn') echo 'n/disks/other.raw';;
      *) exit 1;;
    esac`,
    top: `case "$*" in
      '-l 1 -F -R -pid 123 -stats pid,mem') printf 'PID MEM\n123 %s\n' "$TEST_FOOTPRINT";;
      '-l 1 -F -R -pid 123 -stats pid,rsize,cmprs') printf 'PID RSIZE CMPRS\n123 %s %s\n' "$TEST_RESIDENT" "$TEST_COMPRESSED";;
      *) exit 1;;
    esac`,
    vm_stat: `cat <<'VM_STAT'
Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages stored in compressor: 1687444.
Pages occupied by compressor: 1146880.
VM_STAT`,
  })) writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const run = (where, slot, { pressure = '1', free = '53', ram = '17179869184',
    footprint = '8G', resident = '8G', compressed = '1G' } = {}) => f.run(
    [where, 'slot', slot, 'writer', f.root, 'echo', 'ran'],
    { HOME: home, TEST_RSS_KIB: '25165824', MAX_DOCKER_VM_MEMORY_PERCENT: '', REMOTE_MAX_DOCKER_VM_MEMORY_PERCENT: '',
      TEST_PRESSURE: pressure, TEST_FREE: free, TEST_RAM: ram, TEST_FOOTPRINT: footprint,
      TEST_RESIDENT: resident, TEST_COMPRESSED: compressed, TEST_VM: where },
  );
  return { run, settings, vmLimit, orch: f.orch, bin };
}

test('heavy and medium slots check the executing host memory before launch', { timeout: 60_000 }, (t) => {
  const { run, settings, vmLimit } = memoryGateFixture(t,
    'MAX_DOCKER_VM_MEMORY_PERCENT=80\nREMOTE_MAX_DOCKER_VM_MEMORY_PERCENT=70\n');
  for (const where of ['local', 'remote']) {
    for (const slot of ['heavy', 'medium']) {
      for (const [pressure, level] of [['2', 'warning'], ['4', 'critical']]) {
        const pressured = run(where, slot, { pressure });
        assert.equal(pressured.status, 4, pressured.stderr);
        assert.match(pressured.stderr, new RegExp(`host memory pressure is ${level}.*queueing`));
        assert.doesNotMatch(pressured.stdout, /^ran$/m);
      }
      const over = run(where, slot, { footprint: '14G' });
      assert.equal(over.status, 4, over.stderr);
      assert.match(over.stderr, /Docker VM footprint is 87\.5%.*queueing/);
      assert.doesNotMatch(over.stdout, /^ran$/m);
      const normal = run(where, slot);
      assert.equal(normal.status, 0, normal.stderr);
      assert.equal(normal.stdout, 'ran\n');
      const unreadable = run(where, slot, { pressure: 'unreadable', free: '9', footprint: 'N/A' });
      assert.equal(unreadable.status, 0, unreadable.stderr);
      assert.match(unreadable.stderr, /host memory pressure reading unavailable/);
      assert.match(unreadable.stderr, /Docker VM memory reading unavailable/);
      assert.equal(unreadable.stdout, 'ran\n');
    }
  }
  assert.equal(run('local', 'medium', { footprint: '12G' }).status, 0);
  assert.equal(run('remote', 'medium', { footprint: '12G' }).status, 4);
  assert.equal(readFileSync(settings, 'utf8'), vmLimit);
});

test('a memory refusal reports Docker resident memory and the executing machine restart ruling', TIMEOUT, t => {
  const { run, orch, bin } = memoryGateFixture(t);
  const shim = join(bin, 'node');
  writeFileSync(shim, readFileSync(shim, 'utf8').replace('#!/usr/bin/env bash\n',
    `#!/usr/bin/env bash\nif [[ "$1" == *docker-restart-ruling.mjs ]]; then exec ${JSON.stringify(process.execPath)} "$@"; fi\n`));
  const ruling = join(orch, 'standing-rulings.md');
  writeFileSync(ruling, [
    '- Ruling (Operator, chat): "Docker cleanup on local: restart needs the operator."',
    '<!-- scope: global; retire: manual -->',
    '- Ruling (Operator, chat): "Docker cleanup on remote: restart allowed."',
    '<!-- scope: global; retire: manual -->',
  ].join('\n'));
  for (const where of ['local', 'remote']) {
    const held = run(where, 'heavy', { pressure: '2', footprint: '6G' });
    assert.equal(held.status, 4, held.stderr);
    assert.match(held.stderr, /Docker VM resident memory is 24\.00 GiB/);
    assert.match(held.stderr, where === 'remote' ? /standing cleanup ruling allows restarting Docker/ : /restarting Docker.*needs the operator/);
  }
  for (const [date, expected] of [
    ['2999-01-01T00:00:00Z', /standing cleanup ruling allows restarting Docker/],
    ['2000-01-01T00:00:00Z', /restarting Docker.*needs the operator/],
  ]) {
    writeFileSync(ruling, `- Ruling (Operator, chat): "Docker cleanup on local: restart allowed."\n<!-- scope: global; retire: ${date} -->\n`);
    const held = run('local', 'heavy', { pressure: '2' });
    assert.equal(held.status, 4, held.stderr);
    assert.match(held.stderr, expected);
  }
});

test('admits the healthy host with an inflated Docker VM compressed reading', TIMEOUT, (t) => {
  const { run } = memoryGateFixture(t);
  const admitted = run('remote', 'heavy', { ram: '51539607552', footprint: '24G', resident: '24G', compressed: '32G' });
  assert.equal(admitted.status, 0, admitted.stderr);
  assert.equal(admitted.stdout, 'ran\n');
  assert.doesNotMatch(admitted.stderr, /memory reading unavailable/);
});

test('queues below the host free-memory floor and admits incomplete host readings', TIMEOUT, (t) => {
  const { run } = memoryGateFixture(t);
  const queued = run('local', 'heavy', { free: '9' });
  assert.equal(queued.status, 4, queued.stderr);
  assert.match(queued.stderr, /host free memory is 9%.*below 10%.*queueing/);
  assert.doesNotMatch(queued.stdout, /^ran$/m);

  const boundary = run('local', 'heavy', { free: '10' });
  assert.equal(boundary.status, 0, boundary.stderr);
  assert.equal(boundary.stdout, 'ran\n');

  for (const free of ['unreadable', '101']) {
    const incomplete = run('local', 'heavy', { free });
    assert.equal(incomplete.status, 0, incomplete.stderr);
    assert.match(incomplete.stderr, /host free-memory reading unavailable/);
    assert.equal(incomplete.stdout, 'ran\n');
  }
});

test('heavy slots accept shell command strings and preserve explicit argv', TIMEOUT, (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root));
  const executable = join(f.root, 'one command');
  writeFileSync(executable, '#!/bin/sh\nprintf "%s\\n" literal\n', { mode: 0o755 });
  for (const where of ['remote', 'local']) {
    const run = (...args) => f.run([where, 'slot', 'heavy', 'writer', f.root, ...args]);
    const shell = run("printf '%s\\n' 'two words' | cat");
    assert.equal(shell.status, 0, shell.stderr);
    assert.equal(shell.stdout, 'two words\n');
    const argv = run('printf', '%s\n', 'two words; exit 7');
    assert.equal(argv.status, 0, argv.stderr);
    assert.equal(argv.stdout, 'two words; exit 7\n');
    assert.equal(run(executable).stdout, 'literal\n');
    assert.equal(run('true; exit 23').status, 23);
  }
});

test('heavy preflight checks a quoted command before it can launch', (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [join(SCRIPTS, 'heavy-payload.mjs'),
    '--preflight', '--cwd', f.root, 'echo harmless; electron --version'], {
    encoding: 'utf8', env: { ...process.env, PATH: f.root },
  });
  assert.equal(result.status, 78, result.stderr);
  assert.match(result.stderr, /This payload could start Electron: it runs electron/);
});

test('a heavy payload without a verified slot admission warns, records and still runs', (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [join(SCRIPTS, 'heavy-payload.mjs'), 'echo ran'], {
    cwd: f.root, encoding: 'utf8', env: { ...process.env, HOME: f.root },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^ran$/m);
  assert.match(result.stderr, /Warning \[HEAVY_SLOT_UNADMITTED\]/);
  assert.match(result.stderr, /-slot admission \((?:slot-lock\.sh ancestors: |the slot records are unreadable ).+\)\. Suggested route/);
  const record = readFileSync(join(f.root, '.local', 'state', 'vibe', 'vibe-policy-advisories.jsonl'), 'utf8');
  assert.equal(JSON.parse(record).code, 'HEAVY_SLOT_UNADMITTED');
});

test('remote session last explains a failed or timed-out SSH transport', TIMEOUT, (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root));
  const ssh = join(f.root, 'bin', 'ssh');
  writeFileSync(ssh, '#!/bin/sh\necho "Connection refused" >&2\nexit 255\n');
  const failure = f.run(['remote', 'session', 'last', 'w1']);
  assert.equal(failure.status, 255, failure.stderr);
  assert.match(failure.stderr, /Connection refused/);
  assert.match(failure.stderr, /w1.*unreachable.*SSH/);
  writeFileSync(ssh, '#!/bin/sh\nexit 124\n');
  const timeout = f.run(['remote', 'session', 'last', 'w1']);
  assert.equal(timeout.status, 124, timeout.stderr);
  assert.match(timeout.stderr, /w1.*unreachable.*exceeded 25s/);
});

test('rejects unknown machines and actions with usage', TIMEOUT, () => {
  const f = fixture();
  for (const args of [['elsewhere', 'session', 'last', 'w1'], ['local', 'deploy'], ['local', 'session', 'last'], ['local', 'slot', 'heavy', 'w1', '/']]) {
    const result = f.run(args);
    assert.equal(result.status, 2, JSON.stringify(args));
    assert.match(result.stderr, /Usage: fleet\.sh/);
  }
});

test('a heavy slot refuses a machine whose load per core is over the limit and names the other machine', TIMEOUT, () => {
  const f = fixture('HEAVY_SLOTS=2\n');
  const evaluate = (load, cores, env = {}) => spawnSync('bash', [LOAD_CHECK, '--evaluate', String(load), String(cores)], {
    encoding: 'utf8', env: { ...process.env, ...env },
  });
  const busy = evaluate(34, 18);
  assert.equal(busy.status, 4);
  assert.equal(busy.stdout, '');
  assert.match(busy.stderr, /load 34 on 18 cores is over 1\.5 per core.*run this heavy check on the other machine/);
  const localBusy = f.run(['local', 'slot', 'heavy', 'w1 tests', f.root, 'echo', 'must-not-run'],
    { FLEET_TEST_LOAD: '34', FLEET_TEST_CORES: '18' });
  assert.equal(localBusy.status, 4, localBusy.stdout + localBusy.stderr);
  assert.doesNotMatch(localBusy.stdout, /must-not-run/);
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root));
  const remoteBusy = f.run(['remote', 'slot', 'heavy', 'w2 tests', f.root, 'echo', 'must-not-run'],
    { FLEET_TEST_LOAD: '34', FLEET_TEST_CORES: '18' });
  assert.equal(remoteBusy.status, 4, remoteBusy.stdout + remoteBusy.stderr);
  assert.doesNotMatch(remoteBusy.stdout, /must-not-run/);
  assert.equal(evaluate(20, 18).status, 0);
  const missingReason = evaluate(34, 18, { FLEET_FORCE_HERE: '1' });
  assert.equal(missingReason.status, 4);
  assert.match(missingReason.stderr, /requires an operator-set reason/);
  const forced = f.run(['local', 'slot', 'heavy', 'w1 tests', f.root, 'cat', join(f.root, 'locks', 'heavy-1.lock', 'owner')],
    { MAX_LOAD_PER_CORE: '1000000', FLEET_FORCE_HERE: '1', FLEET_FORCE_REASON: 'operator kept the signed release lane local' });
  assert.equal(forced.status, 0, forced.stderr);
  assert.match(forced.stdout, /force reason: operator kept the signed release lane local/);
  const ceiling = evaluate(252, 18, { FLEET_FORCE_HERE: '1', FLEET_FORCE_REASON: 'operator requested local verification' });
  assert.equal(ceiling.status, 4);
  assert.match(ceiling.stderr, /hard ceiling of 4 per core/);
  const remoteForced = f.run(['remote', 'slot', 'heavy', 'w2 tests', f.root, 'cat', join(f.root, 'locks', 'heavy-1.lock', 'owner')],
    { MAX_LOAD_PER_CORE: '1000000', FLEET_FORCE_HERE: '1', FLEET_FORCE_REASON: 'operator kept the remote signing lane' });
  assert.equal(remoteForced.status, 0, remoteForced.stderr);
  assert.match(remoteForced.stdout, /force reason: operator kept the remote signing lane/);
  const emptyReason = f.run(['local', 'slot', 'shared', 'w3 tests', f.root, 'cat', join(f.root, 'locks', 'shared-1.lock', 'owner')],
    { FLEET_FORCE_HERE: '1', FLEET_FORCE_REASON: '' });
  assert.equal(emptyReason.status, 0, emptyReason.stderr);
  assert.doesNotMatch(emptyReason.stdout, /force reason:/, 'an empty reason is never recorded');
  assert.equal(f.run(['local', 'slot', 'shared', 'w1 shared', f.root, 'echo', 'ran']).stdout, 'ran\n', 'only heavy slots are load-checked');
  const skill = readAssembled(join(SCRIPTS, '..', 'SKILL.md'));
  assert.match(skill, /Writers never set `FLEET_FORCE_HERE`[\s\S]*or `FLEET_LOAD`/);
  assert.doesNotMatch(readFileSync(LOAD_CHECK, 'utf8'), /FLEET_LOAD/, 'production admission has no caller-supplied load override');
});

test('fleet routes medium through the existing load check', TIMEOUT, (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root, 'HEAVY_SLOTS=1\nREMOTE_HEAVY_SLOTS=1\n'));
  const locks = join(f.root, 'locks');
  mkdirSync(join(locks, 'heavy-1.lock'), { recursive: true });
  writeFileSync(join(locks, 'heavy-1.lock', 'pid'), `${process.pid}\n`);
  for (const where of ['local', 'remote']) {
    const run = (env) => f.run([where, 'slot', 'medium', 'writer', f.root, 'cat',
      join(locks, 'medium-1.lock', 'owner')], env);
    const busy = run({ FLEET_TEST_LOAD: '34', FLEET_TEST_CORES: '18' });
    assert.equal(busy.status, 4, `${where}: ${busy.stderr}`);
    assert.match(busy.stderr, /load 34 on 18 cores is over 1\.5 per core/);
    assert.equal(busy.stdout, '');
    const admitted = run({ FLEET_TEST_LOAD: '20', FLEET_TEST_CORES: '18' });
    assert.equal(admitted.status, 0, `${where}: ${admitted.stderr}`);
    assert.match(admitted.stdout, /^writer pid /);
  }
});

test('a medium slot with no optional arguments remains safe under Bash 3.2 nounset', TIMEOUT, (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  if (HAS_MAC_BASH32) pinMacBash(f);
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root));
  const result = f.run(['local', 'slot', 'medium', 'writer', f.root, 'echo', 'ran'],
    { FLEET_TEST_LOAD: '0', FLEET_TEST_CORES: '18' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'ran\n');
  // Modern Bash tolerates empty arrays under nounset, so also pin the compatible expansion on Linux.
  assert.doesNotMatch(readFileSync(FLEET, 'utf8'), /(?<!\+)"\$\{slot_args\[@\]\}"/);
});

test('fleet host status shows both tiers locally and remotely', TIMEOUT, (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root));
  const shipped = f.run(['remote', 'slot', 'shared', 'ship', f.root, 'true']);
  assert.equal(shipped.status, 0, shipped.stderr);
  for (const tier of ['heavy', 'medium']) {
    const dir = join(f.root, 'locks', `${tier}-1.lock`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'owner'), `${tier} fixture\n`);
  }
  for (const where of ['local', 'remote']) {
    const status = f.run([where, 'slot-status']);
    assert.equal(status.status, 0, `${where}: ${status.stderr}`);
    assert.equal(status.stdout, 'heavy: heavy fixture\nmedium: medium fixture\n');
  }
});

test('the fleet skill and both worker briefs teach the tier rule', () => {
  const skill = readAssembled(join(SCRIPTS, '..', 'SKILL.md'));
  const rules = new Map([
    ['heavy', ['full suites', 'turbo across packages', 'e2e stack builds', 'captures', 'timing runs', 'benchmarks']],
    ['medium', ['targeted Vitest file lists', 'a one-package typecheck', 'Biome on changed files',
      'a scratch-Postgres integration run of a few files']],
  ]);
  for (const [tier, payloads] of rules) {
    const rule = skill.match(new RegExp(`Use \`slot ${tier}\` for ([^.]+)\\.`))?.[1];
    assert.ok(rule, `missing ${tier} rule`);
    for (const payload of payloads) assert.ok(rule.includes(payload), `${tier}: ${payload}`);
  }
  const templates = readAssembled(join(SCRIPTS, '..', 'references', 'templates.md'));
  for (const heading of ['Worker preamble', 'Resume prompt']) {
    const section = templates.split(`\n## ${heading}`)[1]?.split('\n## ')[0];
    assert.match(section, /heavy slots or medium slots per the skill's tier rule/);
  }
});

/** Unpack the shipped archive on the loopback remote, then make its declared generation incomplete. */
function dropOnRemoteUnpack(f, script) {
  const realTar = spawnSync('sh', ['-c', 'command -v tar'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(join(f.root, 'bin', 'tar'), `#!/usr/bin/env bash\n${JSON.stringify(realTar)} "$@" || exit $?\nif [ "$1" = -C ] && [ "$3" = -xf ]; then rm -f "$2/plugins/vibe/skills/fleet-orchestrator/scripts/${script}"; fi\n`);
  chmodSync(join(f.root, 'bin', 'tar'), 0o755);
}

test('a remote heavy slot exits 74 (retryable shipment failure) and runs nothing when its shipment arrives without a gate script', TIMEOUT, () => {
  for (const script of ['load-check.sh', 'slot-lock.sh']) {
    const f = fixture();
    writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root));
    dropOnRemoteUnpack(f, script);
    for (const typed of [[], ['--containerized-e2e-build']]) {
      const result = f.run(['remote', 'slot', 'heavy', 'w2 tests', f.root, ...typed, 'echo', 'must-not-run']);
      assert.equal(result.status, 74, `${script} ${typed}: ${result.stdout}${result.stderr}`);
      assert.doesNotMatch(result.stdout, /must-not-run/, script);
      assert.match(result.stderr, new RegExp(`fleet atomic install: staged file is missing: .*${script.replace('.', '\\.')}`), script);
    }
  }
});

test('LOCAL_HEAVY_BARRED=1 refuses a local heavy slot with 78 and points at the remote slot; nothing else changes', TIMEOUT, () => {
  const f = fixture('LOCAL_HEAVY_BARRED=1\n');
  for (const env of [{}, { FLEET_FORCE_HERE: '1', FLEET_FORCE_REASON: 'operator wants it here' }]) {
    const barred = f.run(['local', 'slot', 'heavy', 'w1 typecheck', f.root, 'echo', 'must-not-run'], env);
    assert.equal(barred.status, 78, JSON.stringify(env) + barred.stdout + barred.stderr);
    assert.doesNotMatch(barred.stdout, /must-not-run/);
    assert.match(barred.stderr, /LOCAL_HEAVY_BARRED=1.*fleet\.sh <orchDir> remote slot heavy/);
  }
  assert.equal(f.run(['local', 'slot', 'shared', 'w1 shared', f.root, 'echo', 'ran']).stdout, 'ran\n', 'only heavy slots are barred');
  for (const config of [undefined, 'LOCAL_HEAVY_BARRED=0\n', 'LOCAL_HEAVY_BARRED=yes\n', 'HEAVY_SLOTS=2\n']) {
    const g = fixture(config);
    const ran = g.run(['local', 'slot', 'heavy', 'w1 typecheck', g.root, 'echo', 'ran']);
    assert.equal(ran.status, 0, `${config}: ${ran.stderr}`);
    assert.equal(ran.stdout, 'ran\n', String(config));
  }
  writeFileSync(join(f.orch, 'config.env'), remoteConfig(f.root, 'LOCAL_HEAVY_BARRED=1\n'));
  const remote = f.run(['remote', 'slot', 'heavy', 'w2 typecheck', f.root, 'echo', 'ran']);
  assert.equal(remote.status, 0, remote.stderr);
  assert.match(remote.stdout, /^ran$/m, 'the bar is for this machine only');
});

test("fleet forwards only the recorded update choice to the target updater", TIMEOUT, (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(join(f.orch, "config.env"), remoteConfig(f.root));
  const denied = f.run(["remote", "plugin-update"]);
  assert.equal(denied.status, 2, denied.stderr);
  assert.match(denied.stderr, /record the operator choice/);
  assert.match(denied.stderr, /primary check is current.*On the target, run plugin-version\.mjs check\. If it reports outdated, record the operator choice with choose --choice update, then run update/);
  assert.equal(existsSync(join(f.root, "ssh-args")), false);
  const node = join(f.root, "bin", "node");
  writeFileSync(node, readFileSync(node, "utf8").replace("#!/usr/bin/env bash\n",
    '#!/usr/bin/env bash\nif [[ "$1" == *plugin-version.mjs && "$2" == update-target ]]; then cat "$4"; exit; fi\n'));
  writeFileSync(join(f.orch, "plugin-version.json"),
    JSON.stringify({ choice: { choice: "update", targets: { [OWN_PLUGIN]: "1.0.53" }, note: "local decision note" }, unrelated: "local only" }));
  const updated = f.run(["remote", "plugin-update"]);
  assert.equal(updated.status, 0, updated.stderr);
  assert.deepEqual(JSON.parse(updated.stdout), { choice: { choice: "update", targets: { [OWN_PLUGIN]: "1.0.53" } } });
});

test("a cleared fleet update choice explains how to recover on the target", TIMEOUT, (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(join(f.orch, "config.env"), remoteConfig(f.root));
  writeFileSync(join(f.orch, "plugin-version.json"), JSON.stringify({ status: "current", updateChoiceCleared: true }));
  const denied = f.run(["remote", "plugin-update"]);
  assert.equal(denied.status, 2, denied.stderr);
  assert.match(denied.stderr, /A later check found a different release and cleared the update choice\./);
  assert.match(denied.stderr, /On the target, run plugin-version\.mjs check\. If it reports outdated, record the operator choice with choose --choice update, then run update/);
  assert.equal(existsSync(join(f.root, "ssh-args")), false);
});

test("fleet updates the target after the primary returns current", TIMEOUT, async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(join(f.orch, "config.env"), remoteConfig(f.root));
  const primary = sandbox(t);
  const target = sandbox(t);
  const versions = { [OWN_PLUGIN]: "1.0.53" };
  const main = await marketplace(t, { files: mainFiles(versions) });
  const installed = [{ name: OWN_PLUGIN, version: "1.0.52" }];
  const local = fakeCli(primary.bin, "claude", { installed, main: versions });
  const claude = fakeCli(target.bin, "claude", { installed, main: versions });
  const codex = fakeCli(target.bin, "codex", { installed, main: versions });
  const state = ["--state", join(f.orch, "plugin-version.json")];
  const checkArgs = [...state, "--claude", local.file, "--latest-base", main.url];
  const run = (command, args, env) => runVersion(primary.home, [command, ...args], env, VERSION_SCRIPT);
  assert.equal((await run("check", checkArgs)).result.status, "outdated");
  const { result: { choice } } = await run("choose", [...state, "--choice", "update"]);
  assert.equal((await run("update", checkArgs)).code, 0);
  const checked = (await run("check", checkArgs, { CLAUDE_CODE_SESSION_ID: "next-conversation" })).result;
  assert.equal(checked.status, "current");
  assert.deepEqual(checked.choice, choice);

  const node = join(f.root, "bin", "node");
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  const flags = both(claude, codex, main.url).map(quote).join(" ");
  const dispatch = 'if [[ "$1" == *plugin-version.mjs && "$2" == update-target ]]; then exec ' +
    quote(process.execPath) + ' "$@" ' + flags + '; fi\n';
  writeFileSync(node, readFileSync(node, "utf8").replace("#!/usr/bin/env bash\n", "#!/usr/bin/env bash\n" + dispatch));
  const updated = await startFleet(f, ["remote", "plugin-update"], { HOME: target.home }).exited;
  assert.equal(updated.code, 0, updated.stderr || updated.stdout);
  assert.deepEqual(JSON.parse(updated.stdout).harnesses.map(({ status, version }) => [status, version]),
    [["updated", versions[OWN_PLUGIN]], ["updated", versions[OWN_PLUGIN]]]);
});

test("closes Codex prompt stdin after fleet exact-head wrapping", TIMEOUT, (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const git = (...args) => spawnSync("git", ["-C", f.root, ...args], { encoding: "utf8" });
  assert.equal(git("init", "-q").status, 0);
  assert.equal(git("-c", "user.name=Test", "-c", "user.email=fixture", "commit", "--allow-empty", "-qm", "base").status, 0);
  const codex = join(f.root, "bin", "codex");
  writeFileSync(codex, "#!/bin/sh\ncat\n");
  const result = spawnSync("bash", [FLEET, f.orch, "local", "slot", "quick", "writer", f.root,
    "--expected-head", git("rev-parse", "HEAD").stdout.trim(), codex, "exec", "-mexample", "Review logs"], {
    encoding: "utf8", input: "open input\n",
    env: { ...process.env, SLOT_LOCK_DIR: join(f.root, "slot-locks") },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
});

/** Commit `root` as a repository so a stack lane can name its exact head. */
function committedHead(root) {
  const git = (...args) => spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=fixture.invalid', ...args], { encoding: 'utf8' });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'fixture');
  return git('rev-parse', 'HEAD').stdout.trim();
}

test("heavy-slot completion logs both outcomes and copies remote detached reports once", { timeout: 30_000 }, async t => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(join(f.orch, "config.env"), remoteConfig(f.root));
  const node = join(f.root, "bin", "node");
  const original = readFileSync(node, "utf8");
  writeFileSync(node, original.replace('case "$1" in ', 'case "$1" in *slot-run.mjs|*fleet-run-record.mjs) exec ' +
    JSON.stringify(process.execPath) + ' "$@";; '));
  const cwd = join(f.root, "checkout");
  mkdirSync(cwd);
  const git = args => spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, ...f.bound } });
  assert.equal(git(["init", "-q"]).status, 0);
  assert.equal(git(["-c", "user.name=Fixture", "-c", "user.email=fixture" + "@" + "example.invalid", "commit", "--allow-empty", "-qm", "base"]).status, 0);
  const commit = git(["rev-parse", "HEAD"]).stdout.trim();
  const attached = f.run(["local", "slot", "heavy", "attached", cwd, "bash", "-c", "echo '2 passed'; exit 0"]);
  assert.equal(attached.status, 0, attached.stdout + attached.stderr);
  const detached = f.run(["remote", "slot", "heavy", "detached", cwd, "--detach", "--run-report", "results.txt",
    "bash", "-c", "echo '1 failed'; echo 'full report' > results.txt; exit 1"]);
  assert.equal(detached.status, 0, detached.stdout + detached.stderr);
  const id = detached.stdout.trim().split("\n").at(-1);
  assert.match(id, /^[0-9a-f-]{36}$/);
  const poll = () => f.run(["remote", "slot-status", id]);
  await waitFor(() => poll().stdout.includes('"status":"finished"'));
  assert.equal(poll().status, 0);
  const ledger = readFileSync(join(f.orch, "experiments.md"), "utf8");
  assert.match(ledger, new RegExp(`${commit}.*local.*exit=0, passed=2`));
  assert.match(ledger, new RegExp(`${commit}.*remote.*exit=1, failed=1`));
  assert.equal(ledger.match(/<!-- run:slot-/g)?.length, 1);
  const remoteLine = ledger.split("\n").find(line => line.includes(" | remote | "));
  const [, evidence] = /\[evidence\]\(([^)]+)\)/.exec(remoteLine);
  const report = JSON.parse(readFileSync(join(f.orch, evidence), "utf8"));
  assert.match(report.log, /1 failed/);
  assert.equal(Buffer.from(report.reports[0].content, "base64").toString("utf8"), "full report\n");
});
