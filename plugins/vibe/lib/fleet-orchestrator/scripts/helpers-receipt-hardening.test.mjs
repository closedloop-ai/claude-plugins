import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LoadBasis, loadedSkillEvidence } from '../../vibe/scripts/loaded-skill.mjs';
import { finalMarker } from './helpers.mjs';
import { reviewBrief } from '../../handoff/scripts/review-context-test-support.mjs';
import { vibeRoot } from '../../../shared/vibe-install.mjs';

// ISS-14552 receipt hardening moved to ISS-14476 (AC-88): direct helper transitions through the real helper CLI.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const run = (args) => spawnSync(process.execPath, [path.join(HERE, 'helpers.mjs'), ...args], { encoding: 'utf8' });
const ledger = (dir) => JSON.parse(readFileSync(path.join(dir, 'helpers.json'), 'utf8'));

/** A registered review helper in a fresh program, with its brief, worktree, definition and capabilities. */
function registered(t, { name = 'reviewer', kind = 'reviewer', role = kind, runtime = 'claude', workerId = 'native-reviewer-1', research = false, change = null } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-receipts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const load = loadedSkillEvidence('test', 'claude', vibeRoot(), 'fleet-orchestrator', LoadBasis.HookObserved);
  writeFileSync(path.join(dir, 'plugin-version.json'), JSON.stringify({ status: 'current', runtime: 'claude', checkedAt: 'now', loadedSkill: load, harnesses: [] }));
  const worktree = path.join(dir, 'source');
  mkdirSync(worktree);
  execFileSync('git', ['init', '-q', '-b', 'review', worktree]);
  writeFileSync(path.join(worktree, 'app.txt'), 'source\n');
  execFileSync('git', ['-C', worktree, 'add', '.']);
  execFileSync('git', ['-C', worktree, '-c', 'user.email=fixture.invalid', '-c', 'user.name=Test', 'commit', '-qm', 'base']);
  if (change) {
    const git = (...args) => execFileSync('git', ['-C', worktree, '-c', 'user.email=fixture.invalid', '-c', 'user.name=Test', ...args]);
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    mkdirSync(path.dirname(path.join(worktree, change)), { recursive: true });
    writeFileSync(path.join(worktree, change), 'export {};\n');
    git('add', '.');
    git('commit', '-qm', 'change');
  }
  const file = (base, text) => { const target = path.join(dir, base); writeFileSync(target, text); return target; };
  const started = run([dir, 'start', name, '--kind', kind, '--runtime', runtime, '--brief', file('brief.md', reviewBrief(dir, 'Review the current diff.')), '--worktree', worktree,
    ...(research ? ['--research'] : []), '--worker-id', workerId, '--role', role, '--agent-definition', file('definition.md', `---\nname: ${role}\n---\n`), '--capabilities', file('capabilities.json', '[]\n')]);
  assert.equal(started.status, 0, started.stderr);
  const helper = ledger(dir)[name];
  const completionEvent = (sessionId, turnId = 'turn-1') => file(`thread-${sessionId}.json`,
    JSON.stringify({ thread: { id: sessionId, turns: [] } }) + '\n' + JSON.stringify({ thread: { id: sessionId, turns: [{ id: turnId, status: 'completed' }] } }));
  const final = (body, { sessionId = 'session-1', turnId = 'turn-1', event = null, out = 'final.json' } = {}) => {
    const deliverable = file('deliverable.md', body);
    return { out: path.join(dir, out), result: run([dir, 'final', name, '--deliverable', deliverable, '--session-id', sessionId, '--turn-id', turnId,
      ...(event ? ['--completion-event', event] : []), '--out', path.join(dir, out)]) };
  };
  return { dir, name, helper, final, completionEvent, file, marker: (completion = { sessionId: 'session-1', turnId: 'turn-1' }) => finalMarker(helper, completion) };
}

test('AC-88 R33 a direct helper finalizes only on an exact last FINAL marker line', (t) => {
  for (const body of [(m) => `findings\n${m} extra\n`, (m) => `findings\nnote ${m}\n`, (m) => `findings\n${m}  \n`, (m) => `findings\n${m}\nmore\n`]) {
    const h = registered(t);
    const { result } = h.final(body(h.marker()));
    assert.notEqual(result.status, 0, 'an inexact marker line never finalizes');
    assert.match(result.stderr, /exact FINAL marker/);
  }
  const crlf = registered(t);
  assert.equal(crlf.final(`findings\r\n${crlf.marker()}\r\n`).result.status, 0, 'a CRLF marker line is the same exact line');
});

test('AC-88 R34 abandonment is terminal: an abandoned helper never finalizes or accepts, and a real acceptance keeps its time', (t) => {
  const early = registered(t);
  assert.equal(run([early.dir, 'abandoned', early.name, '--reason', 'operator changed the review model']).status, 0);
  assert.notEqual(early.final(`findings\n${early.marker()}\n`).result.status, 0, 'an abandoned helper cannot finalize');

  const late = registered(t);
  const finalized = late.final(`findings\n${late.marker()}\n`);
  assert.equal(finalized.result.status, 0, finalized.result.stderr);
  assert.equal(run([late.dir, 'abandoned', late.name, '--reason', 'superseded']).status, 0);
  assert.notEqual(run([late.dir, 'accepted', late.name, '--report', finalized.out]).status, 0, 'a finalized but abandoned helper cannot be accepted');

  const kept = registered(t);
  const report = kept.final(`findings\n${kept.marker()}\n`).out;
  assert.equal(run([kept.dir, 'accepted', kept.name, '--report', report]).status, 0);
  const acceptedAt = ledger(kept.dir)[kept.name].acceptedAt;
  assert.equal(run([kept.dir, 'stopped', kept.name]).status, 0);
  assert.equal(run([kept.dir, 'accepted', kept.name, '--report', report]).status, 0, 'an unchanged accepted report can be retried after stop');
  assert.equal(ledger(kept.dir)[kept.name].acceptedAt, acceptedAt, 'the retry keeps the original acceptance time');
});

test('a Claude visual critic can finalize and accept its exact findings from a completed runtime result', (t) => {
  const h = registered(t, { kind: 'critic', role: 'visual-qa-critic', runtime: 'claude', workerId: 'critic-session' });
  const findings = h.file('findings.json', JSON.stringify({ head: h.helper.source.head, findings: [] }));
  const completion = { type: 'result', subtype: 'success', is_error: false, permission_denials: [],
    result: findings, session_id: 'critic-session', uuid: 'completed-turn' };
  const args = { sessionId: completion.session_id, turnId: completion.uuid };
  const foreign = h.file('foreign.json', JSON.stringify({ ...completion, session_id: 'another-session' }));
  assert.notEqual(h.final(findings + '\n', { ...args, event: foreign }).result.status, 0);
  const event = h.file('completed.json', JSON.stringify(completion));
  const finalized = h.final(findings + '\n', { ...args, event });
  assert.equal(finalized.result.status, 0, finalized.result.stderr);
  const accepted = run([h.dir, 'accepted', h.name, '--report', finalized.out]);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(ledger(h.dir)[h.name].report.path, /\/final\.json$/);
});

test('ISS-16244 finalizing a visual critic warns about each capture the merge guard would refuse', (t) => {
  const h = registered(t, { kind: 'critic', role: 'visual-qa-critic', runtime: 'claude', workerId: 'critic-session', change: 'apps/app/header.tsx' });
  writeFileSync(path.join(h.dir, 'source', '.git', 'vibe-session.json'), JSON.stringify({ branch: 'review',
    provider: { state: 'bound', name: 'vibe-closedloop-provider', capabilities: ['recipes'], root: path.resolve(HERE, '../../../../vibe-closedloop-provider') } }));
  const finish = (record, out) => {
    const findings = h.file('findings.json', JSON.stringify(record));
    const event = h.file('completed.json', JSON.stringify({ type: 'result', subtype: 'success', is_error: false, permission_denials: [],
      result: findings, session_id: 'critic-session', uuid: out }));
    return h.final(findings + '\n', { sessionId: 'critic-session', turnId: out, event, out }).result;
  };
  const uncaptured = finish({ head: h.helper.source.head, findings: [] }, 'uncaptured.json');
  assert.equal(uncaptured.status, 0, 'a gap never stops the critic: ' + uncaptured.stderr);
  assert.match(uncaptured.stderr, /Warning: visual-qa-critic: visual QA needs captured rounds[\s\S]*capture it before accepting this report/);
  const read = JSON.parse(readFileSync(path.join(h.dir, 'uncaptured.json'), 'utf8'));
  assert.match(read.reviewWarnings.join(), /needs captured rounds/, 'the report keeps the warning');
});

test('AC-88 R27 a Codex helper finalizes only with a completed turn from its own registered thread', (t) => {
  const foreign = registered(t, { name: 'codex-reviewer', runtime: 'codex', workerId: 'codex-thread-1' });
  const other = { sessionId: 'codex-thread-2', turnId: 'turn-1' };
  const refused = foreign.final(`findings\n${foreign.marker(other)}\n`, { sessionId: other.sessionId, event: foreign.completionEvent(other.sessionId) });
  assert.notEqual(refused.result.status, 0, 'a completed turn of another thread is refused');

  const own = registered(t, { name: 'codex-reviewer', runtime: 'codex', workerId: 'codex-thread-1' });
  const mine = { sessionId: 'codex-thread-1', turnId: 'turn-1' };
  const accepted = own.final(`findings\n${own.marker(mine)}\n`, { sessionId: mine.sessionId, event: own.completionEvent(mine.sessionId) });
  assert.equal(accepted.result.status, 0, accepted.result.stderr);
  assert.equal(run([own.dir, 'accepted', own.name, '--report', accepted.out]).status, 0, 'the registered thread finalizes and is accepted');
});

test('AC-88 a visual critic report whose findings file is replaced after finalization is never accepted', (t) => {
  const critic = registered(t, { name: 'critic', kind: 'critic', role: 'visual-qa-critic' });
  const findings = critic.file('findings.json', JSON.stringify({ head: 'a'.repeat(40), findings: [] }));
  const finalized = critic.final(`${findings}\n${critic.marker()}\n`);
  assert.equal(finalized.result.status, 0, finalized.result.stderr);
  writeFileSync(findings, JSON.stringify({ head: 'a'.repeat(40), findings: [{ id: 'F1' }] }));
  const refused = run([critic.dir, 'accepted', critic.name, '--report', finalized.out]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /visual critic findings changed since finalization/);
});

test('AC-88 a completion page changed after finalization is never accepted, so the page read is the page fingerprinted', (t) => {
  const reviewer = registered(t);
  const event = reviewer.completionEvent('session-1');
  const finalized = reviewer.final(`findings\n${reviewer.marker()}\n`, { event });
  assert.equal(finalized.result.status, 0, finalized.result.stderr);
  writeFileSync(event, JSON.stringify({ thread: { id: 'session-1', turns: [{ id: 'turn-1', status: 'completed' }] } }) + '\n');
  assert.notEqual(run([reviewer.dir, 'accepted', reviewer.name, '--report', finalized.out]).status, 0);
});

test('an accepted helper can be marked stopped after its source moved on, its checkout went or its definition was uninstalled', (t) => {
  const accepted = () => {
    const h = registered(t);
    const { out, result } = h.final(`findings\n${h.marker()}\n`);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(run([h.dir, 'accepted', h.name, '--report', out]).status, 0);
    return h;
  };
  const gone = { source: (h) => writeFileSync(path.join(h.dir, 'source', 'app.txt'), 'the next change\n'),
    checkout: (h) => rmSync(path.join(h.dir, 'source'), { recursive: true }),
    definition: (h) => rmSync(path.join(h.dir, 'definition.md')) };
  for (const [what, change] of Object.entries(gone)) {
    const h = accepted();
    change(h);
    const stopped = run([h.dir, 'stopped', h.name]);
    assert.equal(stopped.status, 0, `${what}: ${stopped.stderr}`);
    assert.ok(ledger(h.dir)[h.name].stoppedAt, what);
  }
  const unaccepted = registered(t);
  gone.source(unaccepted);
  assert.notEqual(run([unaccepted.dir, 'stopped', unaccepted.name]).status, 0, 'a helper without an accepted report still cannot be stopped');
  const edited = accepted();
  gone.source(edited);
  edited.file('deliverable.md', 'changed after acceptance\n');
  assert.notEqual(run([edited.dir, 'stopped', edited.name]).status, 0, 'a changed report still cannot justify a stop');
});


test('research helper final and acceptance add separate ledger events and index the local deliverable', t => {
  const helper = registered(t, { research: true });
  const finalized = helper.final(`Retention findings for the operator.\n${helper.marker()}\n`);
  assert.equal(finalized.result.status, 0, finalized.result.stderr);
  const accept = () => run([helper.dir, 'accepted', helper.name, '--report', finalized.out]);
  assert.equal(accept().status, 0);
  assert.equal(accept().status, 0);
  const log = readFileSync(path.join(helper.dir, 'experiments.md'), 'utf8');
  const research = readFileSync(path.join(helper.dir, 'research.md'), 'utf8');
  assert.equal(log.match(/helpers\.mjs (final|accepted)/g)?.length, 2);
  assert.equal(research.match(/Retention findings/g)?.length, 2);
  for (const [, evidence] of log.matchAll(/\[evidence\]\(([^)]+)\)/g)) {
    assert.match(JSON.parse(readFileSync(path.join(helper.dir, evidence), 'utf8')).deliverable, /Retention findings/);
  }
});
