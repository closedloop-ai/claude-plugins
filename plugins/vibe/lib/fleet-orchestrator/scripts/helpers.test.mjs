import assert from 'node:assert/strict';
import { reviewBrief } from '../../handoff/scripts/review-context-test-support.mjs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { historyOrigin } from '../../../../vibe/skills/fleet-orchestrator/scripts/history-origin.mjs';
import { captureOwnedDockerResources, removeOwnedDockerResources } from '../../vibe/scripts/owned-docker.mjs';
import { sourceIdentity } from '../../vibe/scripts/tested-head.mjs';
import { evidenceFingerprint } from '../../handoff/scripts/handoff-evidence.mjs';
import { LoadBasis, loadedSkillEvidence } from '../../vibe/scripts/loaded-skill.mjs';
import { completionEventProblem, endProcesses, finalMarker, isAlive, orphans, parsePids, pendingE2eCleanups, pendingRecordedProcess, readIdentity,
  reconcileTerminalHelpers, stopCandidates } from './helpers.mjs';
import { captureScratchLease, reconcileExpiredScratchHelpers, renewScratchLease, sweepScratchHelpers } from './scratch-cleanup.mjs';
import { vibeRoot } from '../../../shared/vibe-install.mjs';
import "../../vibe/scripts/test-slot-isolation.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = vibeRoot();
const actorLoad = (actor = 'test') => loadedSkillEvidence(actor, 'claude', PLUGIN_ROOT, 'fleet-orchestrator', LoadBasis.HookObserved);
const run = (args) => {
  const [dir, action] = args;
  const isolated = action === 'status' && !args.includes('--e2e-lock-dir')
    ? [...args, '--e2e-lock-dir', path.join(dir, 'test-e2e-stack')] : args;
  return spawnSync(process.execPath, [path.join(HERE, 'helpers.mjs'), ...isolated], { encoding: 'utf8' });
};
const tempDir = (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-helpers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'plugin-version.json'), JSON.stringify({ status: 'current', runtime: 'claude', checkedAt: 'now', loadedSkill: actorLoad(), harnesses: [] }));
  return dir;
};
/** A pid this test started; anything else (empty output parses as 0) fails the test before any signal. */
const ownedPid = (text) => {
  const pid = Number(String(text).trim());
  assert.ok(Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid && pid !== process.ppid, `not a pid this test started: ${text}`);
  return pid;
};
/** Signals one owned pid, never its group. */
const killOwned = (pid) => {
  if (!(pid > 1) || pid === process.pid) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
};
/**
 * A background process the test owns, started through a shell that exits at
 * once, so its parent is not this test (a dead direct child would stay a
 * zombie while spawnSync blocks the loop). Killed in t.after if left running.
 */
const child = (t, command, args) => {
  const quoted = [command, ...args].map((word) => `'${word.replace(/'/g, "'\\''")}'`).join(' ');
  const pid = ownedPid(spawnSync('sh', ['-c', `${quoted} >/dev/null 2>&1 & echo $!`], { encoding: 'utf8' }).stdout);
  t.after(() => killOwned(pid));
  return pid;
};
/**
 * A detached shell that leads its own process group and waits on a `sleep`
 * in that group, started through a node process that exits at once.
 */
const groupLeader = async (t, dir) => {
  const memberFile = path.join(dir, 'member.pid');
  const script = `const c = require('node:child_process').spawn('sh', ['-c', 'sleep 60 & echo $! > "$0"; wait', ${JSON.stringify(memberFile)}], { detached: true, stdio: 'ignore' }); c.unref(); process.stdout.write(String(c.pid));`;
  const leader = ownedPid(spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' }).stdout);
  t.after(() => killOwned(leader));
  for (let i = 0; i < 100 && !existsSync(memberFile); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  const member = ownedPid(readFileSync(memberFile, 'utf8'));
  t.after(() => killOwned(member));
  return { leader, member };
};
/**
 * A fake process table for endProcesses, so its decisions are checked without
 * one real signal. Pids sit above every real pid_max, in case one leaks.
 */
const fakeTable = (processes) => {
  const table = new Map(processes.map((entry) => [entry.pid, { identity: `id-${entry.pid}`, ...entry }]));
  const calls = [];
  const fail = (code) => Object.assign(new Error(code), { code });
  const kill = (target, signal) => {
    calls.push([target, signal]);
    if (target < 0) {
      const members = [...table.values()].filter((entry) => entry.pgid === -target && entry.state === 'alive');
      if (members.length === 0) throw fail('ESRCH');
      for (const entry of members) entry.state = 'gone';
      return;
    }
    const entry = table.get(target);
    if (!entry || entry.state === 'gone') throw fail('ESRCH');
    if (entry.state === 'foreign') throw fail('EPERM');
    if (signal === 'SIGTERM' && entry.reusedOnTerm) {
      // The process exits on SIGTERM and the system hands its pid to another of the user's apps.
      entry.identity = entry.reusedOnTerm;
      return;
    }
    if (signal !== 0) entry.state = 'gone';
  };
  const groupOf = (pid) => table.get(pid)?.pgid ?? null;
  const identityOf = (pid) => {
    const entry = table.get(pid);
    return entry && entry.state !== 'gone' ? entry.identity : null;
  };
  const sent = () => calls.filter(([, signal]) => signal !== 0);
  const state = (pid) => table.get(pid)?.state;
  return { kill, groupOf, identityOf, calls, sent, state };
};
/** A target as `stopped` builds it from the ledger, with the identity recorded at `pid` time. */
const recorded = (pid, group, identity = `id-${pid}`) => ({ pid, group, identity });
const FAKE = 2_147_480_000;

const pageCompletion = { sessionId: 'session-1', turnId: 'turn-1' };

function threadReadPage(id, turns) {
  return { thread: { id, turns, title: 'Braces }{ and a quoted "title" with a backslash \\' }, readState: {} };
}

test('AC-10 R20: two thread/read pages in NDJSON or concatenated JSON confirm the matching turn', () => {
  const first = threadReadPage(pageCompletion.sessionId, []);
  const last = threadReadPage(pageCompletion.sessionId, [{ id: pageCompletion.turnId, status: 'completed' }]);
  for (const separator of ['\n', '', '\r\n \t']) {
    const stream = JSON.stringify(first) + separator + JSON.stringify(last, null, separator ? 0 : 2);
    assert.equal(completionEventProblem(stream, pageCompletion), null);
  }
});

test('a summary with no turns field also precedes a complete thread/read page', () => {
  const summary = { thread: { id: pageCompletion.sessionId }, readState: {} };
  const full = { thread: { id: pageCompletion.sessionId, turns: [{ id: pageCompletion.turnId, status: 'completed' }] }, readState: {} };
  assert.equal(completionEventProblem(JSON.stringify(summary) + JSON.stringify(full), pageCompletion), null);
  assert.match(completionEventProblem(JSON.stringify(summary), pageCompletion), /did not confirm/);
});

test('AC-10 R21: trailing text and truncated thread/read pages give a completion-evidence error', () => {
  const valid = JSON.stringify(threadReadPage(pageCompletion.sessionId, [{ id: pageCompletion.turnId, status: 'completed' }]));
  for (const suffix of ['\nproxy closed', '{"thread":', '{}junk', '{"bad",false}']) {
    assert.match(completionEventProblem(valid + suffix, pageCompletion), /invalid App Server thread\/read completion evidence/);
  }
});

test('AC-10 R22: unrelated threads and incomplete turns cannot establish paged completion', () => {
  const completed = { id: pageCompletion.turnId, status: 'completed' };
  const correct = threadReadPage(pageCompletion.sessionId, [completed]);
  const forged = threadReadPage('another-thread', [completed]);
  const incomplete = threadReadPage(pageCompletion.sessionId, [{ ...completed, status: 'inProgress' }]);
  for (const pages of [[correct, forged], [forged, correct], [correct, incomplete], [incomplete],
    [threadReadPage(pageCompletion.sessionId, [{ ...completed, id: 'other-turn' }])]]) {
    assert.match(completionEventProblem(pages.map(page => JSON.stringify(page)).join('\n'), pageCompletion), /did not confirm/);
  }
});

test('idle notice cannot accept or stop a reviewer without its source-bound FINAL deliverable', (t) => {
  const dir = tempDir(t);
  const help = run([dir]);
  assert.equal(help.status, 2);
  assert.match(help.stderr, /--kind reviewer\|verifier\|critic.*--agent-definition.*--capabilities/);
  const worktree = path.join(dir, 'source');
  mkdirSync(worktree);
  execFileSync('git', ['init', '-q', '-b', 'review', worktree]);
  writeFileSync(path.join(worktree, 'app.txt'), 'source\n');
  execFileSync('git', ['-C', worktree, 'add', '.']);
  execFileSync('git', ['-C', worktree, '-c', 'user.email=fixture.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'base']);
  const capabilities = path.join(dir, 'capabilities.json');
  writeFileSync(capabilities, '[]\n');
  const definition = path.join(dir, 'reviewer.md');
  writeFileSync(definition, '---\nname: reviewer\n---\n');
  const brief = path.join(dir, 'review.md');
  writeFileSync(brief, 'Review the current diff.\n');
  assert.notEqual(run([dir, 'start', 'missing', '--kind', 'reviewer', '--worktree', worktree]).status, 0, 'reviewer needs a brief');
  writeFileSync(brief, reviewBrief(dir, 'Run handoff/scripts/qa-merge-order.mjs.'));
  assert.notEqual(run([dir, 'start', 'missing-script', '--kind', 'reviewer', '--brief', brief, '--worktree', worktree,
    '--worker-id', 'native-reviewer-missing', '--role', 'reviewer', '--agent-definition', definition, '--capabilities', capabilities]).status, 0,
  'Claude helper launch refuses a deleted installed plugin script');
  writeFileSync(brief, reviewBrief(dir, 'Review the current diff.'));
  assert.equal(run([dir, 'start', 'reviewer', '--kind', 'reviewer', '--brief', brief, '--worktree', worktree,
    '--worker-id', 'native-reviewer-1', '--role', 'reviewer', '--agent-definition', definition, '--capabilities', capabilities]).status, 0);
  assert.notEqual(run([dir, 'accepted', 'reviewer']).status, 0, 'idle is not a final report');
  assert.notEqual(run([dir, 'stopped', 'reviewer']).status, 0, 'a working reviewer cannot be stopped');
  const helper = JSON.parse(readFileSync(path.join(dir, 'helpers.json'), 'utf8')).reviewer;
  // PR #371 review: spawn-time evidence is labeled as such and names the helper's real runtime.
  assert.deepEqual([helper.loadedSkill.runtime, helper.loadedSkill.basis], ['claude', 'installed-at-spawn']);
  assert.equal(run([dir, 'start', 'codex-reviewer', '--kind', 'reviewer', '--runtime', 'codex', '--brief', brief, '--worktree', worktree,
    '--worker-id', 'codex-thread-1', '--role', 'reviewer', '--agent-definition', definition, '--capabilities', capabilities]).status, 0);
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'helpers.json'), 'utf8'))['codex-reviewer'].loadedSkill.runtime, 'codex');
  assert.notEqual(run([dir, 'start', 'bad-runtime', '--kind', 'reviewer', '--runtime', 'gemini', '--brief', brief, '--worktree', worktree,
    '--worker-id', 'other-thread', '--role', 'reviewer', '--agent-definition', definition, '--capabilities', capabilities]).status, 0);
  const token = helper.finalToken;
  const deliverable = path.join(dir, 'review-final.md');
  writeFileSync(deliverable, 'verified findings\n');
  const report = path.join(dir, 'review-report.json');
  const final = { helper: 'reviewer', token, status: 'FINAL', workerId: 'native-reviewer-1', source: sourceIdentity(worktree),
    completion: { sessionId: 'session-1', turnId: 'turn-1' }, deliverable: evidenceFingerprint(deliverable) };
  writeFileSync(report, JSON.stringify(final));
  assert.notEqual(run([dir, 'accepted', 'reviewer', '--report', report]).status, 0, 'hand-written FINAL wrapper around partial work is refused');
  writeFileSync(report, JSON.stringify({ ...final, status: 'IDLE' }));
  assert.notEqual(run([dir, 'accepted', 'reviewer', '--report', report]).status, 0, 'turn end is not final');
  const finalReport = path.join(dir, 'helper-produced-final.json');
  assert.notEqual(run([dir, 'final', 'reviewer', '--deliverable', deliverable, '--session-id', 'session-1', '--turn-id', 'turn-1', '--out', finalReport]).status, 0, 'partial deliverable has no FINAL marker');
  writeFileSync(deliverable, `verified findings\n${finalMarker(helper, final.completion)}\n`);
  final.deliverable = evidenceFingerprint(deliverable);
  assert.notEqual(run([dir, 'final', 'reviewer', '--deliverable', deliverable, '--session-id', 'invented', '--turn-id', 'turn-1', '--out', finalReport]).status, 0, 'invented completion identity cannot match helper marker');
  writeFileSync(path.join(worktree, 'app.txt'), 'changed source\n');
  assert.notEqual(run([dir, 'final', 'reviewer', '--deliverable', deliverable, '--session-id', 'session-1', '--turn-id', 'turn-1', '--out', finalReport]).status, 0, 'changed start source blocks completion');
  writeFileSync(path.join(worktree, 'app.txt'), 'source\n');
  const completionEvent = path.join(dir, 'thread-read.json');
  const event = (status) => ({ thread: { id: 'session-1', turns: [{ id: 'turn-1', status }] } });
  writeFileSync(completionEvent, JSON.stringify(event('inProgress')));
  assert.notEqual(run([dir, 'final', 'reviewer', '--deliverable', deliverable, '--session-id', 'session-1', '--turn-id', 'turn-1', '--completion-event', completionEvent, '--out', finalReport]).status, 0, 'runtime still working cannot finalize');
  const pages = JSON.stringify(threadReadPage(final.completion.sessionId, [])) + '\n' + JSON.stringify(event('completed'));
  writeFileSync(completionEvent, pages + '\nproxy closed');
  const invalid = run([dir, 'final', 'reviewer', '--deliverable', deliverable, '--session-id', 'session-1', '--turn-id', 'turn-1',
    '--completion-event', completionEvent, '--out', finalReport]);
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /invalid App Server thread\/read completion evidence/);
  assert.doesNotMatch(invalid.stderr, /SyntaxError/);
  writeFileSync(completionEvent, pages);
  final.completionEvidence = evidenceFingerprint(completionEvent);
  assert.equal(run([dir, 'final', 'reviewer', '--deliverable', deliverable, '--session-id', 'session-1', '--turn-id', 'turn-1', '--completion-event', completionEvent, '--out', finalReport]).status, 0);
  assert.notEqual(run([dir, 'final', 'reviewer', '--deliverable', deliverable, '--session-id', 'session-1', '--turn-id', 'turn-1', '--out', path.join(dir, 'second-final.json')]).status, 0, 'the FINAL token is consumed once');
  assert.deepEqual(JSON.parse(readFileSync(finalReport, 'utf8')), final);
  assert.equal(run([dir, 'accepted', 'reviewer', '--report', finalReport]).status, 0);
  writeFileSync(definition, '---\nname: reviewer\n---\nchanged definition\n');
  assert.notEqual(run([dir, 'stopped', 'reviewer']).status, 0, 'changed canonical role definition invalidates final proof');
  writeFileSync(definition, '---\nname: reviewer\n---\n');
  writeFileSync(deliverable, 'changed after acceptance\n');
  assert.notEqual(run([dir, 'stopped', 'reviewer']).status, 0, 'stale final report cannot justify stop');
  writeFileSync(deliverable, `verified findings\n${finalMarker(helper, final.completion)}\n`);
  writeFileSync(completionEvent, JSON.stringify(event('inProgress')));
  assert.notEqual(run([dir, 'stopped', 'reviewer']).status, 0, 'runtime completion evidence is rechecked');
  writeFileSync(completionEvent, pages);
  assert.equal(run([dir, 'stopped', 'reviewer']).status, 0);
});

/** Fake an empty project and record its three discovery calls without contacting Docker. */
function emptyDockerProject(dir) {
  const docker = path.join(dir, 'docker');
  writeFileSync(docker, '#!/bin/sh\ncase "$1 $2" in "container ls"|"volume ls"|"network ls") echo "$1" >> "$0.log";; *) exit 2;; esac\n', { mode: 0o755 });
  return docker;
}

test('ISS-15839 helper registration records a pass and never refuses a second registration', (t) => {
  const dir = tempDir(t);
  const worktree = path.join(dir, 'source');
  execFileSync('git', ['init', '-q', '-b', 'review', worktree]);
  execFileSync('git', ['-C', worktree, '-c', 'user.email=fixture.invalid', '-c', 'user.name=Test', 'commit', '--allow-empty', '-qm', 'base']);
  const role = 'vibe-guardrails-reviewer';
  const definition = path.join(dir, 'reviewer.md');
  const brief = path.join(dir, 'review.md');
  const capabilities = path.join(dir, 'capabilities.json');
  writeFileSync(brief, reviewBrief(dir, 'Review the current diff.'));
  writeFileSync(definition, `---\nname: ${role}\n---\n`);
  writeFileSync(capabilities, '[]\n');
  const start = (name, ...options) => run([dir, 'start', name, '--kind', 'reviewer', '--runtime', 'codex',
    '--brief', brief, '--worktree', worktree, '--worker-id', name, '--role', role,
    '--agent-definition', definition, '--capabilities', capabilities, ...options]);
  const first = start('first-reviewer');
  assert.equal(first.status, 0, first.stderr);
  const second = start('second-reviewer', '--review-pass', 'different-pass-file');
  assert.equal(second.status, 0, second.stderr);
  const ledger = JSON.parse(readFileSync(path.join(dir, 'helpers.json'), 'utf8'));
  assert.ok(ledger['first-reviewer'].reviewPass);
  assert.equal(ledger['second-reviewer'].reviewPass, ledger['first-reviewer'].reviewPass);
  const pass = JSON.parse(readFileSync(ledger['first-reviewer'].reviewPass, 'utf8'));
  assert.equal(pass.number, 1);
});

test('DT-03: project-backed reviewer registers and finalizes the source captured after Docker discovery', (t) => {
  const dir = tempDir(t);
  const worktree = path.join(dir, 'source');
  execFileSync('git', ['init', '-q', worktree]);
  writeFileSync(path.join(worktree, 'tracked.txt'), 'reviewed content\n');
  execFileSync('git', ['-C', worktree, 'add', '.']);
  execFileSync('git', ['-C', worktree, '-c', 'user.email=fixture.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'base']);
  const brief = path.join(dir, 'brief.md');
  const definition = path.join(dir, 'reviewer.md');
  const capabilities = path.join(dir, 'capabilities.json');
  writeFileSync(brief, reviewBrief(dir, 'Review the current diff.'));
  writeFileSync(definition, '---\nname: reviewer\n---\n');
  writeFileSync(capabilities, '[]');
  const docker = emptyDockerProject(dir);
  const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  writeFileSync(path.join(dir, 'git'), `#!/bin/sh
if [ "$3" = ls-files ] && [ "$4" = --others ]; then echo source >> "${docker}.log"; fi
exec "${git}" "$@"
`, { mode: 0o755 });
  const start = spawnSync(process.execPath, [path.join(HERE, 'helpers.mjs'), dir, 'start', 'review',
    '--kind', 'reviewer', '--worktree', worktree, '--worker-id', 'native-review', '--role', 'reviewer',
    '--project', 'test-review', '--brief', brief, '--agent-definition', definition, '--capabilities', capabilities],
  { encoding: 'utf8', env: { ...process.env, VIBE_E2E_DOCKER: docker, PATH: dir + path.delimiter + process.env.PATH } });
  assert.equal(start.status, 0, start.stderr);
  assert.deepEqual(readFileSync(docker + '.log', 'utf8').trim().split('\n'), ['container', 'volume', 'network', 'source']);
  const record = JSON.parse(readFileSync(path.join(dir, 'helpers.json'), 'utf8')).review;
  assert.deepEqual(record.source, sourceIdentity(worktree));
  const completion = { sessionId: record.workerId, turnId: 'turn-1' };
  const deliverable = path.join(dir, 'deliverable.md');
  writeFileSync(deliverable, finalMarker(record, completion));
  const final = run([dir, 'final', 'review', '--deliverable', deliverable, '--session-id', completion.sessionId,
    '--turn-id', completion.turnId, '--out', path.join(dir, 'report.json')]);
  assert.equal(final.status, 0, final.stderr);
});

test('scratch helper start requires owner, exact project, finite TTL and label proof', (t) => {
  const dir = tempDir(t);
  const worktree = path.join(dir, 'scratch-worktree');
  mkdirSync(worktree);
  execFileSync('git', ['init', '-q', '-b', 'main', worktree]);
  writeFileSync(path.join(worktree, 'README.md'), 'scratch\n');
  execFileSync('git', ['-C', worktree, 'add', '.']);
  execFileSync('git', ['-C', worktree, '-c', 'user.email=fixture.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'base']);
  const gitDir = execFileSync('git', ['-C', worktree, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim();
  writeFileSync(path.join(gitDir, 'vibe-session.json'), JSON.stringify({ createdAt: '2026-11-03T00:00:00Z', status: 'active' }));
  const docker = emptyDockerProject(dir);
  const result = spawnSync(process.execPath, [path.join(HERE, 'helpers.mjs'), dir, 'start', 'scratch-pg',
    '--kind', 'scratch', '--owner', 'writer', '--ticket', 'ticket-one', '--worktree', worktree,
    '--project', 'iss42-scratch-pg', '--ttl-seconds', '600'],
  { encoding: 'utf8', env: { ...process.env, HOME: dir, VIBE_E2E_DOCKER: docker } });
  assert.equal(result.status, 0, result.stderr);
  const saved = JSON.parse(readFileSync(path.join(dir, 'helpers.json'), 'utf8'))['scratch-pg'];
  assert.equal(saved.kind, 'scratch');
  assert.ok(Date.parse(saved.expiresAt) > Date.parse(saved.startedAt), 'finite TTL is recorded');
  assert.ok(saved.ownerToken, 'creation-time owner label token is recorded');
  const repeated = spawnSync(process.execPath, [path.join(HERE, 'helpers.mjs'), dir, 'start', 'scratch-pg',
    '--kind', 'scratch', '--owner', 'writer', '--ticket', 'ticket-one', '--worktree', worktree,
    '--project', 'other-scratch-pg', '--ttl-seconds', '600'],
  { encoding: 'utf8', env: { ...process.env, HOME: dir, VIBE_E2E_DOCKER: docker } });
  assert.notEqual(repeated.status, 0, 'an active same-name stack cannot be overwritten');
  assert.match(repeated.stderr, /active helper already owns this name/);
  const kept = JSON.parse(readFileSync(path.join(dir, 'helpers.json'), 'utf8'))['scratch-pg'];
  assert.equal(kept.project, saved.project);
  assert.equal(kept.ownerToken, saved.ownerToken);
});

test('DT-03: scratch start rejects a different private Git directory at the same HEAD', (t) => {
  const dir = tempDir(t);
  const worktree = path.join(dir, 'original');
  const sibling = path.join(dir, 'sibling');
  const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  execFileSync(git, ['init', '-q', worktree]);
  execFileSync(git, ['-C', worktree, '-c', 'user.email=fixture.invalid', '-c', 'user.name=Test', 'commit', '--allow-empty', '-qm', 'base']);
  execFileSync(git, ['-C', worktree, 'worktree', 'add', '-q', '--detach', sibling, 'HEAD']);
  const resolve = (cwd, ...args) => execFileSync(git, ['-C', cwd, 'rev-parse', ...args], { encoding: 'utf8' }).trim();
  assert.equal(resolve(worktree, 'HEAD'), resolve(sibling, 'HEAD'));
  const originalDir = resolve(worktree, '--absolute-git-dir');
  const siblingDir = resolve(sibling, '--absolute-git-dir');
  assert.notEqual(originalDir, siblingDir);
  writeFileSync(path.join(originalDir, 'vibe-session.json'), JSON.stringify({ createdAt: 'original', status: 'active' }));
  assert.equal(existsSync(path.join(siblingDir, 'vibe-session.json')), false);
  const ledger = path.join(dir, 'helpers.json');
  writeFileSync(ledger, JSON.stringify({ existing: { name: 'existing', kind: 'other' } }));
  const before = readFileSync(ledger);
  // Resolve the locked compound query with real Git in the sibling checkout. Other operations see the original.
  writeFileSync(path.join(dir, 'git'), `#!/bin/sh
if [ "$*" = "rev-parse HEAD --absolute-git-dir" ] && [ -f "${dir}/helpers.lock/owner.json" ]; then
  exec "${git}" -C "${sibling}" "$@"
fi
exec "${git}" "$@"
`, { mode: 0o755 });
  const result = spawnSync(process.execPath, [path.join(HERE, 'helpers.mjs'), dir, 'start', 'scratch',
    '--kind', 'scratch', '--owner', 'writer', '--ticket', 'ticket-one', '--worktree', worktree, '--project', 'scratch-dir', '--ttl-seconds', '600'],
  { encoding: 'utf8', env: { ...process.env, HOME: dir, VIBE_E2E_DOCKER: emptyDockerProject(dir), PATH: dir + path.delimiter + process.env.PATH } });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /scratch worktree Git directory changed/);
  assert.deepEqual(readFileSync(ledger), before);
});

test('scratch lease refusal names both machine-local proof paths and keeps cwd and ended guards', (t) => {
  const dir = tempDir(t);
  const worktree = path.join(dir, 'remote-writer-worktree');
  mkdirSync(worktree);
  execFileSync('git', ['init', '-q', '-b', 'main', worktree]);
  const gitDir = execFileSync('git', ['-C', worktree, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim();
  const sessionFile = path.join(gitDir, 'vibe-session.json');
  const fleetFile = path.join(dir, 'sessions', 'claude-writer.json');
  mkdirSync(path.dirname(fleetFile));

  for (const state of [
    { cwd: worktree, threadId: 'thread-1', ended: true },
    { cwd: path.join(dir, 'foreign'), threadId: 'thread-1', ended: false },
  ]) {
    writeFileSync(fleetFile, JSON.stringify(state));
    assert.throws(() => captureScratchLease(dir, 'claude-writer', worktree), (error) => {
      assert.match(error.message, /machine that holds the live writer lease/);
      assert.match(error.message, new RegExp(sessionFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.match(error.message, new RegExp(fleetFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      return true;
    });
  }
  writeFileSync(fleetFile, JSON.stringify({ cwd: worktree, threadId: 'thread-1', ended: false }));
  assert.deepEqual(captureScratchLease(dir, 'claude-writer', worktree),
    { kind: 'fleet', stateDir: path.dirname(fleetFile), name: 'claude-writer', threadId: 'thread-1' });
});

test('generic stopped and pr-terminal paths cannot bypass scratch TTL and writer lease', async (t) => {
  const dir = tempDir(t);
  const ledgerFile = path.join(dir, 'helpers.json');
  const child = spawn('sleep', ['30']);
  const childExited = new Promise((resolve) => child.once('close', resolve));
  t.after(() => killOwned(child.pid));
  const identity = readIdentity(child.pid);
  assert.ok(identity);
  const scratch = { kind: 'scratch', owner: 'writer', ticket: 'ticket-one', ownerToken: 'token',
    project: 'scratch-one', worktree: '/owned', startedAt: '2026-11-03T00:00:00Z',
    expiresAt: '2099-11-03T00:00:00Z', writerLease: { kind: 'vibe', createdAt: '2026-11-03T00:00:00Z' },
    pids: [child.pid], identities: { [child.pid]: identity },
    dockerResources: { project: 'scratch-one', containers: [], volumes: [], networks: [] } };
  writeFileSync(ledgerFile, JSON.stringify({ scratch }));
  const stopped = run([dir, 'stopped', 'scratch']);
  assert.notEqual(stopped.status, 0);
  assert.match(stopped.stderr, /Scratch stop requires elapsed TTL and terminal writer lease/);
  assert.equal(JSON.parse(readFileSync(ledgerFile, 'utf8')).scratch.stoppedAt, undefined);
  const docker = path.join(dir, 'docker');
  writeFileSync(docker, '#!/bin/sh\ncase "$1 $2" in "container ls"|"volume ls"|"network ls") exit 0;; esac\nexit 2\n', { mode: 0o755 });
  const explicit = (owner, token = 'token') => spawnSync(process.execPath, [path.join(HERE, 'helpers.mjs'), dir, 'stopped', 'scratch',
    '--owner', owner, '--owner-token', token],
    { encoding: 'utf8', env: { ...process.env, VIBE_E2E_DOCKER: docker } });
  const wrong = explicit('other-writer');
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /owner differs/);
  const wrongToken = explicit('writer', 'other-token');
  assert.equal(wrongToken.status, 0, wrongToken.stderr);
  assert.match(wrongToken.stderr, /Warning \[SCRATCH_OWNER_TOKEN_MISMATCH\]: .*differs from its recorded owner token; nothing was stopped/);
  assert.match(wrongToken.stdout, /^KEPT scratch: /);
  assert.equal(JSON.parse(readFileSync(ledgerFile, 'utf8')).scratch.stoppedAt, undefined, 'a mismatched token retires nothing');
  assert.doesNotThrow(() => process.kill(child.pid, 0), 'a mismatched token stops no recorded process');
  const missingToken = spawnSync(process.execPath, [path.join(HERE, 'helpers.mjs'), dir, 'stopped', 'scratch', '--owner', 'writer'],
    { encoding: 'utf8', env: { ...process.env, VIBE_E2E_DOCKER: docker } });
  assert.equal(missingToken.status, 0, missingToken.stderr);
  assert.match(missingToken.stderr, /no owner token, not its recorded owner token/);
  assert.equal(JSON.parse(readFileSync(ledgerFile, 'utf8')).scratch.stoppedAt, undefined, 'a missing token retires nothing');
  assert.doesNotThrow(() => process.kill(child.pid, 0), 'a missing token stops no recorded process');
  const owned = explicit('writer');
  assert.equal(owned.status, 0, owned.stderr);
  assert.ok(JSON.parse(readFileSync(ledgerFile, 'utf8')).scratch.stoppedAt, 'recorded owner can retire before TTL');
  await childExited;
  assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' }, 'explicit owner stop drains recorded processes');
  delete scratch.stoppedAt;
  let removed = false;
  const legacy = { scratch: { ...scratch, ending: 'pr-terminal', repo: 'acme/repo', pr: '42' } };
  const result = await reconcileTerminalHelpers(legacy, { prState: async () => 'terminal',
    end: async () => [], cleanup: () => { removed = true; }, alive: () => false });
  assert.equal(removed, false);
  assert.match(result.findings.join(' '), /scratch cannot use pr-terminal/);
});

test('concurrent scratch reservations keep both helper ledger entries', async (t) => {
  const dir = tempDir(t);
  const worktree = path.join(dir, 'concurrent-worktree');
  mkdirSync(worktree);
  execFileSync('git', ['init', '-q', '-b', 'main', worktree]);
  writeFileSync(path.join(worktree, 'README.md'), 'scratch\n');
  execFileSync('git', ['-C', worktree, 'add', '.']);
  execFileSync('git', ['-C', worktree, '-c', 'user.email=fixture.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'base']);
  const gitDir = execFileSync('git', ['-C', worktree, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim();
  writeFileSync(path.join(gitDir, 'vibe-session.json'), JSON.stringify({ createdAt: '2026-11-03T00:00:00Z', status: 'active' }));
  const docker = path.join(dir, 'slow-docker');
  writeFileSync(docker, '#!/bin/sh\nsleep 0.2\nexit 0\n', { mode: 0o755 });
  const start = (name) => new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(HERE, 'helpers.mjs'), dir, 'start', name, '--kind', 'scratch',
      '--owner', 'writer', '--ticket', 'ticket-one', '--worktree', worktree, '--project', name,
      '--ttl-seconds', '600'], { env: { ...process.env, HOME: dir, VIBE_E2E_DOCKER: docker } });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stderr }));
  });
  const results = await Promise.all([start('scratch-a'), start('scratch-b')]);
  for (const result of results) assert.equal(result.code, 0, result.stderr);
  const ledger = JSON.parse(readFileSync(path.join(dir, 'helpers.json'), 'utf8'));
  assert.deepEqual(Object.keys(ledger).sort(), ['scratch-a', 'scratch-b']);
  assert.notEqual(ledger['scratch-a'].ownerToken, ledger['scratch-b'].ownerToken);
});

test('expired scratch PostgreSQL/perf/seed stacks reconcile only exact owner-labelled resources', () => {
  const witness = { id: 'scratch-data', created: '2026-11-03T00:00:01Z', project: 'scratch-one', ownerToken: 'owner-one' };
  for (const category of ['postgres', 'perf', 'seed']) {
    const ledger = { [category]: { kind: 'scratch', owner: 'writer', ticket: 'ticket-one', ownerToken: 'owner-one',
      project: 'scratch-one', worktree: '/owned', startedAt: '2026-11-03T00:00:00Z',
      expiresAt: '2026-11-03T00:10:00Z', writerLease: { kind: 'vibe', createdAt: '2026-11-03T00:00:00Z' }, pids: [] } };
    const removed = [];
    const resources = { project: 'scratch-one', containers: [], volumes: [witness], networks: [] };
    const result = reconcileExpiredScratchHelpers(ledger, Date.parse('2026-11-03T00:11:00Z'), {
      capture: () => resources, cleanup: (record) => removed.push(record), alive: () => false,
      lockHeld: () => false, leaseTerminal: () => true,
    });
    assert.equal(result.changed, true, category);
    assert.equal(removed.length, 1, category);
    assert.ok(ledger[category].stoppedAt, category);
  }
});

// A resource without the stack's owner token keeps the creation-time check; one carrying it is the stack's own.
for (const [created, accepted] of [['2026-12-11T18:49:26Z', true], ['2026-12-11T18:49:25Z', false]]) {
  test(`scratch resource CreatedAt ${accepted ? 'in the registration second is accepted' : 'one second earlier without the owner token is skipped with a warning and never claimed'}`, t => {
    const dir = tempDir(t);
    const ledger = path.join(dir, 'helpers.json');
    const project = 'scratch-one';
    const ownerToken = 'owner-one';
    writeFileSync(ledger, JSON.stringify({ scratch: { name: 'scratch', kind: 'scratch', owner: 'writer', ticket: 'ticket-one',
      project, ownerToken, startedAt: '2026-12-11T18:49:26.209Z' } }));
    const docker = path.join(dir, 'docker');
    const volume = { Name: 'data', CreatedAt: created, Labels: {
      'com.docker.compose.project': project, ...(accepted ? { 'vibe.owner-token': ownerToken } : {}),
    } };
    writeFileSync(docker, `#!/bin/sh
if [ "$1 $2" = 'volume inspect' ]; then printf '%s\n' '${JSON.stringify([volume])}'; else exit 0; fi
`, { mode: 0o755 });
    writeFileSync(path.join(dir, 'ps'), '#!/bin/sh\nprintf "fixture process %s\\n" "$4"\n', { mode: 0o755 });
    const result = spawnSync(process.execPath, [path.join(HERE, 'helpers.mjs'), dir, 'resources', 'scratch', '--volume', 'data'],
      { encoding: 'utf8', env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH, VIBE_E2E_DOCKER: docker } });
    assert.equal(result.status, 0, result.stderr);
    const captured = JSON.parse(readFileSync(ledger, 'utf8')).scratch.dockerResources;
    if (accepted) {
      assert.equal(captured.volumes[0].created, created);
    } else {
      assert.match(result.stderr, /^Warning \[DOCKER_RESOURCE_PREDATES_HELPER\]: Docker volume data was created 2026-12-11T18:49:25Z, before helper scratch started .*; it was not started here and is not recorded\. Suggested route: /m);
      assert.match(result.stderr, /^VIBE_POLICY_ADVISORY .*"code":"DOCKER_RESOURCE_PREDATES_HELPER"/m);
      assert.deepEqual(captured.volumes, [], "the older resource is never claimed, so cleanup never removes it");
      const [record] = readFileSync(path.join(dir, 'vibe-policy-advisories.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      assert.equal(record.code, 'DOCKER_RESOURCE_PREDATES_HELPER');
    }
  });
}

test('resources skips only the unlabelled resource that predates the helper and records the rest', t => {
  const dir = tempDir(t);
  const ledger = path.join(dir, 'helpers.json');
  const project = 'scratch-one';
  const ownerToken = 'owner-one';
  writeFileSync(ledger, JSON.stringify({ scratch: { name: 'scratch', kind: 'scratch', owner: 'writer', ticket: 'ticket-one',
    project, ownerToken, startedAt: '2026-12-11T18:49:26.209Z' } }));
  const volume = (name, created, token = ownerToken) => ({ Name: name, CreatedAt: created, Labels: {
    'com.docker.compose.project': project, ...(token ? { 'vibe.owner-token': token } : {}),
  } });
  const docker = path.join(dir, 'docker');
  writeFileSync(docker, `#!/bin/sh
if [ "$1 $2 $3" = 'volume inspect old' ]; then printf '%s\n' '${JSON.stringify([volume('old', '2026-12-11T18:00:00Z', null)])}'
elif [ "$1 $2" = 'volume inspect' ]; then printf '%s\n' '${JSON.stringify([volume('fresh', '2026-12-11T18:50:00Z')])}'; else exit 0; fi
`, { mode: 0o755 });
  writeFileSync(path.join(dir, 'ps'), '#!/bin/sh\nprintf "fixture process %s\\n" "$4"\n', { mode: 0o755 });
  const result = spawnSync(process.execPath, [path.join(HERE, 'helpers.mjs'), dir, 'resources', 'scratch', '--volume', 'old', '--volume', 'fresh'],
    { encoding: 'utf8', env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH, VIBE_E2E_DOCKER: docker } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr.match(/^Warning \[DOCKER_RESOURCE_PREDATES_HELPER\]: Docker volume old /gm)?.length, 1);
  assert.doesNotMatch(result.stderr, /volume fresh/);
  const captured = JSON.parse(readFileSync(ledger, 'utf8')).scratch.dockerResources;
  assert.deepEqual(captured.volumes.map(({ id }) => id), ['fresh']);
});

test('first scratch resource capture still requires the recorded owner token label', () => {
  const ledger = { scratch: { kind: 'scratch', owner: 'writer', ticket: 'ticket-one', ownerToken: 'owner-one',
    project: 'scratch-one', worktree: '/owned', startedAt: '2026-11-03T00:00:00Z',
    expiresAt: '2026-11-03T00:10:00Z', writerLease: { kind: 'vibe', createdAt: '2026-11-03T00:00:00Z' }, pids: [] } };
  let removed = false;
  const result = reconcileExpiredScratchHelpers(ledger, Date.parse('2026-11-03T00:11:00Z'), {
    capture: () => ({ project: 'scratch-one', containers: [], volumes: [{ id: 'data', created: '2026-11-03T00:00:01Z',
      project: 'scratch-one', ownerToken: 'foreign' }], networks: [] }),
    cleanup: () => { removed = true; }, alive: () => false, lockHeld: () => false, leaseTerminal: () => true,
  });
  assert.equal(removed, false);
  assert.equal(ledger.scratch.stoppedAt, undefined);
  assert.match(result.findings.join(' '), /owner and creation proof/);
});

// The engine's clock can run behind the host's: this stack's own volume reads 203 ms earlier than its lease started.
const EARLY = { project: 'scratch-one', ownerToken: 'owner-one', startedAt: '2026-12-11T18:49:26.209Z', created: '2026-12-11T18:49:26.006Z' };
const earlyVolume = { id: 'data', created: EARLY.created, project: EARLY.project, ownerToken: EARLY.ownerToken };
const earlyStack = (overrides = {}) => ({ name: 'scratch', kind: 'scratch', owner: 'writer', ticket: 'ticket-one', ownerToken: EARLY.ownerToken,
  project: EARLY.project, worktree: '/owned', startedAt: EARLY.startedAt, expiresAt: '2099-11-03T00:00:00Z',
  writerLease: { kind: 'vibe', createdAt: '2026-12-11T18:49:00Z' }, pids: [],
  dockerResources: { project: EARLY.project, containers: [], volumes: [earlyVolume], networks: [] }, ...overrides });

/** A Docker that holds one labelled volume until it is removed. */
function volumeDocker(dir, { created = EARLY.created, token = EARLY.ownerToken } = {}) {
  const docker = path.join(dir, 'docker');
  const gone = path.join(dir, 'volume-removed');
  const inspect = JSON.stringify([{ Name: 'data', CreatedAt: created, Labels: { 'com.docker.compose.project': EARLY.project, 'vibe.owner-token': token ?? undefined } }]);
  writeFileSync(docker, `#!/bin/sh
case "$1 $2" in
  'container ls'|'network ls') exit 0 ;;
  'volume ls') [ -f '${gone}' ] || echo data; exit 0 ;;
  'volume inspect') if [ -f '${gone}' ]; then echo 'Error response from daemon: get data: no such volume' >&2; exit 1; fi; printf '%s\\n' '${inspect}'; exit 0 ;;
  'volume rm') touch '${gone}'; echo data; exit 0 ;;
esac
exit 2
`, { mode: 0o755 });
  return { docker, removed: () => existsSync(gone) };
}

const helperCli = (dir, docker, args) => spawnSync(process.execPath, [path.join(HERE, 'helpers.mjs'), dir, ...args],
  { encoding: 'utf8', env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH, VIBE_E2E_DOCKER: docker } });

test("a scratch volume whose engine time reads earlier than the lease start is still recorded as its stack's own", t => {
  const dir = tempDir(t);
  const ledger = path.join(dir, 'helpers.json');
  writeFileSync(ledger, JSON.stringify({ scratch: { name: 'scratch', kind: 'scratch', owner: 'writer', ticket: 'ticket-one',
    project: EARLY.project, ownerToken: EARLY.ownerToken, startedAt: EARLY.startedAt } }));
  const { docker } = volumeDocker(dir, { created: '2026-12-11T18:49:25Z' });
  writeFileSync(path.join(dir, 'ps'), '#!/bin/sh\nprintf "fixture process %s\\n" "$4"\n', { mode: 0o755 });
  const result = helperCli(dir, docker, ['resources', 'scratch', '--volume', 'data']);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /DOCKER_RESOURCE_PREDATES_HELPER/);
  assert.deepEqual(JSON.parse(readFileSync(ledger, 'utf8')).scratch.dockerResources.volumes,
    [{ id: 'data', created: '2026-12-11T18:49:25Z', project: EARLY.project, ownerToken: EARLY.ownerToken }]);
});

test('the owner and the expired-lease sweep recover a legacy omitted volume by its project and token', async t => {
  for (const mode of ['owner', 'sweep']) {
    const dir = tempDir(t);
    const ledger = path.join(dir, 'helpers.json');
    const legacy = earlyStack({ expiresAt: '2026-12-11T19:49:26.209Z',
      dockerResources: { project: EARLY.project, containers: [], volumes: [], networks: [] } });
    writeFileSync(ledger, JSON.stringify({ scratch: legacy }));
    const { docker, removed } = volumeDocker(dir, { created: '2026-12-11T18:49:25Z' });
    if (mode === 'owner') {
      const result = helperCli(dir, docker, ['stopped', 'scratch', '--owner', 'writer', '--owner-token', EARLY.ownerToken]);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(removed());
    } else {
      const filter = `label=com.docker.compose.project=${EARLY.project}`;
      const data = { Name: 'data', CreatedAt: '2026-12-11T18:49:25Z',
        Labels: { 'com.docker.compose.project': EARLY.project, 'vibe.owner-token': EARLY.ownerToken } };
      const outside = { Name: 'elsewhere', CreatedAt: data.CreatedAt, Labels: {} };
      const retained = new Map([[data.Name, data], [outside.Name, outside]]);
      let exposeUnlabeled = true;
      const runDocker = ([kind, action, ...args]) => {
        if (action === 'ls' && kind !== 'volume') return { status: 0, stdout: '' };
        assert.equal(kind, 'volume');
        if (action === 'ls') {
          assert.deepEqual(args, ['-q', '--filter', filter]);
          return { status: 0, stdout: [...retained.keys()].filter(id => exposeUnlabeled || id === data.Name).join('\n') };
        }
        const [id] = args;
        if (action === 'rm') {
          assert.equal(id, data.Name);
          retained.delete(id);
          return { status: 0, stdout: id };
        }
        assert.equal(action, 'inspect');
        return retained.has(id) ? { status: 0, stdout: JSON.stringify([retained.get(id)]) }
          : { status: 1, stderr: `Error response from daemon: get ${id}: no such volume` };
      };
      const sweep = () => sweepScratchHelpers(dir, {
        now: Date.parse('2026-12-12T00:00:00Z'), home: dir, leaseTerminal: () => true, lockHeld: () => false,
        capture: options => captureOwnedDockerResources(options, { run: runDocker }),
        cleanup: record => removeOwnedDockerResources(record, { run: runDocker }),
      });
      const refused = await sweep();
      assert.deepEqual(refused.removed, []);
      assert.match(refused.leftover.join('\n'), /elsewhere has no project ownership label/);
      assert.deepEqual([...retained.keys()], [data.Name, outside.Name]);
      exposeUnlabeled = false;
      const result = await sweep();
      assert.deepEqual(result.removed, ['scratch']);
      assert.deepEqual([...retained.keys()], [outside.Name]);
    }
    assert.ok(JSON.parse(readFileSync(ledger, 'utf8')).scratch.stoppedAt);
  }
});

test('a Compose helper records and retires a volume created in the same second', t => {
  const dir = tempDir(t);
  const ledger = path.join(dir, 'helpers.json');
  const sameSecond = '2026-12-11T18:49:26Z';
  const startedAt = '2026-12-11T18:49:26.209Z';
  writeFileSync(ledger, JSON.stringify({ compose: { name: 'compose', kind: 'other', owner: 'writer',
    ticket: 'ticket-one', project: EARLY.project, startedAt } }));
  const { docker, removed } = volumeDocker(dir, { created: sameSecond, token: null });
  const readHelper = () => JSON.parse(readFileSync(ledger, 'utf8')).compose;
  const resources = helperCli(dir, docker, ['resources', 'compose', '--volume', 'data']);
  assert.equal(resources.status, 0, resources.stderr);
  assert.deepEqual(readHelper().dockerResources.volumes, [{ id: 'data', created: sameSecond, project: EARLY.project }]);
  const stopped = helperCli(dir, docker, ['stopped', 'compose']);
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.ok(removed());
  assert.ok(readHelper().stoppedAt);
});

test('the recorded owner with its matching token retires its own stack whose volume reads earlier than its lease', t => {
  const dir = tempDir(t);
  const ledger = path.join(dir, 'helpers.json');
  writeFileSync(ledger, JSON.stringify({ scratch: earlyStack() }));
  const { docker, removed } = volumeDocker(dir);
  const result = helperCli(dir, docker, ['stopped', 'scratch', '--owner', 'writer', '--owner-token', EARLY.ownerToken]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(JSON.parse(readFileSync(ledger, 'utf8')).scratch.stoppedAt, 'the stack is retired');
  assert.equal(removed(), true, 'its volume is removed');
});

test('the expired-lease sweep removes a stack whose volume reads earlier than its lease', async t => {
  const dir = tempDir(t);
  writeFileSync(path.join(dir, 'helpers.json'), JSON.stringify({ scratch: earlyStack({ expiresAt: '2026-12-11T19:49:26.209Z' }) }));
  const cleaned = [];
  const result = await sweepScratchHelpers(dir, { now: Date.parse('2026-12-11T20:00:00Z'), home: dir,
    capture: () => ({ project: EARLY.project, containers: [], volumes: [earlyVolume], networks: [] }),
    cleanup: (record) => cleaned.push(record), alive: () => false, lockHeld: () => false, leaseTerminal: () => true });
  assert.deepEqual(result, { removed: ['scratch'], leftover: [], visited: 1 });
  assert.deepEqual(cleaned.map((record) => record.volumes.map(({ id }) => id)), [['data']]);
  assert.ok(JSON.parse(readFileSync(path.join(dir, 'helpers.json'), 'utf8')).scratch.stoppedAt);
});

test('another caller with the owner token is refused while the recorded owner lives and the TTL has not passed, and retires the stack once the TTL passed, the owner was replaced, or by the sweep once its record is gone', t => {
  const dir = tempDir(t);
  const ledger = path.join(dir, 'helpers.json');
  const worktree = path.join(dir, 'wt');
  const stateDir = path.join(dir, 'sessions');
  mkdirSync(stateDir);
  const writerState = (record) => writeFileSync(path.join(stateDir, 'writer.json'), JSON.stringify(record));
  const stack = (overrides) => earlyStack({ worktree, writerLease: { kind: 'fleet', stateDir, name: 'writer', threadId: 'thread-1' },
    dockerResources: { project: EARLY.project, containers: [], volumes: [], networks: [] }, ...overrides });
  const empty = path.join(dir, 'empty-docker');
  writeFileSync(empty, "#!/bin/sh\ncase \"$1 $2\" in 'container ls'|'volume ls'|'network ls') exit 0 ;; esac\nexit 2\n", { mode: 0o755 });
  const stop = (args) => helperCli(dir, empty, ['stopped', 'scratch', ...args]);
  const retired = () => JSON.parse(readFileSync(ledger, 'utf8')).scratch;

  writerState({ cwd: worktree, threadId: 'thread-1' });
  writeFileSync(ledger, JSON.stringify({ scratch: stack() }));
  const live = stop(['--owner', 'orchestrator', '--owner-token', EARLY.ownerToken]);
  assert.notEqual(live.status, 0);
  assert.match(live.stderr, /owner differs/, 'another caller never retires a stack whose owner lives before its TTL');
  assert.equal(retired().stoppedAt, undefined);

  writeFileSync(ledger, JSON.stringify({ scratch: stack({ expiresAt: '2026-11-03T00:10:00Z' }) }));
  const due = stop(['--owner', 'orchestrator', '--owner-token', EARLY.ownerToken]);
  assert.equal(due.status, 0, due.stderr);
  assert.ok(retired().stoppedAt, 'once its TTL passed, the owner token retires it while its owner still lives');
  writeFileSync(ledger, JSON.stringify({ scratch: stack() }));

  writerState({ cwd: worktree, threadId: 'thread-2' });
  const wrongToken = stop(['--owner', 'orchestrator', '--owner-token', 'other-token']);
  assert.equal(wrongToken.status, 0, wrongToken.stderr);
  assert.match(wrongToken.stdout, /^KEPT scratch: /);
  assert.equal(retired().stoppedAt, undefined, 'the owner token is still required');
  const replaced = stop(['--owner', 'orchestrator', '--owner-token', EARLY.ownerToken]);
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.ok(retired().stoppedAt);
  assert.equal(retired().stoppedBy, 'orchestrator');

  rmSync(path.join(stateDir, 'writer.json'));
  writeFileSync(ledger, JSON.stringify({ scratch: stack({ expiresAt: '2026-11-03T00:10:00Z' }) }));
  const swept = stop([]);
  assert.equal(swept.status, 0, swept.stderr);
  assert.ok(retired().stoppedAt, 'an expired stack whose owner record is gone is swept without a token');
});

/** An expired, still running scratch stack with a TTL-only lease, plus the calls its renewal and sweep make. */
function expiredStack(t, overrides = {}) {
  const dir = tempDir(t);
  const file = path.join(dir, 'helpers.json');
  writeFileSync(file, JSON.stringify({ scratch: earlyStack({ expiresAt: '2026-12-11T19:49:26.209Z', writerLease: { kind: 'explicit' }, ...overrides }) }));
  const stack = { project: EARLY.project, containers: [], volumes: [earlyVolume], networks: [] };
  return { dir, record: () => JSON.parse(readFileSync(file, 'utf8')).scratch,
    renew: (options = {}) => renewScratchLease(dir, { name: 'scratch', ownerToken: EARLY.ownerToken, ttlSeconds: 3600,
      now: () => Date.parse('2026-12-11T19:50:00Z'), capture: () => stack, ...options }),
    sweep: (options = {}) => sweepScratchHelpers(dir, { now: Date.parse('2026-12-11T20:00:00Z'), home: dir,
      capture: () => stack, alive: () => false, lockHeld: () => false, leaseTerminal: () => true, ...options }) };
}

test('scratch-renew extends a live or just expired lease and cleanup keeps the stack until the new time', async t => {
  const f = expiredStack(t);
  assert.deepEqual(await f.renew(), { name: 'scratch', project: EARLY.project, expiresAt: '2026-12-11T20:50:00.000Z' });
  const cleaned = [];
  assert.deepEqual(await f.sweep({ cleanup: record => cleaned.push(record) }), { removed: [], leftover: [], visited: 0 });
  assert.deepEqual(cleaned, []);
  const shorter = await f.renew({ ttlSeconds: 60 });
  assert.equal(shorter.expiresAt, '2026-12-11T20:50:00.000Z', 'a shorter renewal never ends a lease early');
  for (const ttlSeconds of [59, 86_401, Number.NaN]) await assert.rejects(f.renew({ ttlSeconds }), /60 to 86400/);
  const later = await f.sweep({ now: Date.parse('2026-12-11T20:50:00Z'), cleanup: record => cleaned.push(record) });
  assert.deepEqual(later.removed, ['scratch'], 'the renewed stack is cleaned up at its new time');
  await assert.rejects(f.renew(), /already removed/);
});

test('scratch-renew with a wrong or missing owner token changes nothing', t => {
  const dir = tempDir(t);
  const ledger = path.join(dir, 'helpers.json');
  writeFileSync(ledger, JSON.stringify({ scratch: earlyStack() }));
  const before = readFileSync(ledger, 'utf8');
  for (const token of [['--owner-token', 'other-token'], []]) {
    const result = helperCli(dir, 'unused', ['scratch-renew', 'scratch', ...token, '--ttl-seconds', '600']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /owner token.*nothing changed/i);
    assert.equal(readFileSync(ledger, 'utf8'), before);
  }
  const renewed = helperCli(dir, 'unused', ['scratch-renew', 'scratch', '--owner-token', EARLY.ownerToken, '--ttl-seconds', '600']);
  assert.equal(renewed.status, 0, renewed.stderr);
  assert.ok(Date.parse(JSON.parse(renewed.stdout).expiresAt) > Date.now());
});

test('a renewal that meets a running cleanup says the stack is being removed, and one that comes first keeps it', async t => {
  const f = expiredStack(t);
  let during;
  await f.sweep({ cleanup: () => { during = f.renew({ waitMs: 1 }).catch(error => error); } });
  assert.match((await during).message, /already being removed/);
  assert.ok(f.record().stoppedAt);

  const first = expiredStack(t);
  const [renewed, swept] = await Promise.all([first.renew(), first.sweep({ cleanup: () => assert.fail('a renewed stack stays') })]);
  assert.equal(first.record().expiresAt, renewed.expiresAt);
  assert.deepEqual(swept.removed, []);
});

test('a cleanup that stopped partway blocks renewal only when something was removed', async t => {
  const f = expiredStack(t);
  await f.sweep({ cleanup: () => { throw new Error('Docker is not running'); } });
  assert.ok(f.record().removalStartedAt);
  await assert.rejects(f.renew({ capture: () => ({ project: EARLY.project, containers: [], volumes: [], networks: [] }) }), /already being removed/);
  await assert.rejects(f.renew({ capture: () => { throw new Error('Docker is not running'); } }), /could not check.*Docker is not running/i);
  assert.equal((await f.renew()).expiresAt, '2026-12-11T20:50:00.000Z', 'an intact stack can still be renewed');
  assert.equal(f.record().removalStartedAt, undefined);
  assert.equal(f.record().cleanupError, undefined);
});

test('an old failed cleanup or a replaced resource does not make a whole stack look removed', async t => {
  const busy = expiredStack(t, { removalStartedAt: '2026-12-11T19:49:30Z', cleanupError: 'Docker is not running' });
  await busy.sweep({ capture: () => { busy.held = busy.renew({ waitMs: 1 }).catch(error => error); throw new Error('Docker is not running'); } });
  const refusal = (await busy.held).message;
  assert.doesNotMatch(refusal, /being removed/);
  assert.match(refusal, /lock/i);

  const replaced = expiredStack(t, { dockerResources: { project: EARLY.project, containers: [], volumes: [{ ...earlyVolume, id: 'replaced-volume' }], networks: [] } });
  await replaced.sweep({ cleanup: () => { throw new Error('Docker is not running'); } });
  assert.equal((await replaced.renew()).expiresAt, '2026-12-11T20:50:00.000Z');

  const partial = expiredStack(t);
  await partial.sweep({ cleanup: () => { throw new Error('stopped partway'); } });
  const empty = () => ({ project: EARLY.project, containers: [], volumes: [], networks: [] });
  await partial.sweep({ capture: empty, cleanup: () => { throw new Error('stopped again'); } });
  await assert.rejects(partial.renew({ capture: empty }), /already being removed/);
});

test('a not-yet-due scratch program neither rewrites nor waits on the helper ledger', async (t) => {
  const dir = tempDir(t);
  const ledgerFile = path.join(dir, 'helpers.json');
  writeFileSync(ledgerFile, JSON.stringify({ scratch: { kind: 'scratch', expiresAt: '2099-11-03T00:00:00Z' } }));
  const old = new Date('2026-01-01T00:00:00Z');
  utimesSync(ledgerFile, old, old);
  const result = await sweepScratchHelpers(dir, { now: Date.parse('2026-11-03T00:00:00Z') });
  assert.deepEqual(result, { removed: [], leftover: [], visited: 0 });
  assert.equal(statSync(ledgerFile).mtimeMs, old.getTime());
});

test('scratch TTL cannot remove a live lease, foreign label or changed witness', () => {
  const base = { kind: 'scratch', owner: 'writer', ticket: 'ticket-one', ownerToken: 'owner-one', project: 'scratch-one',
    worktree: '/owned', startedAt: '2026-11-03T00:00:00Z', expiresAt: '2026-11-03T00:10:00Z',
    writerLease: { kind: 'vibe', createdAt: '2026-11-03T00:00:00Z' },
    pids: [345], identities: { 345: 'birth' }, dockerResources: { project: 'scratch-one',
      containers: [], volumes: [{ id: 'data', created: '2026-11-03T00:00:01Z', project: 'scratch-one', ownerToken: 'owner-one' }], networks: [] } };
  for (const change of ['lease', 'live', 'lock', 'foreign', 'changed']) {
    const ledger = { scratch: structuredClone(base) };
    let removed = false;
    const resources = structuredClone(base.dockerResources);
    if (change === 'foreign') resources.volumes[0].ownerToken = 'other';
    if (change === 'changed') resources.volumes[0].created = '2026-11-03T00:00:02Z';
    reconcileExpiredScratchHelpers(ledger, Date.parse('2026-11-03T00:11:00Z'), {
      capture: () => resources, cleanup: () => { removed = true; },
      alive: () => change === 'live', identityOf: () => 'birth', lockHeld: () => change === 'lock',
      leaseTerminal: () => change !== 'lease',
    });
    assert.equal(removed, false, change);
    assert.equal(ledger.scratch.stoppedAt, undefined, change);
  }
});

test('a terminal PR reconciles only its recorded helper and reports a refused cleanup with owner and ticket', async () => {
  const record = { owner: 'writer-a', ticket: 'ticket-one', repo: 'acme/repo', pr: '42', ending: 'pr-terminal',
    startedAt: '2026-10-29T00:00:00Z', pids: [FAKE + 101], identities: { [FAKE + 101]: 'started-a' },
    dockerResources: { project: 'qa-owned', containers: [], volumes: [], networks: [] } };
  const other = { owner: 'writer-b', ticket: 'ISS-OTHER', repo: 'acme/repo', pr: '43', ending: 'pr-terminal',
    startedAt: '2026-10-29T00:00:00Z', pids: [FAKE + 102], identities: { [FAKE + 102]: 'started-b' } };
  const ledger = { 'qa-a': record, 'qa-b': other };
  const ended = [];
  const cleaned = [];
  const result = await reconcileTerminalHelpers(ledger, {
    prState: async (_repo, pr) => pr === '42' ? 'terminal' : 'open',
    end: async (targets) => { ended.push(targets); return []; },
    cleanup: (resources) => { cleaned.push(resources.project); },
    alive: () => false,
  });
  assert.equal(result.findings.length, 0);
  assert.equal(result.changed, true);
  assert.match(record.stoppedAt, /^\d{4}-/);
  assert.equal(other.stoppedAt, undefined);
  assert.deepEqual(ended.map((targets) => targets[0].pid), [FAKE + 101]);
  assert.deepEqual(cleaned, ['qa-owned']);
  record.stoppedAt = undefined;
  const refused = await reconcileTerminalHelpers(ledger, {
    prState: async () => 'terminal', end: async () => [], alive: () => false,
    cleanup: () => { throw new Error('Docker witness changed'); },
  });
  assert.match(refused.findings[0], /LEFTOVER qa-a owner writer-a ticket ticket-one: Docker witness changed/);
  assert.equal(record.stoppedAt, undefined);
});

test('an unverified or still live process is never marked stopped after PR closure', async () => {
  const ledger = { qa: { owner: 'writer-a', ticket: 'ticket-one', repo: 'acme/repo', pr: '42', ending: 'pr-terminal',
    pids: [FAKE + 103], identities: {} } };
  let signals = 0;
  const result = await reconcileTerminalHelpers(ledger, { prState: async () => 'terminal',
    end: async () => { signals += 1; return []; }, alive: () => true });
  assert.equal(signals, 1);
  assert.match(result.findings[0], /LEFTOVER qa owner writer-a ticket ticket-one/);
  assert.equal(ledger.qa.stoppedAt, undefined);
});

test('a reused live PID is foreign and does not block owned Docker reconciliation', async () => {
  const pid = FAKE + 104;
  const ledger = { qa: { owner: 'writer-a', ticket: 'ticket-one', repo: 'acme/repo', pr: '42', ending: 'pr-terminal',
    pids: [pid], identities: { [pid]: 'old process birth' },
    dockerResources: { project: 'qa-owned', containers: [], volumes: [], networks: [] } } };
  let cleaned = 0;
  const result = await reconcileTerminalHelpers(ledger, { prState: async () => 'terminal',
    end: async () => [], alive: () => true, identityOf: () => 'new foreign process birth',
    cleanup: () => { cleaned += 1; } });
  assert.deepEqual(result.findings, []);
  assert.equal(cleaned, 1);
  assert.ok(ledger.qa.stoppedAt);
  assert.deepEqual(orphans({ qa: { stoppedAt: 'now', pids: [pid], identities: { [pid]: 'old process birth' } } },
    () => true, () => 'new foreign process birth'), []);
});

test('a Docker inspect read error reports a leftover and keeps the terminal helper active', async () => {
  const id = 'a'.repeat(64);
  const ledger = { qa: { owner: 'writer-a', ticket: 'ticket-one', repo: 'acme/repo', pr: '42', ending: 'pr-terminal',
    dockerResources: { project: null, containers: [{ id, created: '2026-10-29T00:00:00Z', project: 'qa-owned' }],
      volumes: [], networks: [] } } };
  const result = await reconcileTerminalHelpers(ledger, { prState: async () => 'terminal', end: async () => [], alive: () => false,
    cleanup: (resources) => removeOwnedDockerResources(resources, { run: ([, action]) => action === 'inspect'
      ? { status: 1, stderr: 'daemon read failed' } : { status: 0, stdout: '' } }) });
  assert.match(result.findings[0], /LEFTOVER qa owner writer-a ticket ticket-one: Docker container inspect failed/);
  assert.equal(ledger.qa.stoppedAt, undefined);
  assert.ok(ledger.qa.dockerResources);
});

test('unknown endings and an uncaptured Compose project cannot reach stopped', (t) => {
  const dir = tempDir(t);
  const unknown = run([dir, 'start', 'qa', '--ending', 'whenever']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /ending/);
  writeFileSync(path.join(dir, 'helpers.json'), JSON.stringify({ qa: { startedAt: '2026-10-29T00:00:00Z',
    owner: 'writer-a', ticket: 'ticket-one', project: 'qa-owned', ending: 'pr-terminal' } }));
  const stopped = run([dir, 'stopped', 'qa']);
  assert.equal(stopped.status, 2);
  assert.match(stopped.stderr, /resources|witness/i);
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'helpers.json'), 'utf8')).qa.stoppedAt, undefined);
});

test('terminal reconciliation refuses a Compose project without captured resources', async () => {
  const ledger = { qa: { startedAt: '2026-10-29T00:00:00Z', owner: 'writer-a', ticket: 'ticket-one',
    repo: 'acme/repo', pr: '42', project: 'qa-owned', ending: 'pr-terminal' } };
  const result = await reconcileTerminalHelpers(ledger, { prState: async () => 'terminal', end: async () => [], alive: () => false });
  assert.match(result.findings[0], /LEFTOVER qa owner writer-a ticket ticket-one:.*resources|witness/i);
  assert.equal(ledger.qa.stoppedAt, undefined);
});

test('fleet status lists private pending e2e cleanup with owner and ticket', (t) => {
  const dir = tempDir(t);
  const lockDir = path.join(dir, 'locks', 'e2e-stack');
  const pending = path.join(path.dirname(lockDir), 'e2e-cleanup-token.json');
  mkdirSync(path.dirname(lockDir), { recursive: true });
  writeFileSync(pending, JSON.stringify({ project: 'qa-owned', owner: { worktree: 'writer-a', ticket: 'ticket-one' },
    resources: { project: 'qa-owned', containers: [], volumes: [], networks: [] } }));
  const status = run([dir, 'status', '--e2e-lock-dir', lockDir]);
  assert.equal(status.status, 1);
  assert.match(status.stdout, /LEFTOVER .*owner writer-a ticket ticket-one.*pending e2e cleanup/i);
  rmSync(pending);
  assert.equal(run([dir, 'status', '--e2e-lock-dir', lockDir]).status, 0);
});

test('fleet status hides only the cleanup record for the same live lock owner birth', (t) => {
  const dir = tempDir(t);
  const lockDir = path.join(dir, 'locks', 'e2e-stack');
  const pending = path.join(path.dirname(lockDir), 'e2e-cleanup-current-token.json');
  const owner = { pid: 4242, token: 'current-token', identity: 'birth-a', worktree: 'writer-a', ticket: 'ticket-one' };
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify(owner));
  writeFileSync(pending, JSON.stringify({ project: 'qa-owned', owner }));
  const current = { alive: () => true, identityOf: () => 'birth-a' };
  assert.deepEqual(pendingE2eCleanups(lockDir, current), [], 'the current run is not a leftover');
  assert.equal(pendingE2eCleanups(lockDir, { alive: () => true, identityOf: () => 'birth-b' }).length, 1, 'pid reuse fails closed');
  assert.equal(pendingE2eCleanups(lockDir, { alive: () => false, identityOf: () => null }).length, 1, 'dead owner stays visible');
  writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ ...owner, pid: 4343, token: 'other-token' }));
  assert.equal(pendingE2eCleanups(lockDir, current).length, 1, 'a different live lock stays visible');
  writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify(owner));
  writeFileSync(pending, JSON.stringify({ project: 'qa-owned', owner: { ...owner, identity: undefined } }));
  assert.equal(pendingE2eCleanups(lockDir, current).length, 1, 'missing birth identity fails closed');
  writeFileSync(pending, JSON.stringify({ project: 'qa-owned', owner }));
  rmSync(lockDir, { recursive: true, force: true });
  assert.equal(pendingE2eCleanups(lockDir, current).length, 1, 'missing lock stays visible');
});

test('fleet lifecycle status names the owner and ticket when cleanup proof is incomplete', (t) => {
  const dir = tempDir(t);
  writeFileSync(path.join(dir, 'helpers.json'), JSON.stringify({ qa: {
    startedAt: '2026-10-29T00:00:00Z', owner: 'writer-a', ticket: 'ticket-one',
    ending: 'pr-terminal', pr: '42',
  } }));
  const result = run([dir, 'status']);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /LEFTOVER qa owner writer-a ticket ticket-one: missing ending or ownership record/);
});
const waitUntil = async (predicate) => {
  for (let i = 0; i < 100 && !predicate(); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  return predicate();
};

test('a helper whose result was accepted and that still runs is a stop candidate', (t) => {
  const dir = tempDir(t);
  const source = path.join(dir, 'source');
  mkdirSync(source);
  execFileSync('git', ['init', '-q', '-b', 'review', source]);
  writeFileSync(path.join(source, 'app.txt'), 'source\n');
  execFileSync('git', ['-C', source, 'add', '.']);
  execFileSync('git', ['-C', source, '-c', 'user.email=fixture.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'base']);
  const capabilities = path.join(dir, 'capabilities.json');
  writeFileSync(capabilities, '[]\n');
  const definition = path.join(dir, 'review-a.md');
  writeFileSync(definition, '---\nname: review-a\n---\n');
  const brief = path.join(dir, 'prompts', 'review-a-01.md');
  mkdirSync(path.dirname(brief));
  writeFileSync(brief, reviewBrief(dir));
  assert.equal(run([dir, 'start', 'review-a', '--kind', 'reviewer', '--brief', 'prompts/review-a-01.md', '--worktree', source,
    '--worker-id', 'native-reviewer-a', '--role', 'review-a', '--agent-definition', definition,
    '--capabilities', capabilities, '--now', '2026-10-21T10:00:00Z']).status, 0);
  assert.equal(run([dir, 'start', 'review-b', '--now', '2026-10-21T10:00:00Z']).status, 0);
  const helper = JSON.parse(readFileSync(path.join(dir, 'helpers.json'), 'utf8'))['review-a'];
  const deliverable = path.join(dir, 'final.md');
  writeFileSync(deliverable, `final review\n${finalMarker(helper, { sessionId: 's-1', turnId: 't-1' })}\n`);
  const report = path.join(dir, 'final.json');
  assert.equal(run([dir, 'final', 'review-a', '--deliverable', deliverable, '--session-id', 's-1', '--turn-id', 't-1', '--out', report]).status, 0);
  assert.equal(run([dir, 'accepted', 'review-a', '--report', report, '--now', '2026-10-21T10:10:00Z']).status, 0);
  const busy = run([dir, 'status', '--now', '2026-10-21T10:20:00Z']);
  assert.equal(busy.status, 1);
  assert.match(busy.stdout, /^STOP review-a accepted 10m ago; relaunch from prompts\/review-a-01\.md$/m);
  assert.match(busy.stdout, /helpers: 2 active, 1 to stop/);
  assert.equal(run([dir, 'status', '--now', '2026-10-21T10:12:00Z']).status, 0, 'inside the idle window');
  assert.equal(run([dir, 'stopped', 'review-a', '--now', '2026-10-21T10:21:00Z']).status, 0);
  assert.equal(run([dir, 'status', '--now', '2026-10-21T10:30:00Z']).status, 0);
  assert.deepEqual(stopCandidates({ x: { startedAt: 'a' } }, Date.now()), [], 'a running helper with no accepted result is not idle');
});

test('an interrupted reviewer closes through recorded abandonment without becoming accepted', (t) => {
  const dir = tempDir(t);
  const source = path.join(dir, 'source-abandoned');
  mkdirSync(source);
  execFileSync('git', ['init', '-q', '-b', 'review', source]);
  writeFileSync(path.join(source, 'app.txt'), 'source\n');
  execFileSync('git', ['-C', source, 'add', '.']);
  execFileSync('git', ['-C', source, '-c', 'user.email=fixture.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'base']);
  const capabilities = path.join(dir, 'abandoned-capabilities.json'); writeFileSync(capabilities, '[]\n');
  const definition = path.join(dir, 'abandoned-review.md'); writeFileSync(definition, '---\nname: review-abandoned\n---\n');
  const brief = path.join(dir, 'abandoned-brief.md'); writeFileSync(brief, reviewBrief(dir));
  assert.equal(run([dir, 'start', 'review-abandoned', '--kind', 'reviewer', '--brief', brief, '--worktree', source,
    '--worker-id', 'native-reviewer-abandoned', '--role', 'review-abandoned', '--agent-definition', definition,
    '--capabilities', capabilities]).status, 0);
  assert.match(run([dir, 'stopped', 'review-abandoned']).stderr, /no accepted final deliverable or recorded abandonment/);
  assert.equal(run([dir, 'abandoned', 'review-abandoned', '--reason', 'operator changed the review model']).status, 0);
  assert.equal(run([dir, 'stopped', 'review-abandoned']).status, 0);
  const entry = JSON.parse(readFileSync(path.join(dir, 'helpers.json'), 'utf8'))['review-abandoned'];
  assert.equal(entry.abandonReason, 'operator changed the review model');
  assert.ok(entry.abandonedAt && entry.stoppedAt);
  assert.equal(entry.acceptedAt, undefined, 'abandonment never counts as an accepted review');
});

test('history attribution refuses a shallow clone', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).stdout.trim();
  git('init', '--quiet');
  writeFileSync(path.join(dir, 'route.ts'), '1\n');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'create route');
  const created = git('rev-parse', 'HEAD');
  writeFileSync(path.join(dir, 'route.ts'), '2\n');
  git('commit', '--quiet', '-am', 'change route');
  assert.deepEqual(historyOrigin(dir, 'route.ts'), { commit: created, subject: 'create route' });
  writeFileSync(path.join(dir, '.git', 'shallow'), `${git('rev-parse', 'HEAD')}\n`);
  assert.match(historyOrigin(dir, 'route.ts').reason, /shallow/);
});

test('stopping a helper ends the processes it recorded, and a stopped helper with live processes is an orphan', async (t) => {
  const dir = tempDir(t);
  const server = child(t, 'sleep', ['60']);
  assert.equal(run([dir, 'start', 'qa-a']).status, 0);
  assert.equal(run([dir, 'pid', 'qa-a', String(server), String(server)]).status, 0);
  assert.equal(run([dir, 'stopped', 'qa-a', '--grace-seconds', '5']).status, 0);
  assert.ok(await waitUntil(() => !isAlive(server)), 'the recorded dev server is gone');
  assert.equal(run([dir, 'status']).status, 0);

  const left = child(t, 'sleep', ['60']);
  assert.deepEqual(orphans({ 'qa-b': { stoppedAt: 'x', pids: [left], identities: { [left]: 'owned' } }, 'qa-c': { pids: [left] } },
    () => true, () => 'owned'), [{ name: 'qa-b', pids: [left] }]);
  assert.deepEqual(orphans({ '#stacks': { s: { guide: 'g' } } }), []);
});

test('a process that ignores SIGTERM is killed after the grace; a survivor keeps the helper unstopped', async (t) => {
  const dir = tempDir(t);
  const stubborn = child(t, process.execPath, ['-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"]);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(run([dir, 'start', 'qa-d']).status, 0);
  assert.equal(run([dir, 'pid', 'qa-d', String(stubborn)]).status, 0);
  const stopped = run([dir, 'stopped', 'qa-d', '--grace-seconds', '1']);
  assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
  assert.ok(await waitUntil(() => !isAlive(stubborn)));

  const ledger = path.join(dir, 'helpers.json');
  const left = child(t, 'sleep', ['60']);
  writeFileSync(ledger, JSON.stringify({ 'qa-e': { startedAt: 'x', pids: [left] },
    'qa-f': { stoppedAt: 'x', pids: [left], identities: { [left]: readIdentity(left) } } }));
  const status = run([dir, 'status']);
  assert.equal(status.status, 1);
  assert.match(status.stdout, new RegExp(`^ORPHAN qa-f ${left} still running$`, 'm'));
  assert.match(status.stdout, /helpers: 1 active, 0 to stop, 1 orphaned/);
  assert.equal(run([dir, 'pid', 'qa-e', 'abc']).status, 2);
});

test('a recorded process that exits between its liveness probe and its identity read is gone, while a live unreadable one stays pending', () => {
  const target = { pid: FAKE, identity: 'recorded birth' };
  const probes = (...answers) => () => answers.shift();
  assert.equal(pendingRecordedProcess(target, probes(true, false), () => null), false, 'reaped after the probe: not pending');
  assert.equal(pendingRecordedProcess(target, probes(true, true), () => null), true, 'still alive with an unreadable identity: cleanup is refused');
  assert.equal(pendingRecordedProcess(target, probes(true), () => 'recorded birth'), true, 'the recorded process itself is pending');
  assert.equal(pendingRecordedProcess(target, probes(true), () => 'another birth'), false, 'a reused pid is foreign, not pending');
  assert.equal(pendingRecordedProcess(target, probes(false), () => 'recorded birth'), false, 'a gone process is not pending');
});

test('a pid of 1 or lower is never recorded: signalling group 1 reaches every process the user owns', () => {
  for (const unsafe of [['1'], ['0'], ['-1'], ['-42'], ['1.5'], ['abc'], []]) {
    assert.throws(() => parsePids(unsafe), /above 1/, unsafe.join(' '));
  }
  assert.deepEqual(parsePids(['2', String(FAKE)]), [2, FAKE]);
});

test('endProcesses never signals a pid of 1 or lower, this process or its parent, even when one is recorded', async () => {
  const fake = fakeTable([]);
  const unsafe = [0, 1, -1, -42, Number.NaN, 1.5, process.pid, process.ppid].map((pid) => ({ pid, group: true }));
  assert.deepEqual(await endProcesses(unsafe, 0, { kill: fake.kill, groupOf: fake.groupOf, identityOf: fake.identityOf }), []);
  assert.deepEqual(fake.calls, [], 'not even a liveness probe');
});

test('endProcesses signals a pid alone unless it was recorded as a group the helper spawned and still leads', async () => {
  const fake = fakeTable([
    { pid: FAKE + 1, pgid: FAKE + 1, state: 'alive' },
    { pid: FAKE + 2, pgid: FAKE + 1, state: 'alive' },
    { pid: FAKE + 3, pgid: FAKE + 3, state: 'alive' },
    { pid: FAKE + 4, pgid: FAKE + 3, state: 'alive' },
    { pid: FAKE + 5, pgid: FAKE + 9, state: 'alive' },
    { pid: FAKE + 6, pgid: FAKE + 9, state: 'alive' },
  ]);
  const survivors = await endProcesses(
    [recorded(FAKE + 1, false), recorded(FAKE + 3, true), recorded(FAKE + 5, true)],
    0,
    { kill: fake.kill, groupOf: fake.groupOf, identityOf: fake.identityOf }
  );
  assert.deepEqual(survivors, []);
  assert.deepEqual(fake.sent(), [
    [FAKE + 1, 'SIGTERM'],
    [-(FAKE + 3), 'SIGTERM'],
    [FAKE + 5, 'SIGTERM'],
  ]);
  assert.equal(fake.state(FAKE + 2), 'alive', 'a group leader recorded without --group is signalled alone');
  assert.equal(fake.state(FAKE + 4), 'gone', 'a recorded group that the pid still leads is ended whole');
  assert.equal(fake.state(FAKE + 6), 'alive', 'a recorded group pid that no longer leads its group is signalled alone');
});

test('endProcesses never signals a pid the system says is not ours (EPERM), and does not count it as a survivor', async () => {
  const fake = fakeTable([{ pid: FAKE + 7, pgid: FAKE + 7, state: 'foreign' }]);
  assert.deepEqual(await endProcesses([recorded(FAKE + 7, true)], 0, { kill: fake.kill, groupOf: fake.groupOf, identityOf: fake.identityOf }), []);
  assert.deepEqual(fake.sent(), []);
  assert.equal(isAlive(FAKE + 7), false, 'a fake pid above pid_max does not exist');
});

test('a reused pid whose start time or command differs from the record is never signalled', async () => {
  const fake = fakeTable([{ pid: FAKE + 10, pgid: FAKE + 30, state: 'alive', identity: 'Wed Oct 21 16:00:01 2026 /Applications/Slack.app/Contents/MacOS/Slack' }]);
  const targets = [recorded(FAKE + 10, false, 'Wed Oct 21 15:00:00 2026 node dev-server.js')];
  assert.deepEqual(await endProcesses(targets, 0, { kill: fake.kill, groupOf: fake.groupOf, identityOf: fake.identityOf }), []);
  assert.deepEqual(fake.sent(), []);
  assert.equal(fake.state(FAKE + 10), 'alive');
});

test('a reused pid that now leads its own group, as a launchd app does, is never group-killed', async () => {
  const fake = fakeTable([
    { pid: FAKE + 11, pgid: FAKE + 11, state: 'alive', identity: 'Wed Oct 21 16:05:00 2026 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
    { pid: FAKE + 12, pgid: FAKE + 11, state: 'alive', identity: 'Wed Oct 21 16:05:01 2026 Google Chrome Helper' },
  ]);
  const targets = [recorded(FAKE + 11, true, 'Wed Oct 21 15:00:00 2026 sh -c next dev')];
  assert.deepEqual(await endProcesses(targets, 0, { kill: fake.kill, groupOf: fake.groupOf, identityOf: fake.identityOf }), []);
  assert.deepEqual(fake.sent(), []);
  assert.equal(fake.state(FAKE + 12), 'alive', 'the app and its group are untouched');
});

test('a record with no identity, as an older ledger has, is never signalled', async () => {
  const fake = fakeTable([{ pid: FAKE + 13, pgid: FAKE + 13, state: 'alive' }]);
  for (const identity of [undefined, '', null]) {
    assert.deepEqual(await endProcesses([{ pid: FAKE + 13, group: true, identity }], 0, { kill: fake.kill, groupOf: fake.groupOf, identityOf: fake.identityOf }), []);
  }
  assert.deepEqual(fake.sent(), []);
  assert.equal(fake.state(FAKE + 13), 'alive');
});

test('identity is read again before every signal: a pid reused during the grace gets no SIGKILL', async () => {
  const fake = fakeTable([{ pid: FAKE + 14, pgid: FAKE + 40, state: 'alive', reusedOnTerm: 'Wed Oct 21 16:10:00 2026 /Applications/iTerm.app/Contents/MacOS/iTerm2' }]);
  assert.deepEqual(await endProcesses([recorded(FAKE + 14, false)], 0, { kill: fake.kill, groupOf: fake.groupOf, identityOf: fake.identityOf }), []);
  assert.deepEqual(fake.sent(), [[FAKE + 14, 'SIGTERM']]);
  assert.equal(fake.state(FAKE + 14), 'alive', 'the app now holding the pid is not killed');
});

test('pid preserves the raw start time and command identity format and refuses one it cannot read', (t) => {
  const dir = tempDir(t);
  const server = child(t, 'sleep', ['60']);
  assert.equal(run([dir, 'pid', 'qa-i', String(server)]).status, 0);
  const identity = JSON.parse(readFileSync(path.join(dir, 'helpers.json'), 'utf8'))['qa-i'].identities[server];
  assert.match(identity, /sleep 60/);
  assert.equal(identity, readIdentity(server));
  const refused = run([dir, 'pid', 'qa-j', String(FAKE + 15)]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /cannot read the start time and command/);
});

test('a pre-upgrade raw process identity still matches through the default stopped path', (t) => {
  const dir = tempDir(t);
  const server = child(t, 'sleep', ['60']);
  const identity = readIdentity(server);
  assert.match(identity, /sleep 60/);
  writeFileSync(path.join(dir, 'helpers.json'), JSON.stringify({ qa: {
    startedAt: '2026-10-29T00:00:00Z', pids: [server], identities: { [server]: identity },
  } }));
  const stopped = run([dir, 'stopped', 'qa', '--grace-seconds', '2']);
  assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
  assert.ok(JSON.parse(readFileSync(path.join(dir, 'helpers.json'), 'utf8')).qa.stoppedAt);
});

test('stopping a helper recorded with --group ends its whole process group', { timeout: 30_000 }, async (t) => {
  const dir = tempDir(t);
  const { leader, member } = await groupLeader(t, dir);
  assert.equal(run([dir, 'start', 'qa-h']).status, 0);
  assert.equal(run([dir, 'pid', 'qa-h', String(leader), '--group']).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'helpers.json'), 'utf8'))['qa-h'].groups, [leader]);
  const stopped = run([dir, 'stopped', 'qa-h', '--grace-seconds', '5']);
  assert.equal(stopped.status, 0, stopped.stdout + stopped.stderr);
  assert.ok(await waitUntil(() => !isAlive(leader)), 'the leader is gone');
  assert.ok(await waitUntil(() => !isAlive(member)), 'the process it started in its group is gone');
});

test('a stack handed to a human cannot be used by another helper until it is released', (t) => {
  const dir = tempDir(t);
  assert.equal(run([dir, 'hand', 'preview-3000', '--to', 'qa-guide-12']).status, 0);
  const refused = run([dir, 'start', 'qa-rerun', '--stack', 'preview-3000']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /handed to qa-guide-12; launch this helper on its own stack/);
  assert.equal(run([dir, 'start', 'qa-rerun', '--stack', 'qa-rerun-own']).status, 0);
  assert.equal(run([dir, 'hand', 'x']).status, 2, 'hand needs a guide');
  assert.equal(run([dir, 'unhand', 'preview-3000']).status, 0);
  assert.equal(run([dir, 'start', 'qa-rerun-2', '--stack', 'preview-3000']).status, 0);
  const status = run([dir, 'status']);
  assert.match(status.stdout, /helpers: 2 active, 0 to stop, 0 orphaned/);
});
