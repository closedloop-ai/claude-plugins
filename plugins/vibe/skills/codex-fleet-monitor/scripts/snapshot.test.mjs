import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { writeLoopbackSsh, writeRemoteCodexStub } from '../../fleet-orchestrator/scripts/fleet-test-support.mjs';
import { writeLedgerProcessStub } from '../../vibe/scripts/test-fixtures.mjs';
import { vibeCore } from "../../../shared/vibe-core.mjs";

import { snapshotFixture, SNAPSHOT } from './snapshot-test-fixture.mjs';

const { LoadBasis, loadedSkillEvidence } = await vibeCore("lib/vibe/scripts/loaded-skill.mjs");

const PLUGIN_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const TIMEOUT = { timeout: 60_000 };

function fixture(options) {
  return snapshotFixture({ ...options, inspect(result) {
    assert.equal(result.status, 0, result.stderr);
  } });
}

const { readUsageReadings, usageStatuses } = await import('./usage-state.mjs');

const withoutUsageReadMetadata = (text) => text.replace(/^snapshot-step .*\n/gm, '').replace(/ read=[^\s]+ source=[^\s]+/g, '');

test('a blank gh read keeps the last value for each key, so it is not an event', TIMEOUT, () => {
  const f = fixture();
  const good = f.run('ok');
  assert.match(good, /^open-prs acme\/app 5 7 $/m);
  assert.match(good, /^pr acme\/app#42 OPEN abcdef12 APPROVED MERGEABLE comments=2 reviews=1 inline=3 threads=0 checks=/m);
  assert.equal(withoutUsageReadMetadata(f.run('fail')), withoutUsageReadMetadata(good));
  assert.equal(withoutUsageReadMetadata(f.run('ok')), withoutUsageReadMetadata(good));
});

test('the recovery events log is a snapshot line, so a recovery action wakes the watcher', TIMEOUT, () => {
  const f = fixture();
  const state = join(f.root, 'state');
  mkdirSync(join(state, '.fleet-recovery'), { recursive: true });
  writeFileSync(join(f.work, 'config.env'), `LOCAL_STATE_DIR=${state}\n`);
  writeFileSync(join(f.work, 'sessions.txt'), 'local w1 T1\n');
  writeFileSync(join(f.work, 'prs.txt'), '');
  assert.match(f.run('ok'), /^recovery local 0 -$/m);
  writeFileSync(join(state, '.fleet-recovery', 'events.log'), '2026-01-01T00:00:00.000Z EVENT recovery w1 resumed attempt=1/3 turn=t2\n');
  assert.match(f.run('ok'), /^recovery local 1 recovery w1 resumed attempt=1\/3 turn=t2$/m);
});

test('AC-005 watcher snapshot reports exact stale writer line and clears it after load evidence updates', TIMEOUT, () => {
  const f = fixture();
  const state = join(f.root, 'state');
  mkdirSync(state);
  writeFileSync(join(f.work, 'config.env'), `LOCAL_STATE_DIR=${state}\nCLAUDE_USAGE=0\n`);
  writeFileSync(join(f.work, 'sessions.txt'), 'local w1 T1\n');
  writeFileSync(join(f.work, 'prs.txt'), '');
  const loaded = loadedSkillEvidence('T1', 'codex', PLUGIN_ROOT, 'vibe', LoadBasis.InstalledAtSpawn);
  const actor = { threadId: 'T1', cwd: '/same/worktree', loadedSkill: { ...loaded, version: '1.1.38' } };
  writeFileSync(join(state, 'w1.json'), JSON.stringify(actor));
  const first = f.run('ok');
  assert.ok(first.split('\n').includes(`SKILL-STALE w1 1.1.38 -> ${loaded.version}`), first);
  writeFileSync(join(state, 'w1.json'), JSON.stringify({ ...actor, loadedSkill: loaded }));
  assert.doesNotMatch(f.run('ok'), /SKILL-STALE/);
  writeFileSync(join(state, 'w1.json'), JSON.stringify({ ...actor, loadedSkill: { ...actor.loadedSkill, actorId: 'other' } }));
  assert.doesNotMatch(f.run('ok'), /SKILL-STALE/, 'wrong-actor evidence is never attributed to this writer');
});

test("the watcher reports a Claude writer's finished, failed or interrupted turn as it does a Codex writer's, also through the Codex thread it took over", TIMEOUT, () => {
  const f = fixture();
  const state = join(f.root, 'state');
  const turns = join(state, 'w1.claude', 'turns');
  mkdirSync(turns, { recursive: true });
  writeFileSync(join(f.work, 'config.env'), `LOCAL_STATE_DIR=${state}\nCLAUDE_USAGE=0\n`);
  writeFileSync(join(f.work, 'prs.txt'), '');
  writeFileSync(join(state, 'w1.json'), JSON.stringify({ runtime: 'claude', threadId: 'c1', cwd: '/w', turns: [],
    takeover: { fromRuntime: 'codex', fromThreadId: 'T1', archived: 'a', at: 't' } }));
  const turn = (index, events, exit) => {
    const base = join(turns, `${1_700_000_000_000 + index}-t${index}`);
    writeFileSync(`${base}.jsonl`, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
    writeFileSync(`${base}.exit.json`, JSON.stringify(exit));
  };
  const said = (text) => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  turn(1, [said('Pushed the fix. Should I open the PR?'), { type: 'result', subtype: 'success', is_error: false, result: 'Pushed the fix. Should I open the PR?' }], { exitCode: 0, status: 'exited' });
  for (const line of ['local w1\n', 'local w1 T1\n']) {
    writeFileSync(join(f.work, 'sessions.txt'), line);
    assert.match(f.run('ok'), /^session local w1 IDLE NEEDS-REPLY "Pushed the fix\. Should I open the PR\?"$/m, line);
  }
  turn(2, [{ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } }, { type: 'result', subtype: 'error_during_execution', is_error: true }], { exitCode: 1, status: 'failed' });
  assert.match(f.run('ok'), /^session local w1 FAILED\(LIMIT\)$/m);
  turn(3, [said('Reading the code.')], { status: 'interrupted' });
  assert.match(f.run('ok'), /^session local w1 STOPPED\(interrupted\)$/m);
});

test('AC-005 remote watcher ships its checker imports and compares the owning host installation', TIMEOUT, () => {
  const f = fixture();
  const state = join(f.root, 'remote');
  mkdirSync(state);
  writeLoopbackSsh(join(f.root, 'bin'), join(f.root, 'ssh-args'));
  writeRemoteCodexStub(join(f.root, 'bin'), PLUGIN_ROOT);
  writeFileSync(join(f.work, 'config.env'), `REMOTE_HOST=loopback\nREMOTE_STATE_DIR=${state}\nREMOTE_SHELL="bash -c"\nCLAUDE_USAGE=0\n`);
  writeFileSync(join(f.work, 'sessions.txt'), 'remote w1 T1\n');
  writeFileSync(join(f.work, 'prs.txt'), '');
  const loaded = loadedSkillEvidence('T1', 'codex', PLUGIN_ROOT, 'vibe', LoadBasis.InstalledAtSpawn);
  writeFileSync(join(state, 'w1.json'), JSON.stringify({ threadId: 'T1', cwd: '/remote/worktree', loadedSkill: { ...loaded, version: '1.1.38' } }));
  const output = f.run('ok');
  assert.ok(output.split('\n').includes(`SKILL-STALE w1 1.1.38 -> ${loaded.version}`), output);
  assert.ok(existsSync(join(state, '.fleet-monitor/plugins/vibe/lib/vibe/scripts/loaded-skill.mjs')));
  assert.doesNotMatch(output, /^(?:PATH|HOME|SHELL)=/m, 'a remote env wrapper must execute a command, never print the environment');
});

test('GR-002 idle remote usage ships no freshness dependency bytes', TIMEOUT, () => {
  const f = fixture();
  const state = join(f.root, 'remote'); mkdirSync(state);
  const archive = join(f.root, 'idle.tar');
  writeLoopbackSsh(join(f.root, 'bin'), join(f.root, 'ssh-args'), { archive });
  writeFileSync(join(f.work, 'config.env'), `REMOTE_HOST=loopback\nREMOTE_STATE_DIR=${state}\nREMOTE_SHELL="bash -c"\nCLAUDE_USAGE=0\n`);
  writeFileSync(join(f.work, 'sessions.txt'), ''); writeFileSync(join(f.work, 'prs.txt'), '');
  f.run('ok');
  const entries = execFileSync('tar', ['-tf', archive], { encoding: 'utf8', timeout: 5000 }).trim().split('\n');
  // The usage scripts and what they load, from vibe alone laid out as a checkout; no freshness checker.
  assert.deepEqual(entries, [
    'plugins/vibe/.claude-plugin/plugin.json', 'plugins/vibe/.codex-plugin/plugin.json',
    // liveness.mjs reads a Claude writer's turns itself (ISS-15852), with the process identity of its runner.
    'plugins/vibe/lib/codex-fleet-monitor/scripts/claude-turns.mjs',
    'plugins/vibe/lib/codex-fleet-monitor/scripts/liveness.mjs', 'plugins/vibe/lib/codex-fleet-monitor/scripts/work-dir.mjs',
    // work-dir.mjs resolves a chat's bound program (ISS-14028).
    'plugins/vibe/lib/fleet-orchestrator/scripts/chat-binding.mjs', 'plugins/vibe/lib/vibe/scripts/captured-json.mjs', 'plugins/vibe/lib/vibe/scripts/harness-identity.mjs',
    'plugins/vibe/shared/plugin-roots.mjs', 'plugins/vibe/shared/process-identity.mjs', 'plugins/vibe/shared/vibe-core.mjs',
    'plugins/vibe/skills/codex-fleet-monitor/scripts/liveness.mjs', 'plugins/vibe/skills/codex-fleet-monitor/scripts/ratelimit.mjs',
    'plugins/vibe/skills/codex-fleet-monitor/scripts/recover.mjs', 'plugins/vibe/skills/codex-fleet-monitor/scripts/usage-state.mjs',
    'plugins/vibe/skills/codex-fleet-monitor/scripts/work-dir.mjs', 'plugins/vibe/skills/vibe/scripts/question-wait-policy.mjs',
  ]);
  for (const checker of ['skill-freshness.mjs', 'loaded-skill.mjs', 'plugin-script-references.mjs']) {
    assert.ok(!entries.some((entry) => entry.endsWith(`/${checker}`)), checker);
  }
  const baseline = execFileSync('tar', ['-C', fileURLToPath(new URL('../../../..', import.meta.url)), '-cf', '-',
    ...entries.map((entry) => entry.slice('plugins/'.length))], { timeout: 5000, env: { ...process.env, COPYFILE_DISABLE: '1' } });
  assert.equal(readFileSync(archive).byteLength, baseline.byteLength, 'zero idle transfer bytes beyond those files');
});

/** A work dir with one local session and no PRs; its heartbeat file and supervisor lock are the fixture's to write. */
function supervised() {
  const f = fixture();
  const state = join(f.root, 'state');
  mkdirSync(join(state, '.fleet-recovery'), { recursive: true });
  writeFileSync(join(f.work, 'config.env'), `LOCAL_STATE_DIR=${state}\n`);
  writeFileSync(join(f.work, 'sessions.txt'), 'local w1 T1\n');
  writeFileSync(join(f.work, 'prs.txt'), '');
  const heartbeat = (ageSeconds, rssMb = 50) => writeFileSync(join(state, '.fleet-recovery', 'heartbeat.json'), JSON.stringify({
    at: new Date(Date.now() - ageSeconds * 1000).toISOString(), pid: 1, intervalSeconds: 60, passes: 3, lastPassMs: 40, lastError: null, rssBytes: rssMb * 1024 * 1024,
  }));
  return { ...f, heartbeat, lock: () => writeFileSync(join(f.root, 'supervisor.lock'), `${process.pid}\n`) };
}

test('the supervisor heartbeat is a snapshot line: ok, STALE past 3 intervals, RSS-HIGH over the cap', TIMEOUT, () => {
  const f = supervised();
  assert.doesNotMatch(f.run('ok'), /^supervisor /m, 'no supervisor, no line');
  f.heartbeat(30);
  assert.match(f.run('ok'), /^supervisor local ok$/m);
  f.heartbeat(181);
  assert.match(f.run('ok'), /^supervisor local STALE\(>180s\)$/m);
  f.heartbeat(30, 400);
  assert.match(f.run('ok'), /^supervisor local RSS-HIGH\(>300MB\)$/m);
  f.heartbeat(500, 400);
  assert.match(f.run('ok'), /^supervisor local STALE\(>180s\),RSS-HIGH\(>300MB\)$/m);
});

test('a supervisor lock with no heartbeat is MISSING', TIMEOUT, () => {
  const f = supervised();
  f.lock();
  assert.match(f.run('ok'), /^supervisor local MISSING$/m);
});

test('state files of a PR that left prs.txt are removed; those of a watched PR stay', TIMEOUT, () => {
  const f = fixture();
  writeFileSync(join(f.work, 'prs.txt'), 'acme/app 42\n');
  f.run('ok');
  // PR 8 is neither in prs.txt nor open in a watched repo (the fake lists 5 and 7, which are now watched).
  const gone = ['keep-st-acme_app-8.txt', 'keep-c-acme_app-8.txt', 'keep-ck-acme_app-8.txt', 'merge-acme_app-8.txt', 'checks-acme_app-8.txt', 'keep-st-other_repo-42.txt'];
  for (const name of gone) writeFileSync(join(f.work, name), 'x\n');
  f.run('ok');
  for (const name of gone) assert.equal(existsSync(join(f.work, name)), false, `${name} is pruned`);
  for (const name of ['keep-st-acme_app-42.txt', 'keep-ck-acme_app-42.txt', 'merge-acme_app-42.txt', 'checks-acme_app-42.txt', 'keep-open-acme_app.txt']) {
    assert.equal(existsSync(join(f.work, name)), true, `${name} stays`);
  }
});

// Check the action in place and return the rest of that same PR status line for the status assertions.
function checkAndStripThreadResolutionAction(snapshot) {
  const match = snapshot.match(
    /^(pr [^\r\n]+ BLOCKED\(unresolved threads\)) ACTION\(verify replies and resolve eligible threads\)( STALE-PR\([^\r\n]+\))?$/m,
  );
  assert.ok(match, 'the blocked PR tells the writer to verify replies and resolve eligible threads');
  return match[1] + (match[2] ?? '');
}

test('an approved PR with unresolved review threads is BLOCKED, apart from its reviews and checks', TIMEOUT, () => {
  const f = fixture();
  writeFileSync(join(f.root, 'threads'), '2\n');
  const snapshot = f.run('ok');
  const blocked = checkAndStripThreadResolutionAction(snapshot);
  assert.match(blocked, /^pr acme\/app#42 OPEN abcdef12 APPROVED MERGEABLE comments=2 reviews=1 inline=3 threads=2 checks=.*pass.* BLOCKED\(unresolved threads\)$/m);
  assert.equal(withoutUsageReadMetadata(f.run('fail')), withoutUsageReadMetadata(snapshot), 'a failed read keeps the block');
  writeFileSync(join(f.root, 'threads'), '0\n');
  const clear = f.run('ok');
  assert.match(clear, /^pr acme\/app#42 .* threads=0 checks=/m);
  assert.doesNotMatch(clear, /BLOCKED|ACTION\(verify replies and resolve eligible threads\)/);
});

test('an open PR needing its writer with no push for 45 minutes is STALE-PR, however busy the writer looks (#9123)', TIMEOUT, () => {
  const { root, run } = fixture();
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  writeFileSync(join(root, 'threads'), '5\n');
  writeFileSync(join(root, 'push'), `false ${ago(46)}\n`);
  const f = { run: (mode) => checkAndStripThreadResolutionAction(run(mode)) };
  assert.match(f.run('ok'), /^pr acme\/app#42 .* threads=5 .*BLOCKED\(unresolved threads\) STALE-PR\(no push for 2700s\+\)$/m);
  writeFileSync(join(root, 'push'), `false ${ago(30)}\n`);
  assert.doesNotMatch(run('ok'), /STALE-PR/, 'a push within 45 minutes is fresh');
  writeFileSync(join(root, 'threads'), '0\n');
  writeFileSync(join(root, 'push'), `false ${ago(300)}\n`);
  assert.doesNotMatch(run('ok'), /STALE-PR/, 'an old PR with nothing for its writer to do is not stale');
  writeFileSync(join(root, 'push'), `true ${ago(60)}\n`);
  assert.match(run('ok'), /STALE-PR/, 'a draft needs its writer');
  writeFileSync(join(root, 'push'), `false ${ago(60)}\n`);
  writeFileSync(join(root, 'view'), 'OPEN abcdef12 APPROVED CONFLICTING\n');
  assert.match(run('ok'), /STALE-PR/, 'a conflict needs its writer');
});

test('the Claude usage line reads claude -p /usage on the Codex bands, at most once per CLAUDE_USAGE_SECONDS', TIMEOUT, () => {
  const f = fixture();
  const config = join(f.work, 'config.env');
  writeFileSync(config, readFileSync(config, 'utf8') + 'CLAUDE_USAGE_TIMEOUT_SECONDS=3\n');
  writeFileSync(join(f.root, 'bin', 'claude'), `#!/bin/sh\n[ "$CLAUDE_USAGE_TIMEOUT_SECONDS" = 3 ] || exit 1\ncat "${f.root}/claude-usage"\n`);
  writeFileSync(join(f.root, 'claude-usage'), 'Current session: 51% used \u00b7 resets Oct 22 at 12:39pm (America/Chicago)\nCurrent week (all models): 69% used \u00b7 resets Oct 27 at 9am (America/Chicago)\n');
  assert.match(f.run('ok'), /^claude-usage local session=under80% week=under80% read=\S+ source=snapshot$/m);
  writeFileSync(join(f.root, 'claude-usage'), 'Current session: 91% used \u00b7 resets Oct 22 at 12:39pm (America/Chicago)\nCurrent week (all models): 69% used\n');
  assert.match(f.run('ok'), /^claude-usage local session=under80%/m, 'the cached line holds within the interval');
});

test('the watch set adds open PRs on any branch prefix and drops a merged PR after reporting it once (silent writer on fix/ PRs)', TIMEOUT, () => {
  const f = fixture();
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  writeFileSync(join(f.work, 'prs.txt'), 'acme/app 42\nacme/app 9116 writer-9098\n');
  writeFileSync(join(f.root, 'view-42'), 'MERGED abcdef12 APPROVED UNKNOWN\n');
  writeFileSync(join(f.root, 'view-9116'), 'OPEN abcdef12 REVIEW_REQUIRED CONFLICTING\n');
  writeFileSync(join(f.root, 'mine'), '9149\n');
  writeFileSync(join(f.root, 'threads'), '1\n');
  writeFileSync(join(f.root, 'push-9149'), `false ${ago(100)}\n`);
  writeFileSync(join(f.root, 'push-9116'), `false ${ago(100)}\n`);
  const first = f.run('ok');
  assert.match(first, /^pr acme\/app#9149 OPEN .*STALE-PR\(no push for 2700s\+\)$/m, 'a fix/ PR nobody listed is watched and stale');
  assert.match(first, /^pr acme\/app#9116 .*STALE-PR\(no push for 2700s\+ owner=writer-9098\)$/m, 'the stale line names its writer');
  assert.match(first, /^pr acme\/app#42 MERGED /m, 'a merged PR is reported once');
  const watched = readFileSync(join(f.work, 'prs.txt'), 'utf8');
  assert.doesNotMatch(watched, /^acme\/app 42$/m);
  assert.match(watched, /^acme\/app 9149$/m);
  assert.match(watched, /^acme\/app 9116 writer-9098$/m);
  assert.doesNotMatch(f.run('ok'), /#42 /, 'and then it leaves the watch set');
});

test('a PR another chat owns is never added or reported: prs-ignore.txt, or another program in the same fleet home (#9058)', TIMEOUT, () => {
  const f = fixture();
  const ago = new Date(Date.now() - 100 * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  writeFileSync(join(f.work, 'prs.txt'), 'acme/app 9058 their-writer\n');
  writeFileSync(join(f.root, 'view-9058'), 'OPEN abcdef12 REVIEW_REQUIRED CONFLICTING\n');
  writeFileSync(join(f.root, 'push-9058'), `false ${ago}\n`);
  writeFileSync(join(f.root, 'mine'), '9058\n9149\n');
  writeFileSync(join(f.work, 'prs-ignore.txt'), 'acme/app 9058\n');
  const out = f.run('ok');
  assert.doesNotMatch(out, /#9058 /, 'an ignored PR is never reported, so never STALE-PR, even when listed by hand');
  const watched = readFileSync(join(f.work, 'prs.txt'), 'utf8');
  assert.doesNotMatch(watched, /^acme\/app 9058$/m);
  assert.match(watched, /^acme\/app 9149$/m);
  const home = join(f.root, 'home');
  mkdirSync(join(home, 'programs', 'other'), { recursive: true });
  mkdirSync(join(home, 'programs', 'mine'));
  writeFileSync(join(home, 'current'), 'mine\n');
  writeFileSync(join(home, 'programs', 'mine', 'config.env'), 'WATCH_NEW_PR_REPOS="acme/app"\n');
  writeFileSync(join(home, 'programs', 'other', 'prs.txt'), 'acme/app 9149 their-writer\n');
  writeFileSync(join(f.root, 'gh-mode'), 'ok');
  const result = spawnSync('zsh', [SNAPSHOT, home], { env: { ...process.env, FAKE_ROOT: f.root, PATH: `${join(f.root, 'bin')}:${process.env.PATH}`, FLEET_SUPERVISOR_LOCK: join(f.root, 'supervisor.lock') }, encoding: 'utf8', timeout: 50_000 });
  assert.equal(result.status, 0, result.stderr);
  const mine = readFileSync(join(home, 'programs', 'mine', 'prs.txt'), 'utf8');
  assert.doesNotMatch(mine, /^acme\/app 9149$/m, 'the other program owns it');
  assert.match(mine, /^acme\/app 9058$/m);
});

test('board lines are snapshot lines: a scope change the writer has not acknowledged wakes the watcher (2026-10-26)', TIMEOUT, (t) => {
  const f = fixture({ fleetHome: true });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  // Use a generic work item and a deterministic process witness for the board ledger lock.
  Object.assign(f.env, { CLAUDE_CODE_SESSION_ID: '', CODEX_THREAD_ID: '' });
  writeLedgerProcessStub(f.bin);
  assert.doesNotMatch(f.run('ok'), /^board /m, 'no board, no board lines');
  const board = fileURLToPath(new URL('../../fleet-orchestrator/scripts/board.mjs', import.meta.url));
  const tree = join(f.root, 'tree');
  mkdirSync(tree);
  const git = (...args) => {
    const run = spawnSync('git', ['-C', tree, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  git('init', '--quiet');
  git('commit', '--quiet', '--allow-empty', '-m', 'base');
  git('branch', 'pushed');
  git('branch', '--set-upstream-to=pushed');
  const boardRun = (...args) => {
    const run = spawnSync(process.execPath, [board, f.work, ...args], { encoding: 'utf8', env: f.env });
    assert.equal(run.status, 0, `board ${args[0]}: ${run.stderr || run.stdout}`);
  };
  writeFileSync(join(f.root, 'placement.json'), JSON.stringify({ codeOnly: false, needsRunningApp: true, localEvidence: [] }));
  boardRun('placement', '#1', '--evidence', join(f.root, 'placement.json'));
  boardRun('writer', 'w1', '--tickets', '#1', '--worktree', tree);
  writeFileSync(join(f.work, 'plugin-version.json'), JSON.stringify({
    status: 'current',
    loadedSkill: loadedSkillEvidence('snapshot-orchestrator', 'claude', PLUGIN_ROOT, 'fleet-orchestrator', LoadBasis.HookObserved),
  }));
  boardRun('deliver', 'item-4', '--kind', 'scope', '--to', 'w1', '--text', 'match legacy Archived Projects');
  boardRun('told', 'item-4', 'w1', '--now', new Date(Date.now() - 20 * 60_000).toISOString());
  assert.match(f.run('ok'), /^board UNACKED-SCOPE item-4 w1$/m);
  boardRun('ack', 'w1', '--id', 'item-4');
  assert.doesNotMatch(f.run('ok'), /^board /m);
  git('commit', '--quiet', '--allow-empty', '-m', 'undeclared grader tweak');
  assert.match(f.run('ok'), /^board UNREADY-COMMIT w1 /m);
  boardRun('writer', 'w1', '--ready', git('rev-parse', 'HEAD'));
  assert.doesNotMatch(f.run('ok'), /^board /m);
});

test('AC-7 AC-8: each machine prints one docker-disk line: UNREADABLE on a failed probe, ok at 80,000,000,000 free bytes, LOW under it', TIMEOUT, () => {
  const f = fixture();
  const remote = join(f.root, 'remote');
  const dockerRoot = join(f.root, 'docker-root-dir');
  mkdirSync(remote);
  mkdirSync(dockerRoot);
  writeLoopbackSsh(join(f.root, 'bin'), join(f.root, 'ssh-args'));
  writeRemoteCodexStub(join(f.root, 'bin'), PLUGIN_ROOT);
  // df answers in 1024-byte blocks, as docker-disk-admission.mjs reads it.
  writeFileSync(join(f.root, 'bin', 'df'), '#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\necho "/dev/x 1 1 $(cat "$FAKE_ROOT/df-available") 1% /"\n', { mode: 0o755 });
  writeFileSync(join(f.work, 'config.env'), `REMOTE_HOST=loopback\nREMOTE_STATE_DIR=${remote}\nREMOTE_SHELL="bash -c"\nCLAUDE_USAGE=0\n`);
  writeFileSync(join(f.work, 'prs.txt'), '');
  const disk = (output) => output.split('\n').filter((line) => line.startsWith('docker-disk '));
  assert.deepEqual(disk(f.run('ok')), [
    'docker-disk local UNREADABLE(docker probe is unreadable: no daemon)',
    'docker-disk remote UNREADABLE(docker probe is unreadable: no daemon)',
  ]);
  writeFileSync(join(f.root, 'docker-root'), `${dockerRoot}\n`);
  writeFileSync(join(f.root, 'df-available'), '78125000');
  assert.deepEqual(disk(f.run('ok')), ['docker-disk local ok free=80000000000', 'docker-disk remote ok free=80000000000']);
  writeFileSync(join(f.root, 'df-available'), '78124999');
  assert.deepEqual(disk(f.run('ok')), [
    'docker-disk local LOW free=79999998976 threshold=80000000000',
    'docker-disk remote LOW free=79999998976 threshold=80000000000',
  ]);
});

test('ISS-15852 each configured machine reports its own Claude usage, and a failed remote read is recorded here', TIMEOUT, () => {
  const f = fixture();
  const remote = join(f.root, 'remote');
  mkdirSync(remote);
  writeLoopbackSsh(join(f.root, 'bin'), join(f.root, 'ssh-args'));
  writeFileSync(join(f.work, 'config.env'), `REMOTE_HOST=loopback\nREMOTE_STATE_DIR=${remote}\nREMOTE_SHELL="bash -c"\n`);
  writeFileSync(join(f.work, 'prs.txt'), '');
  writeFileSync(join(f.root, 'claude-usage'), 'Current session: 51% used · resets Oct 22 at 12:39pm (America/Chicago)\nCurrent week (all models): 69% used · resets Oct 27 at 9am (America/Chicago)\n');
  const output = f.run('ok');
  assert.match(output, /^claude-usage local session=under80% week=under80% read=\S+ source=snapshot$/m);
  assert.match(output, /^claude-usage remote session=under80% week=under80% read=\S+ source=snapshot$/m);
  const claude = (machine) => usageStatuses(readUsageReadings(f.work)).find((row) => row.runtime === 'claude' && row.machine === machine);
  assert.equal(claude('remote').status, 'ok');
  // The remote host's Claude stops answering once its cached reading is gone: this program records the failure.
  rmSync(join(f.root, 'claude-usage'));
  rmSync(join(remote, 'claude-usage.txt'));
  const failed = f.run('ok');
  assert.match(failed, /^claude-usage remote session=under80% week=under80% read=\S+ source=snapshot failed=\S+$/m);
  assert.equal(claude('remote').status, 'readfail');
  assert.equal(claude('local').status, 'ok', 'the local reading is still cached');
});

test("a bounded remote timeout names its probe and later probes still run", TIMEOUT, () => {
  const f = fixture();
  const state = join(f.root, "remote");
  mkdirSync(state);
  const ssh = join(f.root, "bin", "ssh");
  writeFileSync(ssh, "#!/bin/sh\ncat >/dev/null\nexit 124\n", { mode: 0o755 });
  writeFileSync(join(f.work, "config.env"), `REMOTE_HOST=loopback\nREMOTE_STATE_DIR=${state}\nCLAUDE_USAGE=0\n`);
  const output = f.run("ok");
  assert.match(output, /^snapshot-step remote-hook-approval .* TIMED-OUT$/m);
  assert.match(output, /^snapshot-step remote-docker-disk .* TIMED-OUT$/m);
  assert.match(output, /^snapshot-step local-codex-usage .* exit=0$/m);
});
