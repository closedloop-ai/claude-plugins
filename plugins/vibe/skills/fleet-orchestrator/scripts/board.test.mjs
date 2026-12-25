import { readyVisualQa } from "./board-release.mjs";
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { capturedFindings } from "../../vibe/scripts/fixtures/visual-qa-capture.mjs";
import { managedFindingsRecord, recordAcceptedCritic } from "../../../lib/vibe/scripts/visual-critic-evidence.mjs";
import { evidenceFingerprint } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { acceptRemoteCritic } from './writer-placement-test-fixture.mjs';
import { recordUsageReading } from '../../codex-fleet-monitor/scripts/usage-state.mjs';
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { providerDataOr, sessionBinding } from "../../../lib/vibe/scripts/provider.mjs";

const { LoadBasis, loadedSkillEvidence } = await vibeCore("lib/vibe/scripts/loaded-skill.mjs");
import { bindProviderInProcess, writeActiveTicketSnapshot } from "../../vibe/scripts/test-fixtures.mjs";

// Tracker checks run only with a tracker bound, so these run bound to the provider this repository ships (spawned scripts inherit it).
bindProviderInProcess(after);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..', '..', '..');
const actorLoad = (actor = 'test') => loadedSkillEvidence(actor, 'claude', PLUGIN_ROOT, 'fleet-orchestrator', LoadBasis.HookObserved);
const tempDir = (t, { initializedRulings = false } = {}) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'fleet-board-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(path.join(home, 'programs', 'p1'), { recursive: true });
  writeFileSync(path.join(home, 'current'), 'p1\n');
  const program = path.join(home, 'programs', 'p1');
  if (initializedRulings) writeFileSync(path.join(program, 'rulings.md'), '# Rulings\n');
  writeActiveTicketSnapshot(program, Array.from({ length: 9 }, (_, i) => 'ISS-' + (i + 1)));
  writeFileSync(path.join(program, 'plugin-version.json'), JSON.stringify({ status: 'current', runtime: 'claude', checkedAt: 'now', loadedSkill: actorLoad(), harnesses: [] }));
  placeLocal(t, program, 'ISS-1');
  return program;
};
const run = (args, env = {}) => spawnSync(process.execPath, [path.join(HERE, 'board.mjs'), ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
test('PR decisions reach the worker check and clear on verified terminal state', t => {
  const dir = tempDir(t);
  const pull = ['--repo', 'flock/nest', '--pr', '42'];
  const identity = [dir, 'park-pr', ...pull, '--now', '2026-12-01T09:00:00Z', '--id', 'ship'];
  const attention = path.join(dir, 'attention.md');
  writeFileSync(attention, 'Check the release notes.\n');
  const parked = run([...identity, '--text', 'Ship today?', '--recommendation', 'Wait for the checks', '--blocked', 'Release']);
  assert.equal(parked.status, 0, parked.stderr);
  assert.match(readFileSync(attention, 'utf8'), /Ship today\?[\s\S]*Recommendation: Wait for the checks[\s\S]*Unverified legacy notes[\s\S]*Check the release notes/);
  const check = () => spawnSync(process.execPath, [path.join(HERE, 'worker-check.mjs'), 'run', dir,
    '--now', '2026-12-01T09:30:00Z'], { encoding: 'utf8' }).stdout;
  assert.match(check(), /^PARKED-PR .* ship age=30m: Ship today\?$/m);
  const gh = path.join(dir, 'gh-decision');
  const verify = url => {
    writeFileSync(gh, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ number: 42, url, state: 'CLOSED' })}'\n`, { mode: 0o700 });
    return run([dir, 'close-pr-decisions', ...pull], { BOARD_GH: gh });
  };
  assert.notEqual(verify('https://github.com/flock/tree/pull/42').status, 0);
  assert.match(check(), /PARKED-PR/);
  const terminal = verify('https://github.com/flock/nest/pull/42');
  assert.equal(terminal.status, 0, terminal.stderr);
  assert.doesNotMatch(check(), /PARKED-PR/);
  assert.doesNotMatch(readFileSync(attention, 'utf8'), /Ship today/);
  assert.match(readFileSync(attention, 'utf8'), /Check the release notes/);
  writeFileSync(path.join(dir, 'pr-decisions.json'), '{');
  assert.match(check(), /^PARKED-PR-READ-FAILED /m);
});

test('lower-ranked assignments warn and proceed with or without a reason', t => {
  const dir = tempDir(t);
  const ruling = '- Ruling 2026-12-01 (operator message): "Work the assigned backlog before new work"';
  const classify = '- Ruling 2026-12-01 (operator message): "ISS-1 is new work"';
  writeFileSync(path.join(dir, 'rulings.md'), ruling + '\n' + classify + '\n');
  const added = (args) => {
    const result = run([dir, ...args]);
    assert.equal(result.status, 0, result.stderr);
  };
  added(['program-scope', '--text', JSON.stringify({ namespace: 'orchard', operatorId: 'lark',
    repositories: ['o/r'], tickets: ['ISS-1', 'ISS-2'], roots: [] })]);
  added(['priority', '--order', 'assigned-existing,new-work', '--tickets', 'o/r#pear-2', '--ruling-source', ruling]);
  added(['priority-category', 'ISS-1', '--issue-id', 'pear-1', '--repo', 'o/r', '--kind', 'new-work', '--ruling-source', classify]);
  const document = (id, slug, status) => ({ id, slug, status, assigneeId: 'lark', repo: 'o/r' });
  const fixture = path.join(dir, 'tracker.json');
  const done = { 0: { items: [], offset: 0, total: 0, hasMore: false } };
  writeFileSync(fixture, JSON.stringify({ documents: {
    'ISS-1': document('pear-1', 'ISS-1', 'IN_PROGRESS'), 'ISS-2': document('pear-2', 'ISS-2', 'TODO'),
  }, blockers: { 'pear-1': done, 'pear-2': done } }));
  const args = [dir, 'writer', 'swan', '--tickets', 'ISS-1', '--repo', 'o/r'];
  const boardFile = path.join(dir, 'board.json');
  const before = readFileSync(boardFile, 'utf8');
  const unverified = run(args, { [providerDataOr(sessionBinding(), 'tickets', 'statusLookup', null).tokenEnv]: '' });
  assert.equal(unverified.status, 0, unverified.stderr);
  assert.match(unverified.stderr, /^PRIORITY-UNVERIFIED swan: no readable worker-check snapshot/m);
  assert.doesNotMatch(unverified.stderr, /TRACKER-READ-FAILED/);
  writeFileSync(boardFile, before);
  const observedAt = new Date(Date.now() - 120_000).toISOString();
  const sweep = spawnSync(process.execPath, [path.join(HERE, 'worker-check.mjs'), 'run', dir,
    '--tracker-fixture', fixture, '--now', observedAt], { encoding: 'utf8' });
  assert.doesNotMatch(sweep.stdout, /TRACKER-READ-FAILED/);
  rmSync(fixture);
  const missing = run(args);
  assert.equal(missing.status, 0, missing.stderr);
  assert.ok(missing.stderr.includes(`(observed ${observedAt})`), missing.stderr);
  assert.match(missing.stderr, /^PRIORITY-SNAPSHOT swan: tracker snapshot age=\d+s/m);
  assert.match(missing.stderr, /^PRIORITY-OVERRIDE swan .*ISS-2.*reason: missing/m);
  const unreasoned = JSON.parse(readFileSync(boardFile, 'utf8'));
  assert.equal(Object.values(unreasoned.priorityOverrides)[0].reason, null);
  assert.deepEqual(unreasoned.writers.swan.tickets, ['ISS-1']);
  const staffedBoard = JSON.parse(before);
  const tree = path.join(dir, 'pear-checkout');
  staffedBoard.writers.finch = { repo: 'o/r', tickets: ['ISS-2'], worktree: tree, runtime: 'claude', where: 'local' };
  writeFileSync(boardFile, JSON.stringify(staffedBoard));
  const sessionDir = path.join(dir, 'sessions');
  const turns = path.join(sessionDir, 'finch.claude', 'turns');
  mkdirSync(turns, { recursive: true });
  writeFileSync(path.join(sessionDir, 'finch.json'), JSON.stringify({ runtime: 'claude', cwd: tree, threadId: 'fixture-thread' }));
  writeFileSync(path.join(turns, '1764547200000-start.jsonl'), '{"type":"result","subtype":"success"}\n');
  const staffed = run(args);
  assert.equal(staffed.status, 0, staffed.stderr);
  assert.doesNotMatch(staffed.stderr, /PRIORITY-OVERRIDE/);
  writeFileSync(boardFile, before);
  const recorded = run([...args, '--priority-reason', 'Restore the release builder']);
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.match(recorded.stderr, /reason: Restore the release builder/);
  const board = JSON.parse(readFileSync(path.join(dir, 'board.json'), 'utf8'));
  assert.equal(board.priority.ruling, ruling);
  const [override] = Object.values(board.priorityOverrides);
  assert.deepEqual(override.higher, ['o/r#pear-2']);
  assert.equal(override.reason, 'Restore the release builder');
  const note = run([dir, 'priority-note', 'swan'], { [providerDataOr(sessionBinding(), 'tickets', 'statusLookup', null).tokenEnv]: '' });
  assert.equal(note.status, 0, note.stderr);
  assert.match(note.stderr, /^PRIORITY-OVERRIDE swan .*ISS-2/m);
  assert.deepEqual(JSON.parse(readFileSync(boardFile, 'utf8')), board);
});
// Every new board writer needs its ticket's recorded placement (writer-placement.mjs); these cases start writers on ISS-1, placed local.
const placeLocal = (t, dir, ticket) => {
  const evidence = mkdtempSync(path.join(os.tmpdir(), 'fleet-board-placement-'));
  t.after(() => rmSync(evidence, { recursive: true, force: true }));
  writeFileSync(path.join(evidence, 'placement.json'), JSON.stringify({ codeOnly: false, needsRunningApp: true, localEvidence: ['web screenshots'] }));
  const candidates = path.join(evidence, 'candidates.json');
  const tickets = Array.from({ length: 8 }, (_, i) => ({ slug: 'ISS-' + (i + 1), repo: 'o/r', files: ['file-' + i], surfaces: [] }));
  writeFileSync(candidates, JSON.stringify({ tickets }));
  const recorded = run([dir, 'placement', ticket, '--evidence', path.join(evidence, 'placement.json'), '--candidates', candidates]);
  assert.equal(recorded.status, 0, recorded.stderr);
};

test("board status is readable while provider connections await probes", t => {
  // A flat work directory keeps this status check read-only.
  const dir = mkdtempSync(path.join(os.tmpdir(), "board-unprobed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const conversation = "unprobed-board-fixture";
  const file = path.join(os.homedir(), ".codex", "vibe", "plugin-version", conversation + ".json");
  writeFileSync(file, JSON.stringify({ provider: { state: "unprobed", name: "fixture-provider", capabilities: [] } }));
  t.after(() => rmSync(file, { force: true }));
  const result = run([dir, "status"], { CLAUDE_CODE_SESSION_ID: conversation });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /^TRACKER-STATUS-UNCHECKED .*connection states/m);
  assert.match(result.stdout, /^board: 0 writers/m);
});

test('AC 11 writer and fold warn, record and proceed with unverified tracker status', t => {
  const dir = tempDir(t);
  placeLocal(t, dir, 'ISS-2');
  const file = path.join(dir, 'status-audit.json');
  const pull = { url: 'https://github.com/o/r/pull/7', state: 'OPEN' };
  const snapshot = (first, second, pr = pull) => writeFileSync(file, JSON.stringify({ prds: [{ children: [
    ...(first ? [{ slug: 'ISS-1', status: first, pullRequests: [pr] }] : []),
    { slug: 'ISS-2', status: second, pullRequests: [pr] },
  ] }] }));
  const start = () => run([dir, 'writer', 'w1', '--tickets', 'ISS-1', '--repo', 'o/r', '--pr', '7']);
  const fold = () => run([dir, 'unit', 'one', '--tickets', 'ISS-1,ISS-2', '--writer', 'w1']);
  const board = () => JSON.parse(readFileSync(path.join(dir, 'board.json'), 'utf8'));
  const warned = (result, slug, status) => {
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, new RegExp(`^Warning \\[ASSIGNMENT_STATUS_UNVERIFIED\\]: ${slug} is ${status}.*IN_PROGRESS`, 'm'));
    const last = readFileSync(path.join(dir, 'vibe-policy-advisories.jsonl'), 'utf8').trim().split('\n').at(-1);
    assert.match(JSON.parse(last).found, new RegExp(`^${slug} is ${status}`));
    assert.equal(JSON.parse(last).code, 'ASSIGNMENT_STATUS_UNVERIFIED');
  };
  // The 2026-12-11 advisory ruling replaces the old tracker admission failures.
  snapshot(null, 'IN_PROGRESS');
  warned(start(), 'ISS-1', 'unread');
  assert.deepEqual(board().writers.w1.tickets, ['ISS-1']);
  for (const status of ['TRIAGE', 'BACKLOG', 'TODO', 'BLOCKED']) {
    snapshot(status, 'IN_PROGRESS');
    warned(start(), 'ISS-1', status);
  }
  snapshot('IN_REVIEW', 'TODO', { ...pull, state: 'CLOSED' });
  warned(start(), 'ISS-1', 'IN_REVIEW');
  snapshot('IN_REVIEW', 'TODO', { ...pull, url: 'https://github.com/other/r/pull/8' });
  assert.doesNotMatch(start().stderr, /ASSIGNMENT_STATUS_UNVERIFIED/);
  const boardFile = path.join(dir, 'board.json');
  const beforeFold = readFileSync(boardFile, 'utf8');
  warned(fold(), 'ISS-2', 'TODO');
  assert.deepEqual(board().units.one.tickets, ['ISS-1', 'ISS-2']);
  writeFileSync(boardFile, beforeFold);
  snapshot('IN_PROGRESS', 'IN_REVIEW', { ...pull, state: 'MERGED' });
  warned(fold(), 'ISS-2', 'IN_REVIEW');
  writeFileSync(boardFile, beforeFold);
  snapshot('IN_PROGRESS', 'IN_REVIEW');
  const admitted = fold();
  assert.equal(admitted.status, 0, admitted.stderr);
  assert.doesNotMatch(admitted.stderr, /ASSIGNMENT_STATUS_UNVERIFIED/);
  for (const status of ['TRIAGE', 'BACKLOG', 'TODO']) {
    snapshot('IN_PROGRESS', status);
    const line = new RegExp('^TICKET-NOT-IN-PROGRESS ISS-2 ' + status, 'm');
    assert.match(run([dir, 'status', '--pushed', 'w1=abc', '--threads', 'w1=0']).stdout, line);
    const audit = spawnSync(process.execPath, [path.join(HERE, 'status-audit.mjs'), '--snapshot', file, '--board', dir], { encoding: 'utf8' });
    assert.match(audit.stdout, line);
  }
  rmSync(file);
  warned(start(), 'ISS-1', 'unread');
  writeFileSync(file, "{");
  warned(start(), 'ISS-1', 'unread');
  assert.equal(run([dir, 'retire', 'w1', '--reason', 'work ended']).status, 0);
  snapshot('BACKLOG', 'TODO');
  assert.doesNotMatch(run([dir, 'status', '--pushed', 'w1=abc']).stdout, /TICKET-NOT-IN-PROGRESS/);
});

test('recorded answers admit a separation and a fold into the named existing owner', t => {
  for (const destination of ['writer', 'unit']) {
    const dir = tempDir(t, { initializedRulings: true });
    const rulings = path.join(dir, 'rulings.md');
    const record = (question, answer = 'yes') => {
      const result = spawnSync(process.execPath, [path.join(HERE, '../../handoff/scripts/rulings-check.mjs'),
        '--record-answer', '--program', rulings, '--date', '2026-12-10', '--source', 'operator message: chat',
        '--question', question, '--answer', answer], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
    };
    const workerCheck = (...args) => spawnSync(process.execPath,
      [path.join(HERE, 'worker-check.mjs'), ...args], { encoding: 'utf8' });
    placeLocal(t, dir, 'ISS-3');
    const candidates = path.join(dir, 'group.json');
    writeFileSync(candidates, JSON.stringify({ tickets: ['ISS-1', 'ISS-2', 'ISS-3'].map((slug, i) =>
      ({ slug, repo: 'o/r', files: [i === 2 ? 'file-0' : 'file-' + i], surfaces: [] })) }));
    const primary = run([dir, 'writer', 'primary', '--tickets', 'ISS-1', '--candidates', candidates]);
    assert.equal(primary.status, 0, primary.stderr);
    if (destination === 'unit') {
      const unit = run([dir, 'unit', 'sessions', '--writer', 'primary', '--tickets', 'ISS-1']);
      assert.equal(unit.status, 0, unit.stderr);
    }
    assert.equal(workerCheck('ticket', dir, 'ISS-2', '--filed').status, 0);
    assert.match(workerCheck('run', dir).stdout, /UNWORKED ISS-2/);
    const target = destination === 'unit' ? 'sessions' : 'primary';
    const args = [dir, destination, target, '--tickets', 'ISS-2', '--fold-reason', 'yes'];
    record('Should ISS-2 be separate?');
    record('Should we fold ISS-2 into writer other?');
    record(`Should we fold ${"ISS-2"}0 into ${destination} ${target}?`);
    const boardFile = path.join(dir, 'board.json');
    const before = readFileSync(boardFile, 'utf8');
    const unmatchedFold = run(args);
    assert.equal(unmatchedFold.status, 0, unmatchedFold.stderr);
    assert.match(unmatchedFold.stderr, /^Warning \[FOLD_REASON_UNMATCHED\]: the fold reason for ISS-2 into (?:writer primary|unit sessions) matches no operator answer in rulings\.md: yes\./m);
    assert.match(unmatchedFold.stderr, /^VIBE_POLICY_ADVISORY \{.*"code":"FOLD_REASON_UNMATCHED".*"recorded":true/m);
    const unverifiedFold = JSON.parse(readFileSync(boardFile, 'utf8')).folds.at(-1);
    assert.deepEqual([unverifiedFold.tickets, unverifiedFold.source, unverifiedFold.unverified], [['ISS-2'], null, true]);
    writeFileSync(boardFile, before);
    const answer = destination === 'unit' ? 'Fold it into unit sessions.' : 'yes';
    record(`Should we put ISS-2 on the existing ${destination} ${target}?`, answer);
    const folded = run([...args.slice(0, -1), answer]);
    assert.equal(folded.status, 0, folded.stderr);
    const board = JSON.parse(readFileSync(path.join(dir, 'board.json'), 'utf8'));
    assert.deepEqual(board[destination === 'unit' ? 'units' : 'writers'][target].tickets, ['ISS-1', 'ISS-2']);
    assert.equal(board.folds.at(-1).source.source, 'chat');
    assert.doesNotMatch(workerCheck('run', dir).stdout, /UNWORKED ISS-2/);
    const separate = [dir, 'writer', 'other', '--tickets', 'ISS-3', '--separate-reason', 'yes'];
    const beforeSeparate = readFileSync(boardFile, 'utf8');
    const unmatchedSeparate = run(separate);
    assert.equal(unmatchedSeparate.status, 0, unmatchedSeparate.stderr);
    assert.match(unmatchedSeparate.stderr, /^Warning \[SEPARATE_REASON_UNMATCHED\]: the separate reason for writer other \(ISS-3\)/m);
    assert.equal(JSON.parse(readFileSync(boardFile, 'utf8')).separations.at(-1).unverified, true);
    writeFileSync(boardFile, beforeSeparate);
    record('Should ISS-3 ship in a separate pull request?');
    const separated = run(separate);
    assert.equal(separated.status, 0, separated.stderr);
    assert.doesNotMatch(separated.stderr, /SEPARATE_REASON_UNMATCHED/);
    assert.equal(JSON.parse(readFileSync(boardFile, 'utf8')).separations.at(-1).source.source, 'chat');
  }
});

test('writer admission compares repositories before shared ticket ownership', (t) => {
  const dir = tempDir(t, { initializedRulings: true });
  placeLocal(t, dir, 'ISS-2');
  placeLocal(t, dir, 'ISS-3');
  const primary = run([dir, 'writer', 'primary', '--tickets', 'ISS-1', '--repo', 'o/r', '--pr', '7']);
  assert.equal(primary.status, 0, primary.stderr);
  const unit = run([dir, 'unit', 'primary-unit', '--tickets', 'ISS-1,ISS-2', '--writer', 'primary']);
  assert.equal(unit.status, 0, unit.stderr);

  const same = run([dir, 'writer', 'same', '--tickets', 'ISS-2', '--repo', 'O/R']);
  assert.match(same.stderr, /ISS-2 already belongs to unit primary-unit/);
  const other = run([dir, 'writer', 'other', '--tickets', 'ISS-2', '--repo', 'o/other']);
  assert.equal(other.status, 0, other.stderr);
  const boardFile = path.join(dir, 'board.json');
  const board = JSON.parse(readFileSync(boardFile, 'utf8'));
  assert.equal(board.writers.other.repo, 'o/other');
  assert.equal(board.separations?.length ?? 0, 0);

  const checkout = path.join(dir, 'checkout');
  assert.equal(spawnSync('git', ['init', '-q', checkout]).status, 0);
  assert.equal(spawnSync('git', ['-C', checkout, 'remote', 'add', 'origin', 'https://github.com/o/checkout.git']).status, 0);
  const worktree = path.join(checkout, '.claude', 'worktrees', 'vibe-local');
  const local = run([dir, 'writer', 'local', '--tickets', 'ISS-2', '--where', 'local', '--worktree', worktree]);
  assert.equal(local.status, 0, local.stderr);
  const current = JSON.parse(readFileSync(boardFile, 'utf8'));
  assert.equal(current.writers.local.repo, undefined, 'the inferred launch repository is not a recorded PR repository');
  const attached = run([dir, 'writer', 'local', '--repo', 'o/delivery', '--pr', '19']);
  assert.equal(attached.status, 0, attached.stderr);
  const updated = JSON.parse(readFileSync(boardFile, 'utf8'));
  assert.equal(updated.writers.local.repo, 'o/delivery');

  delete updated.surfaces['ISS-3'].repo;
  writeFileSync(boardFile, JSON.stringify(updated));
  const ambiguous = run([dir, 'writer', 'ambiguous', '--tickets', 'ISS-3']);
  assert.equal(ambiguous.status, 2, ambiguous.stderr);
  assert.match(ambiguous.stderr, /cannot determine the repository for writer ambiguous.*multiple repositories.*--repo/i);
});

test('legacy writer admission uses one established program repository and refuses only ambiguous fallback', (t) => {
  const dir = tempDir(t, { initializedRulings: true });
  placeLocal(t, dir, 'ISS-2');
  placeLocal(t, dir, 'ISS-3');
  const boardFile = path.join(dir, 'board.json');
  const board = JSON.parse(readFileSync(boardFile, 'utf8'));
  for (const ticket of ['ISS-1', 'ISS-2', 'ISS-3']) delete board.surfaces[ticket].repo;
  writeFileSync(boardFile, JSON.stringify(board));

  const initial = run([dir, 'writer', 'legacy', '--tickets', 'ISS-1']);
  assert.equal(initial.status, 0, initial.stderr);
  const unidentified = run([dir, 'writer', 'unidentified', '--tickets', 'ISS-1']);
  assert.equal(unidentified.status, 2);
  assert.match(unidentified.stderr, /ISS-1 already belongs to writer legacy.*cannot determine the repository for writer unidentified.*--repo/i);
  const duplicate = run([dir, 'writer', 'duplicate', '--tickets', 'ISS-1', '--repo', 'o/elsewhere']);
  assert.match(duplicate.stderr, /ISS-1 already belongs to writer legacy/);

  const prs = path.join(dir, 'prs.txt');
  writeFileSync(prs, 'o/r 7\nO/R 8\n');
  const distinct = run([dir, 'writer', 'distinct', '--tickets', 'ISS-2']);
  assert.equal(distinct.status, 0, distinct.stderr);
  assert.equal(JSON.parse(readFileSync(boardFile, 'utf8')).writers.distinct.repo, undefined);
  const crossRepo = run([dir, 'writer', 'separate', '--tickets', 'ISS-1', '--repo', 'o/elsewhere']);
  assert.equal(crossRepo.status, 0, crossRepo.stderr);

  const unscoped = run([dir, 'writer', 'unscoped', '--tickets', 'ISS-3']);
  assert.match(unscoped.stderr, /cannot determine the repository for writer unscoped.*multiple repositories.*--repo/i);
  const explicit = run([dir, 'writer', 'explicit', '--tickets', 'ISS-3', '--repo', 'o/r']);
  assert.equal(explicit.status, 0, explicit.stderr);
});

test('writer admission refuses conflicting ticket repository evidence without an explicit target', (t) => {
  const dir = tempDir(t);
  placeLocal(t, dir, 'ISS-2');
  const boardFile = path.join(dir, 'board.json');
  const board = JSON.parse(readFileSync(boardFile, 'utf8'));
  board.surfaces['ISS-2'].repo = 'o/elsewhere';
  writeFileSync(boardFile, JSON.stringify(board));
  const args = [dir, 'writer', 'multi', '--tickets', 'ISS-1,ISS-2'];
  const ambiguous = run(args);
  assert.equal(ambiguous.status, 2, ambiguous.stderr);
  assert.match(ambiguous.stderr, /multiple repositories \(o\/elsewhere, o\/r\)/);
  const explicit = run([...args, '--repo', 'o/r']);
  assert.equal(explicit.status, 0, explicit.stderr);
});

test('writer assignment uses the selected option in the recorded operator answer', (t) => {
  const dir = tempDir(t, { initializedRulings: true });
  placeLocal(t, dir, 'ISS-2');
  const primary = run([dir, 'writer', 'primary', '--tickets', 'ISS-1', '--repo', 'o/r', '--pr', '7']);
  assert.equal(primary.status, 0, primary.stderr);
  const unit = run([dir, 'unit', 'primary-unit', '--tickets', 'ISS-1', '--writer', 'primary']);
  assert.equal(unit.status, 0, unit.stderr);
  const args = [dir, 'writer', 'engine', '--tickets', 'ISS-1,ISS-2', '--repo', 'o/r', '--separate-reason'];
  const advisories = path.join(dir, 'vibe-policy-advisories.jsonl');
  const question = "PRD-8 Q121c: The M17 writer (ISS-1, then ISS-2) keeps working in parallel on its own branch, and the ISS-7 writer merges it into the one ISS-8 PR, so tests still run once. OK? 1) Yes: fastest; M17 is engine work in its own files, nothing extra runs in CI (recommended). 2) No: the one writer does M17 after the rest (serial, much slower).";
  const program = path.join(dir, 'rulings.md');
  const record = (answer, words = question, source = "chat 11:27") => writeFileSync(program,
    `- Ruling 2026-12-10 (operator message: ${source}): Answer: ${JSON.stringify(answer)}; Question: ${JSON.stringify(words)}\n`);
  for (const [index, [answer, text, source]] of [
    ["2", question], ["3", question], ["1", question.replace('ISS-2', 'ISS-3')],
    ["1", "Are ISS-1 and ISS-2 ready for review? 1) Yes. 2) No."],
    ["1", "Should ISS-1 and ISS-2 stay under one writer? 1) Yes. 2) Separate the writers."],
    ["1", "Should we separate ISS-1 and ISS-2? 1) Yes, keep the tickets together under one writer. 2) Split them."],
    ["1", question, "orchestrator"],
  ].entries()) {
    record(answer, text, source);
    const unmatched = run([...args.slice(0, 2), `engine-${index}`, ...args.slice(3), answer]);
    assert.equal(unmatched.status, 0, unmatched.stderr);
    assert.match(unmatched.stderr, /^Warning \[SEPARATE_REASON_UNMATCHED\]: the separate reason for writer engine-\d+ \(ISS-1, ISS-2\) matches no operator ruling in rulings\.md/m);
    assert.match(unmatched.stderr, /^VIBE_POLICY_ADVISORY \{.*"recorded":true/m);
    const separation = JSON.parse(readFileSync(path.join(dir, 'board.json'), 'utf8')).separations.at(-1);
    assert.deepEqual([separation.writer, separation.reason, separation.source, separation.unverified], [`engine-${index}`, answer, null, true]);
    assert.equal(readFileSync(advisories, 'utf8').trim().split('\n').length, index + 1);
  }
  record("1");
  const accepted = run([...args, "1"]);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.doesNotMatch(accepted.stderr, /SEPARATE_REASON_UNMATCHED/);
  const saved = JSON.parse(readFileSync(path.join(dir, 'board.json'), 'utf8'));
  assert.equal(saved.separations.at(-1).reason, "1");
  assert.equal(saved.separations.at(-1).source.source, "chat 11:27");
  assert.equal(saved.separations.at(-1).unverified, undefined);
});

test('a numbered answer choosing its own small PR is a separation ruling', (t) => {
  const dir = tempDir(t, { initializedRulings: true });
  placeLocal(t, dir, 'ISS-2');
  assert.equal(run([dir, 'writer', 'primary', '--tickets', 'ISS-1,ISS-2', '--repo', 'o/r']).status, 0);
  const question = "ISS-2 is a follow-up to ISS-1. Ship it as its own small PR now, or fold it into the combined PR? 1 its own small PR now (recommended); 2 fold it into the combined PR.";
  const record = (answer) => writeFileSync(path.join(dir, 'rulings.md'),
    `- Ruling 2026-12-11 (operator message: chat 09:14): Answer: ${JSON.stringify(answer)}; Question: ${JSON.stringify(question)}\n`);
  record("1");
  const own = run([dir, 'writer', 'follow-up', '--tickets', 'ISS-2', '--repo', 'o/r', '--separate-reason', '1']);
  assert.equal(own.status, 0, own.stderr);
  assert.doesNotMatch(own.stderr, /SEPARATE_REASON_UNMATCHED/);
  const saved = JSON.parse(readFileSync(path.join(dir, 'board.json'), 'utf8')).separations.at(-1);
  assert.deepEqual([saved.writer, saved.source.source, saved.unverified], ['follow-up', 'chat 09:14', undefined]);
  record("2");
  const folded = run([dir, 'writer', 'follow-up-2', '--tickets', 'ISS-2', '--repo', 'o/r', '--separate-reason', '2']);
  assert.equal(folded.status, 0, folded.stderr);
  assert.match(folded.stderr, /^Warning \[SEPARATE_REASON_UNMATCHED\]/m, 'choosing the fold option is not a separation ruling');
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'board.json'), 'utf8')).separations.at(-1).unverified, true);
});

test('a writer launch declares its kind\'s expected jobs in the program\'s fleetops records and never refuses', (t) => {
  const dir = tempDir(t, { initializedRulings: true });
  mkdirSync(path.join(dir, 'fleetops'));
  writeFileSync(path.join(dir, 'fleetops', 'assignment.md'), '- LOCAL: test | no\n');
  const bare = run([dir, 'writer', 'w1', '--tickets', 'ISS-1', '--repo', 'o/r']);
  assert.equal(bare.status, 0, bare.stderr);
  assert.match(bare.stderr, /^Warning \[FLEET_JOBS_NOT_DECLARED\]: writer w1 was added without --writer-kind/m);
  const unknown = run([dir, 'writer', 'w1', '--writer-kind', 'nope']);
  assert.equal(unknown.status, 0, unknown.stderr);
  assert.match(unknown.stderr, /^Warning \[FLEET_JOBS_NOT_DECLARED\]: fleet_job\.py expand for w1 failed: unknown writer kind nope/m);
  const kind = run([dir, 'writer', 'w1', '--writer-kind', 'plugin-change']);
  assert.equal(kind.status, 0, kind.stderr);
  assert.match(kind.stdout, /w1: 5 job\(s\) declared, 0 already recorded/);
  assert.doesNotMatch(kind.stderr, /FLEET_JOBS_NOT_DECLARED/);
  const listed = spawnSync('python3', [path.join(PLUGIN_ROOT, 'skills', 'fleetops', 'scripts', 'fleet_job.py'), path.join(dir, 'fleetops'), 'list'], { encoding: 'utf8' });
  assert.match(listed.stdout, /^w1\/full-suite\s+queued\s+writer=w1 kind=lane requires=\[heavy\]/m);
  assert.match(listed.stdout, /^w1\/source\s+declared/m);
});

test('a separate writer can cite a complete operator ruling line for its ticket', (t) => {
  const dir = tempDir(t, { initializedRulings: true });
  assert.equal(run([dir, 'writer', 'primary', '--tickets', 'ISS-1']).status, 0);
  const ruling = '- Ruling 2026-12-10 (operator message: chat): "Ship the follow-up separately" for ISS-1';
  const log = path.join(dir, 'rulings.md');
  const assign = (reason, writer = 'follow-up') => run([dir, 'writer', writer, '--tickets', 'ISS-1', `--separate-reason=${reason}`]);
  const unmatched = (reason, writer) => {
    const result = assign(reason, writer);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /^Warning \[SEPARATE_REASON_UNMATCHED\]: the separate reason for writer \S+ \(ISS-1\) matches no operator ruling in rulings\.md/m);
    const separation = JSON.parse(readFileSync(path.join(dir, 'board.json'), 'utf8')).separations.at(-1);
    assert.deepEqual([separation.writer, separation.source, separation.unverified], [writer, null, true]);
  };
  for (const [index, line] of [ruling.replace('ISS-1', ticket => `${ticket}0`), ruling.replace(': chat', ': orchestrator')].entries()) {
    writeFileSync(log, line + '\n');
    unmatched(line, `unmatched-${index}`);
  }
  writeFileSync(log, '```md\n' + ruling + '\n```\n');
  unmatched(ruling, 'fenced');
  writeFileSync(log, ruling + '\n');
  unmatched(ruling.replace('Ship', 'Land'), 'altered');
  const admitted = assign(ruling);
  assert.equal(admitted.status, 0, admitted.stderr);
  const saved = JSON.parse(readFileSync(path.join(dir, 'board.json'), 'utf8'));
  assert.equal(saved.separations.at(-1).reason, ruling);
  assert.equal(saved.separations.at(-1).source.source, 'chat');
  const wordsAndScope = '"Ship the follow-up separately" for ISS-1';
  writeFileSync(log, ruling.replace(': chat', '') + '\n');
  const withoutLocator = assign(wordsAndScope, 'another-follow-up');
  assert.equal(withoutLocator.status, 0, withoutLocator.stderr);
});

test('DT 08 AC-8 advises on overlapping board admission, records a separate reason, and allows a fold', (t) => {
  for (const kind of ['files', 'surfaces', 'collisions', 'historyFiles', 'prd']) {
    const dir = tempDir(t, { initializedRulings: true });
    placeLocal(t, dir, 'ISS-2');
    const candidates = path.join(dir, 'candidates.json');
    const tickets = ['ISS-1', 'ISS-2'].map(slug => ({ slug, repo: 'a/b', files: [], surfaces: [],
      ...(kind === 'collisions' ? {} : kind === 'prd' ? { prd: 'PRD-1', operatorAssigned: true }
        : { [kind === 'historyFiles' && slug === 'ISS-2' ? 'files' : kind]: ['Sessions'] }) }));
    writeFileSync(candidates, JSON.stringify({ tickets, collisions: kind === 'collisions' ? [{ a: 'ISS-1', b: 'ISS-2' }] : [] }));
    assert.equal(run([dir, 'unit', 'sessions', '--tickets', 'ISS-1', '--writer', 'primary']).status, 0);
    const second = [dir, 'writer', 'other', '--tickets', 'ISS-2', '--candidates', candidates];
    const boardFile = path.join(dir, 'board.json');
    const before = readFileSync(boardFile, 'utf8');
    // The 2026-12-11 advisory ruling replaces the previous overlap refusal.
    const warned = run(second);
    assert.equal(warned.status, 0, warned.stderr);
    assert.match(warned.stderr, /^Warning \[ASSIGNMENT_OVERLAP_UNVERIFIED\]: .*fold into unit sessions/m);
    assert.match(warned.stderr, /^VIBE_POLICY_ADVISORY \{.*"code":"ASSIGNMENT_OVERLAP_UNVERIFIED".*"recorded":true/m);
    assert.deepEqual(JSON.parse(readFileSync(boardFile, 'utf8')).writers.other.tickets, ['ISS-2']);
    writeFileSync(boardFile, before);
    if (kind === 'files') {
      const incomplete = JSON.parse(before);
      delete incomplete.surfaces['ISS-2'];
      writeFileSync(boardFile, JSON.stringify(incomplete));
      const missing = run([dir, 'writer', 'other', '--tickets', 'ISS-2']);
      assert.equal(missing.status, 0, missing.stderr);
      assert.match(missing.stderr, /check overlap of ISS-2 and ISS-1 with --candidates/);
      const saved = readFileSync(path.join(dir, 'vibe-policy-advisories.jsonl'), 'utf8').trim().split('\n').at(-1);
      assert.match(JSON.parse(saved).found, /check overlap of ISS-2 and ISS-1/);
      assert.deepEqual(JSON.parse(readFileSync(boardFile, 'utf8')).writers.other.tickets, ['ISS-2']);
      writeFileSync(boardFile, before);
    }
    const unmatched = () => {
      const before = readFileSync(boardFile, 'utf8');
      const result = run([...second, '--separate-reason', 'Separate release date']);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /^Warning \[SEPARATE_REASON_UNMATCHED\]: the separate reason for writer other \(ISS-2\) matches no operator ruling/m);
      const separation = JSON.parse(readFileSync(boardFile, 'utf8')).separations.at(-1);
      assert.deepEqual([separation.reason, separation.source, separation.unverified], ['Separate release date', null, true]);
      writeFileSync(boardFile, before);
    };
    unmatched();
    const rulings = path.join(dir, 'rulings.md');
    writeFileSync(rulings, '- Ruling 2026-11-23 (operator message: chat): "Separate release date" for ISS-9\n');
    unmatched();
    writeFileSync(rulings, '- Ruling 2026-11-23 (operator message: chat): "Separate release date" for ISS-2\n');
    const verified = run([...second, '--separate-reason', 'Separate release date']);
    assert.equal(verified.status, 0, verified.stderr);
    assert.doesNotMatch(verified.stderr, /SEPARATE_REASON_UNMATCHED/);
    const saved = JSON.parse(readFileSync(boardFile, 'utf8')).separations.at(-1);
    assert.deepEqual([saved.reason, saved.source.source, saved.unverified], ['Separate release date', 'chat', undefined]);
    writeFileSync(boardFile, before);
    assert.equal(run([dir, 'unit', 'sessions', '--tickets', 'ISS-2', '--candidates', candidates]).status, 0, 'folding is allowed');
  }
});

test('DT 09 AC-9 detects duplicate assignments while an existing writer can change PR and branch', (t) => {
  const dir = tempDir(t);
  assert.equal(run([dir, 'writer', 'one', '--tickets', 'ISS-1', '--pr', '21', '--branch', 'one']).status, 0);
  for (const args of [
    ['writer', 'two', '--tickets', 'ISS-1'], ['unit', 'other', '--tickets', 'ISS-1', '--writer', 'two'],
  ]) {
    const denied = run([dir, ...args]);
    assert.equal(denied.status, 2);
    assert.match(denied.stderr, /one.*--separate-reason/s);
  }
  assert.equal(run([dir, 'writer', 'one', '--pr', '21', '--status', 'tested']).status, 0);
  writeFileSync(path.join(dir, 'rulings.md'), '- Ruling 2026-11-23 (AskUserQuestion: program owner): "Client backport" for ISS-1\n');
  assert.equal(run([dir, 'writer', 'one', '--pr', '22', '--branch', 'two']).status, 0);
  assert.match(readFileSync(path.join(dir, 'board.json'), 'utf8'), /branch two/);
  assert.equal(run([dir, 'writer', 'two', '--tickets', 'ISS-1', '--separate-reason', 'Client backport']).status, 0);
  assert.equal(run([dir, 'writer', 'two', '--status', 'building']).status, 0);
});

test('an existing board writer follows the checked-out branch and records the brief ticket', t => {
  const dir = tempDir(t);
  const worktree = path.join(dir, 'checkout');
  execFileSync('git', ['init', '-q', '-b', 'original', worktree]);
  const brief = path.join(dir, 'turn.md');
  writeFileSync(brief, '$vibe ISS-1\nStart in this checkout.\n');
  assert.equal(run([dir, 'writer', 'w1', '--worktree', worktree, '--tickets', 'ISS-9', '--launch-brief', brief]).status, 0);
  execFileSync('git', ['-C', worktree, 'symbolic-ref', 'HEAD', 'refs/heads/renamed']);
  writeFileSync(brief, '$vibe ISS-2\nContinue in this checkout.\n');
  const result = run([dir, 'writer', 'w1', '--tickets', 'ISS-1', '--branch', 'original', '--launch-brief', brief]);
  assert.equal(result.status, 0, result.stderr);
  const row = JSON.parse(readFileSync(path.join(dir, 'board.json'), 'utf8')).writers.w1;
  assert.equal(row.branch, 'renamed');
  assert.deepEqual(row.tickets, ['ISS-1', 'ISS-2']);
});

test('a writer that ran, whose worktree and session are both gone, no longer blocks a launch; one that may still run does', (t) => {
  const dir = tempDir(t);
  const worktree = path.join(dir, 'gone');
  const file = path.join(dir, 'board.json');
  const saved = readFileSync(file, 'utf8');
  const launch = (row, setup = () => {}) => {
    writeFileSync(file, JSON.stringify({ ...JSON.parse(saved), writers: { old: { tickets: ['ISS-1'], where: 'local', worktree, head: 'a'.repeat(40), ...row } } }));
    const undo = setup();
    const result = run([dir, 'writer', 'new', '--tickets', 'ISS-1']);
    undo?.();
    return result;
  };
  assert.equal(launch({}).status, 0, 'nothing is left of the old writer');
  const blocked = {
    'its worktree is still there': [{ worktree: dir }],
    'it is on another machine': [{ where: 'remote' }],
    'its machine is not recorded': [{ where: undefined }],
    'it has a pull request, which retirement verifies': [{ pr: '7', repo: 'o/r' }],
    'it never reported a commit, so its worktree may not exist yet': [{ head: undefined }],
    'its session is registered': [{}, () => { writeFileSync(path.join(dir, 'sessions.txt'), 'local old\n'); return () => rmSync(path.join(dir, 'sessions.txt')); }],
  };
  for (const [why, [row, setup]] of Object.entries(blocked)) {
    const result = launch(row, setup);
    assert.equal(result.status, 2, why);
    assert.match(result.stderr, /ISS-1 already belongs to writer old/, why);
  }
});

/** A board whose writer `old` holds ISS-1 with pull request 7, and a GitHub that answers `reply` and logs each read. */
function finishedOwner(t, row = {}) {
  const dir = tempDir(t);
  const file = path.join(dir, 'board.json');
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  const gh = path.join(dir, 'gh-owner');
  const calls = path.join(dir, 'gh-calls');
  const saved = { ...read(), writers: { old: { tickets: ['ISS-1'], where: 'remote', repo: 'o/r', pr: '7', branch: 'pear', status: 'DONE', ...row } } };
  const merged = { number: 7, url: 'https://github.com/o/r/pull/7', state: 'MERGED', headRefName: 'pear', headRefOid: 'a'.repeat(40), mergedAt: '2026-12-01T10:00:00Z' };
  return {
    dir, read, merged,
    reads: () => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').length : 0,
    command: (args, reply = merged) => {
      const answer = reply ? `printf '%s\\n' '${JSON.stringify(reply)}'` : 'exit 1';
      writeFileSync(gh, `#!/bin/sh\necho read >> '${calls}'\n${answer}\n`, { mode: 0o700 });
      return run([dir, ...args], { BOARD_GH: gh });
    },
    reset: (change = {}) => {
      rmSync(calls, { force: true });
      writeFileSync(file, JSON.stringify({ ...saved, writers: { old: { ...saved.writers.old, ...change } } }));
    },
  };
}
const TAKE = ['writer', 'new', '--tickets', 'ISS-1', '--repo', 'o/r'];

test('a DONE writer whose pull request merged no longer owns its tickets, and its merge is read once', t => {
  const f = finishedOwner(t);
  f.reset();
  const taken = f.command(TAKE);
  assert.equal(taken.status, 0, taken.stderr);
  assert.doesNotMatch(taken.stderr, /writer old/);
  assert.deepEqual(f.read().writers.new.tickets, ['ISS-1']);
  assert.deepEqual(f.read().writers.old.mergedPulls,
    [{ repo: 'o/r', number: 7, url: f.merged.url, state: 'MERGED', branch: 'pear', head: 'a'.repeat(40), mergedAt: f.merged.mergedAt }]);
  assert.equal(f.reads(), 1);
  assert.match(f.command(['writer', 'third', '--tickets', 'ISS-1', '--repo', 'o/r'], null).stderr, /ISS-1 already belongs to writer new/);
  assert.equal(f.reads(), 1, 'the recorded merge needs no second read');
});

test('a ticket is placed for new work once its DONE writer has a merged pull request', t => {
  const f = finishedOwner(t);
  const evidence = path.join(f.dir, 'placement.json');
  writeFileSync(evidence, JSON.stringify({ codeOnly: false, needsRunningApp: true, localEvidence: ['web screenshots'] }));
  f.reset();
  const placed = f.command(['placement', 'ISS-1', '--evidence', evidence]);
  assert.equal(placed.status, 0, placed.stderr);
  assert.equal(f.reads(), 1);
  assert.equal(f.read().writers.old.mergedPulls.length, 1);
});

test('a DONE writer whose pull request is open, closed or unreadable, and one that is not DONE, still owns its tickets', t => {
  const f = finishedOwner(t);
  const open = { ...f.merged, state: 'OPEN' };
  const owned = {
    open: [{}, open], closed: [{}, { ...f.merged, state: 'CLOSED' }], unreadable: [{}, null],
    'another pull request': [{}, { ...f.merged, url: 'https://github.com/o/other/pull/7' }],
    'no pull request number': [{ pr: 'none' }, f.merged], 'not DONE': [{ status: 'building' }, f.merged],
    'an earlier pull request merged': [{ mergedPulls: [{ repo: 'o/r', number: 6, url: 'https://github.com/o/r/pull/6' }] }, open],
  };
  for (const [why, [change, reply]] of Object.entries(owned)) {
    f.reset(change);
    const refused = f.command(TAKE, reply);
    assert.equal(refused.status, 2, why);
    assert.match(refused.stderr, /ISS-1 already belongs to writer old/, why);
    assert.equal(f.read().writers.new, undefined, why);
  }
  f.reset();
  assert.equal(f.command(['writer', 'new', '--tickets', 'ISS-2', '--repo', 'o/r']).status, 0);
  assert.equal(f.reads(), 0, 'a ticket the writer does not list costs no read');
});

test('a delivered writer that takes new work owns its tickets again until it is marked DONE', t => {
  const f = finishedOwner(t);
  f.reset({ mergedPulls: [{ repo: 'o/r', number: 7, url: f.merged.url, state: 'MERGED' }] });
  const more = f.command(['writer', 'old', '--tickets', 'ISS-2']);
  assert.equal(more.status, 0, more.stderr);
  for (const ticket of ['ISS-1', 'ISS-2']) {
    const refused = f.command(['writer', 'new', '--tickets', ticket, '--repo', 'o/r']);
    assert.match(refused.stderr, new RegExp(ticket + ' already belongs to writer old'));
  }
  assert.equal(f.command(['writer', 'old', '--status', 'DONE']).status, 0);
  assert.equal(f.command(TAKE).status, 0);
  assert.equal(f.reads(), 0);
});

test('a DONE writer that took a turn before its pull request merged is released by the merge, one that took it after is not', t => {
  const f = finishedOwner(t);
  for (const [turn, status] of [['2026-12-01T09:00:00Z', 0], ['2026-12-01T11:00:00Z', 2]]) {
    f.reset();
    assert.equal(f.command(['writer', 'old', '--tickets', 'ISS-2', '--now', turn]).status, 0);
    const result = f.command(TAKE);
    assert.equal(result.status, status, turn + ': ' + result.stderr);
  }
});

test('a GitHub that does not answer is asked once in a command, and the writers stay owners', { timeout: 60_000 }, t => {
  const f = finishedOwner(t);
  f.reset();
  const file = path.join(f.dir, 'board.json');
  const board = f.read();
  board.writers.older = { ...board.writers.old, pr: '8' };
  writeFileSync(file, JSON.stringify(board));
  const gh = path.join(f.dir, 'gh-silent');
  writeFileSync(gh, `#!/bin/sh\necho read >> '${path.join(f.dir, 'gh-calls')}'\nexec sleep 40\n`, { mode: 0o700 });
  const started = Date.now();
  const refused = run([f.dir, ...TAKE], { BOARD_GH: gh });
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /ISS-1 already belongs to writer old/);
  assert.equal(f.reads(), 1);
  assert.ok(Date.now() - started < 25_000, 'the read is bounded well under the wait for the board lock');
});

test('DT 09 AC-9 concurrent owners cannot both claim an unowned ticket', async t => {
  const dir = tempDir(t);
  const lock = path.join(dir, 'board.lock');
  mkdirSync(lock);
  writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: 2147483647, identity: 'exited', token: 'old' }));
  const runBoard = promisify(execFile);
  const [results] = await Promise.all([
    Promise.allSettled(['one', 'two'].map(writer => runBoard(process.execPath,
      [path.join(HERE, 'board.mjs'), dir, 'writer', writer, '--tickets', 'ISS-1']))),
    runBoard(process.execPath, [path.join(HERE, 'board.mjs'), dir, 'duty', 'monitor', '--owner', 'independent']),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.match(results.find(result => result.status === 'rejected').reason.stderr, /already belongs to writer/);
  assert.equal(Object.keys(JSON.parse(readFileSync(path.join(dir, 'board.json'))).writers).length, 1);
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'board.json'))).duties.monitor.owner, 'independent');
});

test('F05 an active standalone legacy PR warns that its tickets need reconciliation', t => {
  const dir = tempDir(t);
  const state = path.join(dir, 'board.json');
  const board = JSON.parse(readFileSync(state));
  board.writers.legacy = { repo: 'o/r', pr: '123' };
  writeFileSync(state, JSON.stringify(board));
  const result = run([dir, 'writer', 'next', '--tickets', 'ISS-1', '--repo', 'o/r']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /^Warning \[ASSIGNMENT_OVERLAP_UNVERIFIED\]: reconcile the tickets of writer legacy/m);
  assert.match(result.stderr, /^VIBE_POLICY_ADVISORY \{.*"recorded":true/m);
  assert.deepEqual(JSON.parse(readFileSync(state)).writers.next.tickets, ['ISS-1']);
});

test('scope delivery accepts stale loaded instructions and warns, records and delivers a brief naming deleted plugin scripts', (t) => {
  const dir = tempDir(t);
  writeFileSync(path.join(dir, 'plugin-version.json'), JSON.stringify({ status: 'current', runtime: 'claude', checkedAt: 'old', loadedSkill: { ...actorLoad('same'), version: '1.0.85' }, harnesses: [] }));
  assert.equal(run([dir, 'deliver', 'stale', '--to', 'w1', '--text', 'continue']).status, 0);
  const result = run([dir, 'deliver', 'missing', '--to', 'w1', '--text', 'run handoff/scripts/qa-merge-order.mjs']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /^Warning \[DELIVERY_BRIEF_PROBLEMS\]: delivery missing: .*qa-merge-order\.mjs: plugin script does not exist/m);
  assertAdvised(dir, result, 'DELIVERY_BRIEF_PROBLEMS', 1);
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'board.json'), 'utf8')).deliveries.missing.text, 'run handoff/scripts/qa-merge-order.mjs');
  assert.equal(run([dir, 'deliver', 'valid', '--to', 'w1', '--text', 'run handoff/scripts/handoff-gate.mjs']).status, 0);
});

test('a writer row whose head is behind the pushed head is stale until the writer row is updated', (t) => {
  const dir = tempDir(t);
  assert.equal(run([dir, 'writer', 'w1', '--tickets', 'ISS-1', '--pr', '101', '--head', 'aaa', '--status', 'building', '--deps', 'w2']).status, 0);
  placeLocal(t, dir, 'ISS-2');
  assert.equal(run([dir, 'writer', 'w2', '--tickets', 'ISS-2', '--head', 'ccc']).status, 0);
  const stale = run([dir, 'status', '--pushed', 'w1=bbb', '--pushed', 'w2=ccc']);
  assert.equal(stale.status, 1);
  assert.match(stale.stdout, /^STALE w1 board head aaa, pushed bbb$/m);
  assert.doesNotMatch(stale.stdout, /STALE w2/);
  assert.match(stale.stdout, /board: 2 writers, 1 stale, 0 untold/);

  assert.equal(run([dir, 'writer', 'w1', '--tickets', 'ISS-1', '--head', 'bbb', '--status', 'QA ready']).status, 0);
  assert.equal(run([dir, 'status', '--pushed', 'w1=bbb']).status, 0);
  const page = readFileSync(path.join(dir, 'board.md'), 'utf8');
  assert.match(page, /^\| w1 \| #101 \| bbb \|  \| QA ready \| w2 \| /m, 'the update keeps the PR and dependencies');
  assert.match(page, /w1: head bbb, status QA ready/);
});

test('status and watcher report undeclared local commits without blocking', (t) => {
  const dir = tempDir(t);
  const wt = path.join(dir, 'wt');
  mkdirSync(wt);
  const git = (...args) => {
    const result = spawnSync('git', ['-C', wt, '-c', 'user.name=Test', '-c', 'user.email=test', ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '--quiet');
  git('commit', '--quiet', '--allow-empty', '-m', 'pushed base');
  const base = git('rev-parse', 'HEAD');
  git('branch', 'pushed', base);
  git('branch', '--set-upstream-to=pushed');
  run([dir, 'writer', 'w', '--tickets', 'ISS-1', '--head', base, '--worktree', wt]);
  git('commit', '--quiet', '--allow-empty', '-m', 'intermediate grader tweak');
  const intermediate = git('rev-parse', 'HEAD');
  git('commit', '--quiet', '--allow-empty', '-m', 'final');
  const final = git('rev-parse', 'HEAD');
  run([dir, 'writer', 'w', '--tickets', 'ISS-1', '--ready', final]);
  const status = run([dir, 'status']);
  assert.equal(status.status, 0, status.stdout);
  assert.match(status.stdout, new RegExp(`UNREADY-COMMIT w ${intermediate}`));
  assert.doesNotMatch(status.stdout, new RegExp(`UNREADY-COMMIT w ${final}`));
  assert.match(run([dir, 'watch-lines']).stdout, /board UNREADY-COMMIT w/);
  run([dir, 'writer', 'w', '--tickets', 'ISS-1', '--ready', intermediate]);
  run([dir, 'writer', 'w', '--tickets', 'ISS-1', '--ready', final]);
  assert.equal(run([dir, 'status']).status, 0);
  const branch = git('branch', '--show-current');
  git('checkout', '--quiet', '-b', 'incoming', base);
  git('commit', '--quiet', '--allow-empty', '-m', 'main change by another author');
  const incoming = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/main', incoming);
  git('checkout', '--quiet', branch);
  git('merge', '--quiet', '--no-ff', 'incoming', '-m', 'sync main');
  const merge = git('rev-parse', 'HEAD');
  assert.match(run([dir, 'status']).stdout, new RegExp(`UNREADY-COMMIT w ${merge}`));
  run([dir, 'writer', 'w', '--tickets', 'ISS-1', '--ready', merge]);
  const synced = run([dir, 'status']);
  assert.equal(synced.status, 0, synced.stdout);
  assert.doesNotMatch(synced.stdout, new RegExp(`UNREADY-COMMIT w ${incoming}`), 'incoming main ancestry is not a writer checkpoint');
  git('checkout', '--quiet', '-b', 'local-side', final);
  git('commit', '--quiet', '--allow-empty', '-m', 'undeclared local side checkpoint');
  const checkpoint = git('rev-parse', 'HEAD');
  git('checkout', '--quiet', branch);
  git('merge', '--quiet', '--no-ff', 'local-side', '-m', 'integrate local side');
  const sideMerge = git('rev-parse', 'HEAD');
  run([dir, 'writer', 'w', '--tickets', 'ISS-1', '--ready', sideMerge]);
  const hidden = run([dir, 'status']);
  assert.equal(hidden.status, 0, hidden.stdout);
  assert.match(hidden.stdout, new RegExp(`UNREADY-COMMIT w ${checkpoint}`), 'a merge cannot launder an undeclared local checkpoint');
  run([dir, 'writer', 'w', '--tickets', 'ISS-1', '--ready', checkpoint]);
  run([dir, 'writer', 'w', '--tickets', 'ISS-1', '--ready', sideMerge]);
  assert.equal(run([dir, 'status']).status, 0);
});

test('remote writers report NO-HEAD without blocking status', t => {
  const dir = tempDir(t);
  const head = 'a'.repeat(40);
  const base = 'b'.repeat(40);
  // A remote writer has no tree here to diff, so its ready head carries the visual QA findings for that head.
  const unproven = run([dir, 'writer', 'remote-w', '--tickets', 'ISS-1', '--where', 'remote', '--worktree', '/srv/remote/worktree', '--branch', 'feat/remote-w', '--head', head,
    '--ready', head, '--base', base]);
  assert.equal(unproven.status, 2);
  assert.match(unproven.stderr, /no local tree to diff[\s\S]*no visual QA findings file/);
  const recorded = run([dir, 'writer', 'remote-w', '--tickets', 'ISS-1', '--where', 'remote', '--worktree', '/srv/remote/worktree', '--branch', 'feat/remote-w', '--head', head,
    '--ready', head, '--base', base, '--visual-qa', acceptCritic(dir, '/srv/remote/worktree', head, findingsAt(dir, head))]);
  assert.match(readFileSync(path.join(dir, 'board.md'), 'utf8'), /visual QA covered \(no local tree to diff/);
  assert.equal(recorded.status, 0, recorded.stderr);
  const status = run([dir, 'status', '--pushed', `remote-w=${head}`]);
  assert.equal(status.status, 0, status.stdout + status.stderr);
  assert.match(status.stdout, /NO-HEAD remote-w/);
  assert.doesNotMatch(status.stdout, /PUSH-READY-UNKNOWN/);
});

test('a retired merged writer row produces no push-readiness warning', (t) => {
  const dir = tempDir(t);
  assert.equal(run([dir, 'writer', 'merged', '--tickets', 'ISS-1', '--worktree', '/gone/worktree', '--pr', '42', '--repo', 'acme/app']).status, 0);
  const before = run([dir, 'status']);
  assert.match(before.stdout, /PUSH-READY-UNKNOWN merged/);
  assert.equal(run([dir, 'retire', 'merged', '--reason', 'pull request 42 merged']).status, 0);
  const after = run([dir, 'status']);
  assert.doesNotMatch(after.stdout, /PUSH-READY-UNKNOWN merged|NO-HEAD merged/);
  const row = JSON.parse(readFileSync(path.join(dir, 'board.json'), 'utf8')).writers.merged;
  assert.equal(row.retiredReason, 'pull request 42 merged');
});

test('the pushed head is read from gh for a row with a PR and repo', (t) => {
  const dir = tempDir(t);
  const gh = path.join(dir, 'gh');
  writeFileSync(gh, '#!/bin/sh\necho "pushed-$3"\n');
  chmodSync(gh, 0o755);
  assert.equal(run([dir, 'writer', 'w1', '--tickets', 'ISS-1', '--pr', '7', '--repo', 'acme/app', '--head', 'old']).status, 0);
  const stale = run([dir, 'status'], { BOARD_GH: gh });
  assert.match(stale.stdout, /^STALE w1 board head old, pushed pushed-7$/m);
});

test('exclude freshly fetched default ancestry with a stale PR base', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-board-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wt = gitRepo(t);
  const git = (...args) => execFileSync('git', ['-C', wt, '-c', 'user.name=Test', '-c', 'user.email=test', ...args], { encoding: 'utf8' }).trim();
  const oldBase = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'writer');
  git('commit', '-q', '--allow-empty', '-m', 'writer change');
  const writer = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'trunk', oldBase);
  mkdirSync(path.join(wt, 'plugins', 'example', '.claude-plugin'), { recursive: true });
  writeFileSync(path.join(wt, 'plugins', 'example', '.claude-plugin', 'plugin.json'), '{"version":"1.0.1"}\n');
  git('add', 'plugins');
  git('commit', '-qm', 'new default branch release');
  const inherited = git('rev-parse', 'HEAD');
  const origin = path.join(dir, 'origin.git');
  git('init', '-q', '--bare', origin);
  git(`--git-dir=${origin}`, 'fetch', '-q', wt, 'trunk:trunk');
  git('remote', 'add', 'origin', origin);
  git('fetch', '-q', 'origin');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  git('switch', '-q', 'writer');
  git('merge', '-q', '--no-ff', 'origin/trunk', '-m', 'sync the default branch');
  const head = git('rev-parse', 'HEAD');
  const file = path.join(dir, 'board.json');
  const board = { writers: { w: { tickets: ['ISS-1'], worktree: wt, branch: 'writer', head, ready: head, readyHeads: [writer, head],
    visualQa: { head, required: false }, pr: '77', repo: 'acme/app', prOpenedAt: '2026-11-01T00:00:00Z' } } };
  writeFileSync(file, JSON.stringify(board));
  const gh = path.join(dir, 'gh');
  writeFileSync(gh, `#!/bin/sh\ncase "$*" in\n *baseRefOid*) echo ${oldBase} ;;\n *state*) echo OPEN ;;\n *) echo ${oldBase} ;;\nesac\n`);
  chmodSync(gh, 0o755);
  const env = { BOARD_GH: gh };
  const watched = run([dir, 'watch-lines'], env);
  assert.equal(watched.status, 0, watched.stderr);
  assert.doesNotMatch(watched.stdout, /UNREADY-COMMIT|PUSH-READY-UNKNOWN/);
  board.writers.w.readyHeads = [head];
  writeFileSync(file, JSON.stringify(board));
  const undeclared = run([dir, 'watch-lines'], env);
  assert.match(undeclared.stdout, new RegExp(`UNREADY-COMMIT w ${writer}`));
  assert.doesNotMatch(undeclared.stdout, new RegExp(`UNREADY-COMMIT w ${inherited}`));
});

test('trusted stacked parent ancestry is excluded without declaring parent commits ready', t => {
  const dir = tempDir(t);
  const wt = gitRepo(t);
  const git = (...args) => {
    const result = spawnSync('git', ['-C', wt, '-c', 'user.name=Test', '-c', 'user.email=test', ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const published = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'parent');
  git('commit', '-q', '--allow-empty', '-m', 'unmerged parent feature');
  const parent = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/parent', parent);
  git('checkout', '-qb', 'writer');
  git('commit', '-q', '--allow-empty', '-m', 'writer ready change');
  const head = git('rev-parse', 'HEAD');
  run([dir, 'writer', 'w', '--tickets', 'ISS-1', '--worktree', wt, '--head', head, '--ready', head]);
  const file = path.join(dir, 'board.json');
  const board = JSON.parse(readFileSync(file, 'utf8'));
  board.writers.w.trustedBase = { ref: 'refs/remotes/origin/parent', oid: parent };
  writeFileSync(file, JSON.stringify(board));
  const status = run([dir, 'status', '--pushed', `w=${published}`]);
  assert.doesNotMatch(status.stdout, new RegExp(`UNREADY-COMMIT w ${parent}`));
  assert.equal(run([dir, 'writer', 'w', '--tickets', 'ISS-1', '--base', 'origin/parent']).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).writers.w.trustedBase, { ref: 'origin/parent', oid: parent });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).writers.w.readyHeads, [head]);
  const inheritedReady = run([dir, 'writer', 'w', '--tickets', 'ISS-1', '--ready', parent]);
  assert.equal(inheritedReady.status, 2, 'inherited parent commits cannot be declared writer-ready');
  assert.match(inheritedReady.stderr, /trusted base.*push-ready/);
  const gh = path.join(dir, 'gh');
  writeFileSync(gh, `#!/bin/sh\ncase "$*" in\n *baseRefOid*) echo ${parent} ;;\n *) echo ${head} ;;\nesac\n`);
  chmodSync(gh, 0o755);
  board.writers.w.pr = '77'; board.writers.w.repo = 'acme/app';
  board.writers.w.trustedBase = { ref: 'origin/main', oid: published };
  writeFileSync(file, JSON.stringify(board));
  assert.equal(run([dir, 'status'], { BOARD_GH: gh }).status, 0, 'GitHub actual base wins over a stale row pin');
  git('update-ref', 'refs/remotes/origin/trunk', parent);
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  git('update-ref', '-d', 'refs/remotes/origin/main');
  placeLocal(t, dir, 'ISS-2');
  assert.equal(run([dir, 'writer', 'default', '--tickets', 'ISS-2', '--worktree', wt, '--head', head, '--ready', head]).status, 0);
  const fallback = run([dir, 'status'], { BOARD_GH: gh });
  assert.equal(fallback.status, 0, fallback.stdout + fallback.stderr);
  assert.doesNotMatch(fallback.stdout, /PUSH-READY-UNKNOWN default/, 'pre-PR fallback follows the repository default, not a hardcoded main');
});

test('a ruling and a ready checkpoint stay untold until each recipient is told directly', (t) => {
  const dir = tempDir(t);
  const refused = run([dir, 'deliver', 'drag-chip', '--kind', 'ruling', '--to', 'w1,w2']);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /saved once as a reference file/);
  assert.equal(run([dir, 'deliver', 'drag-chip', '--kind', 'ruling', '--reference', 'rulings/drag-chip.md', '--to', 'w1,w2,guide-102']).status, 0);
  assert.equal(run([dir, 'deliver', 'p-06', '--kind', 'checkpoint', '--head', 'abc', '--to', 'guide-102']).status, 0);
  assert.equal(run([dir, 'told', 'drag-chip', 'w1']).status, 0);
  assert.equal(run([dir, 'told', 'drag-chip', 'w9']).status, 2, 'only a named recipient can be told');
  const status = run([dir, 'status']);
  assert.equal(status.status, 1);
  assert.deepEqual(status.stdout.split('\n').filter((line) => line.startsWith('UNTOLD')), [
    'UNTOLD drag-chip w2',
    'UNTOLD drag-chip guide-102',
    'UNTOLD p-06 guide-102',
  ]);
  assert.match(readFileSync(path.join(dir, 'board.md'), 'utf8'), /- p-06 \(checkpoint\) for guide-102 at abc/);
  for (const [item, who] of [['drag-chip', 'w2'], ['drag-chip', 'guide-102'], ['p-06', 'guide-102']]) {
    assert.equal(run([dir, 'told', item, who]).status, 0);
  }
  assert.match(run([dir, 'status']).stdout, /board: 0 writers, 0 stale, 0 untold/);
});

test('a standing duty whose owner is stopped or unknown is UNOWNED-DUTY, and its owner cannot be stopped until it moves', (t) => {
  const dir = tempDir(t, { initializedRulings: true });
  const helpers = (args) => spawnSync(process.execPath, [path.join(HERE, 'helpers.mjs'), dir, ...args], { encoding: 'utf8' });
  assert.equal(run([dir, 'duty', 'main-health']).status, 2, 'a duty always names an owner');
  assert.equal(helpers(['start', 'main-ci-watch']).status, 0);
  assert.equal(run([dir, 'duty', 'main-health', '--owner', 'main-ci-watch']).status, 0);
  assert.equal(run([dir, 'duty', 'pr-shepherd', '--owner', 'w1']).status, 0);
  assert.equal(run([dir, 'writer', 'w1', '--tickets', 'ISS-1', '--head', 'aaa']).status, 0);
  assert.match(run([dir, 'status']).stdout, /board: 1 writers, 0 stale, 0 untold, 0 slow, 0 unowned duties/);
  assert.match(readFileSync(path.join(dir, 'board.md'), 'utf8'), /^- main-health: main-ci-watch \(since /m);

  const refused = helpers(['stopped', 'main-ci-watch']);
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /^OWNS main-health; give it a new owner first/m);
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'helpers.json'), 'utf8'))['main-ci-watch'].stoppedAt, undefined);

  assert.equal(run([dir, 'duty', 'main-health', '--owner', 'gone-helper']).status, 0);
  const unowned = run([dir, 'status']);
  assert.equal(unowned.status, 1);
  assert.match(unowned.stdout, /^UNOWNED-DUTY main-health owner gone-helper is not a writer or a running helper$/m);
  assert.equal(helpers(['stopped', 'main-ci-watch']).status, 0, 'once the duty moved, the old owner stops');
  assert.equal(run([dir, 'duty', 'main-health', '--owner', 'main-ci-watch']).status, 0);
  assert.match(run([dir, 'status']).stdout, /^UNOWNED-DUTY main-health owner main-ci-watch stopped /m);
});

test('the orchestrator can own green watch and status sweep without a writer or helper row', (t) => {
  const dir = tempDir(t, { initializedRulings: true });
  writeFileSync(path.join(dir, 'config.env'), 'REQUIRED_DUTIES="green-watch status-sweep"\n');
  for (const duty of ['green-watch', 'status-sweep']) {
    const result = run([dir, 'duty', duty, '--owner', 'orchestrator']);
    assert.equal(result.status, 0, result.stderr);
  }
  const status = run([dir, 'status']);
  assert.equal(status.status, 0, status.stdout + status.stderr);
  assert.doesNotMatch(status.stdout, /^(?:UNOWNED|MISSING)-DUTY /m);
});

test('a Codex writer with no push for 30 minutes on a PR with unresolved human threads is SLOW', (t) => {
  const dir = tempDir(t);
  assert.equal(run([dir, 'writer', 'w1', '--tickets', 'ISS-1', '--runtime', 'codex', '--head', 'aaa', '--now', '2026-10-21T12:00:00Z']).status, 0);
  placeLocal(t, dir, 'ISS-2');
  assert.equal(run([dir, 'writer', 'w2', '--tickets', 'ISS-2', '--runtime', 'claude', '--head', 'bbb', '--now', '2026-10-21T12:00:00Z']).status, 0);
  assert.equal(run([dir, 'writer', 'w1', '--tickets', 'ISS-1', '--status', 'review fixes', '--now', '2026-10-21T12:20:00Z']).status, 0, 'a status update is not a push');
  const at = (time, threads = 'w1=9') => run([dir, 'status', '--threads', threads, '--threads', 'w2=4', '--now', time]);
  assert.equal(at('2026-10-21T12:29:00Z').status, 0);
  const slow = at('2026-10-21T12:35:00Z');
  assert.equal(slow.status, 1);
  assert.deepEqual(slow.stdout.split('\n').filter((line) => line.startsWith('SLOW')), [
    'SLOW w1 no push for 35m with 9 unresolved human threads; verify posted replies and resolve eligible threads now; hand remaining work to a Claude writer',
  ]);
  assert.equal(at('2026-10-21T12:35:00Z', 'w1=0').status, 0, 'no unresolved human thread, nothing to hand over');
  assert.equal(run([dir, 'writer', 'w1', '--tickets', 'ISS-1', '--head', 'ccc', '--now', '2026-10-21T12:40:00Z']).status, 0);
  assert.equal(at('2026-10-21T12:41:00Z').status, 0, 'a push restarts the clock');
  assert.equal(run([dir, 'writer', 'w3', '--tickets', 'ISS-1', '--runtime', 'gemini']).status, 2);
});

/** Give the board a local GitHub thread response without contacting the host. */
function fakeReviewThreads(dir, nodes) {
  const gh = path.join(dir, 'gh');
  writeFileSync(gh, `#!/bin/sh\ncase "$*" in\n  "api graphql"*) echo '${JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes } } } } })}' ;;\n  *) echo aaa ;;\nesac\n`);
  chmodSync(gh, 0o755);
  return { BOARD_GH: gh };
}

test('unresolved human threads are read with gh for a Codex row with a PR and repo; bot threads do not count', (t) => {
  const dir = tempDir(t);
  const env = fakeReviewThreads(dir, [
    { isResolved: false, comments: { nodes: [{ author: { login: 'reviewer' } }] } },
    { isResolved: false, comments: { nodes: [{ author: { login: 'review-bot' } }] } },
    { isResolved: true, comments: { nodes: [{ author: { login: 'reviewer' } }] } },
    { isResolved: false, comments: { nodes: [{ author: { login: 'lead' } }] } },
  ]);
  assert.equal(run([dir, 'writer', 'w1', '--tickets', 'ISS-1', '--runtime', 'codex', '--pr', '7', '--repo', 'acme/app', '--head', 'aaa', '--now', '2026-10-21T12:00:00Z']).status, 0);
  const slow = run([dir, 'status', '--now', '2026-10-21T13:00:00Z'], env);
  assert.match(slow.stdout, /^SLOW w1 no push for 60m with 2 unresolved human threads; verify posted replies and resolve eligible threads now; hand remaining work to a Claude writer$/m);
});

test('a replied but unresolved human thread still needs action on the board', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-board-review-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'board.json'), JSON.stringify({
    writers: { w1: { runtime: 'codex', pr: 7, repo: 'acme/app', head: 'aaa', headAt: '2026-10-21T12:00:00Z' } },
  }));
  const env = fakeReviewThreads(dir, [
    { isResolved: false, comments: { nodes: [{ author: { login: 'reviewer' } }] }, latest: { nodes: [{ author: { login: 'writer' } }] } },
  ]);
  const slow = run([dir, 'status', '--now', '2026-10-21T13:00:00Z'], env);
  assert.equal(slow.status, 1);
  assert.match(slow.stdout, /^SLOW w1 no push for 60m with 1 unresolved human thread; verify posted replies and resolve eligible threads now; hand remaining work to a Claude writer$/m);
});

test('a work dir that watches sessions or PRs fails status while its watcher is missing (7 quiet hours overnight)', (t) => {
  const dir = tempDir(t);
  assert.equal(run([dir, 'status']).status, 0, 'no watch list, no watcher expected');
  writeFileSync(path.join(dir, 'prs.txt'), 'acme/app 7\n');
  assert.equal(run([dir, 'duty', 'green-watch', '--owner', 'w1']).status, 0);
  assert.equal(run([dir, 'duty', 'status-sweep', '--owner', 'w1']).status, 0);
  assert.equal(run([dir, 'writer', 'w1', '--tickets', 'ISS-1']).status, 0);
  const missing = run([dir, 'status', '--now', '2026-10-22T06:00:00Z']);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /^WATCHER-MISSING \(no watcher\.json\): re-arm watch\.sh now/m);
  writeFileSync(path.join(dir, 'watcher.json'), JSON.stringify({ pid: process.pid, startedAt: '2026-10-22T05:50:00Z', lastTickAt: '2026-10-22T05:59:00Z', intervalSeconds: 120 }));
  const armed = run([dir, 'status', '--now', '2026-10-22T06:00:00Z']);
  assert.equal(armed.status, 0, armed.stdout);
  writeFileSync(path.join(dir, 'watcher.json'), JSON.stringify({ pid: process.pid, startedAt: '2026-10-22T05:50:00Z', lastTickAt: '2026-10-22T05:59:00Z', intervalSeconds: 120, exitedAt: '2026-10-22T05:59:00Z' }));
  assert.match(run([dir, 'status', '--now', '2026-10-22T13:00:00Z']).stdout, /^WATCHER-MISSING \(exited 421m ago\)/m);
});

test('status names each live board writer the watcher reads nothing for, and its exit status stays the same', (t) => {
  const dir = tempDir(t);
  writeFileSync(path.join(dir, 'board.json'), JSON.stringify({ writers: {
    w1: { runtime: 'claude', where: 'local' },
    w2: { runtime: 'codex', where: 'remote' },
    w3: { runtime: 'codex', where: 'local' },
    w4: { runtime: 'codex', where: 'local', retiredAt: '2026-10-22T05:00:00Z', retiredReason: 'merged' },
    w5: { runtime: 'codex', where: 'cloud' },
    w6: { runtime: 'claude', where: 'local' },
    w7: { runtime: 'codex', where: 'local', status: 'DONE' },
  } }));
  mkdirSync(path.join(dir, 'sessions'));
  writeFileSync(path.join(dir, 'sessions', 'w1.json'), JSON.stringify({ runtime: 'claude', threadId: 'c1' }));
  // w3 is watched by its thread; w6 is a pane writer with no session record, watched through its pull request.
  writeFileSync(path.join(dir, 'sessions.txt'), 'local w3 T3\n');
  writeFileSync(path.join(dir, 'prs.txt'), 'acme/app 7 w1\nacme/app 9 w6\n');
  writeFileSync(path.join(dir, 'watcher.json'), JSON.stringify({ pid: process.pid, startedAt: '2026-10-22T05:50:00Z', lastTickAt: '2026-10-22T05:59:00Z', intervalSeconds: 120 }));
  const unwatched = (result) => result.stdout.split('\n').filter((line) => line.startsWith('UNWATCHED'));
  const before = run([dir, 'status', '--now', '2026-10-22T06:00:00Z']);
  assert.deepEqual(unwatched(before), [
    'UNWATCHED w1 local: no sessions.txt line names it, so the watcher never reports its turns; add the line: local w1',
    'UNWATCHED w2 remote: no sessions.txt line names it, so the watcher never reports its turns; add the line: remote w2',
  ], before.stdout);
  writeFileSync(path.join(dir, 'sessions.txt'), 'local w3 T3\nlocal w1\nremote w2\n');
  const after = run([dir, 'status', '--now', '2026-10-22T06:00:00Z']);
  assert.deepEqual(unwatched(after), [], after.stdout);
  assert.equal(before.status, after.status, 'the line is advisory');
});

test('status flags stale usage and keeps the last good time visible after READFAIL', (t) => {
  const dir = tempDir(t);
  const good = (readAt) => ({ runtime: 'codex', machine: 'local', source: 'supervisor', status: 'ok', readAt, line: 'codex-usage local under80% ok' });
  recordUsageReading(dir, good('2026-11-03T17:45:00.000Z'));
  assert.equal(run([dir, 'status', '--now', '2026-11-03T18:00:00.000Z']).status, 0, 'a 15 minute reading is fresh');
  const stale = run([dir, 'status', '--now', '2026-11-03T18:16:00.000Z']);
  assert.equal(stale.status, 1);
  assert.match(stale.stdout, /^STALE-USAGE codex local: last good 2026-11-03T17:45:00\.000Z \(31m ago\); threshold 1800s$/m);
  recordUsageReading(dir, { runtime: 'codex', machine: 'local', source: 'snapshot', status: 'readfail', readAt: '2026-11-03T18:17:00.000Z', line: 'codex-usage local unreadable READFAIL' });
  const failed = run([dir, 'status', '--now', '2026-11-03T18:17:10.000Z']);
  assert.match(failed.stdout, /^USAGE-READFAIL codex local: read failed at 2026-11-03T18:17:00\.000Z from snapshot; last good 2026-11-03T17:45:00\.000Z$/m);
  assert.match(failed.stdout, /^STALE-USAGE codex local: last good 2026-11-03T17:45:00\.000Z \(32m ago\)/m);
});

test('a writer question waiting 15 minutes is QUESTION-UNANSWERED until answered (#9118)', (t) => {
  const dir = tempDir(t);
  assert.equal(run([dir, 'question', 'w1', '--id', 'q1', '--text', 'Sort by rank or updated? If no answer by 09:04Z: rank', '--now', '2026-10-22T08:34:00Z']).status, 0);
  assert.equal(run([dir, 'status', '--now', '2026-10-22T08:48:00Z']).status, 0, 'fourteen minutes is not yet late');
  const late = run([dir, 'status', '--now', '2026-10-22T08:49:00Z']);
  assert.equal(late.status, 1);
  assert.match(late.stdout, /^QUESTION-UNANSWERED w1 q1 15m: Sort by rank or updated\?/m);
  assert.equal(run([dir, 'answered', 'w1', '--id', 'q1', '--now', '2026-10-22T08:50:00Z']).status, 0);
  assert.equal(run([dir, 'ack', 'w1', '--id', 'q1', '--now', '2026-10-22T08:52:00Z']).status, 0);
  assert.equal(run([dir, 'status', '--now', '2026-10-22T13:00:00Z']).status, 0);
  assert.equal(run([dir, 'question', 'w1', '--text', 'x']).status, 2, 'a question carries an id');
});

test('an answer the writer has not acknowledged in 15 minutes is UNACKED (answers sent three times)', (t) => {
  const dir = tempDir(t);
  assert.equal(run([dir, 'question', 'w2', '--id', 'url-cap', '--text', 'Cap URLs at 2000? Default: yes', '--now', '2026-10-22T10:00:00Z']).status, 0);
  assert.equal(run([dir, 'answered', 'w2', '--id', 'url-cap', '--now', '2026-10-22T10:05:00Z']).status, 0);
  assert.equal(run([dir, 'status', '--now', '2026-10-22T10:19:00Z']).status, 0, 'an answer has 15 minutes to be acknowledged');
  const unacked = run([dir, 'status', '--now', '2026-10-22T10:20:00Z']);
  assert.equal(unacked.status, 1);
  assert.match(unacked.stdout, /^UNACKED w2 url-cap 15m: the writer has not acknowledged your answer/m);
  assert.doesNotMatch(unacked.stdout, /QUESTION-UNANSWERED/, 'an answered question is no longer unanswered');
  assert.equal(run([dir, 'ack', 'w2', '--id', 'other']).status, 2, 'an ack names a recorded question');
  assert.equal(run([dir, 'ack', 'w2', '--id', 'url-cap', '--now', '2026-10-22T10:21:00Z']).status, 0);
  assert.equal(run([dir, 'status', '--now', '2026-10-22T11:00:00Z']).status, 0);
});

test('a watched program needs a green-watch owner; REQUIRED_DUTIES names others', (t) => {
  const dir = tempDir(t);
  writeFileSync(path.join(dir, 'prs.txt'), 'acme/app 7\n');
  writeFileSync(path.join(dir, 'watcher.json'), JSON.stringify({ pid: process.pid, startedAt: '2026-10-22T05:50:00Z', lastTickAt: '2026-10-22T05:59:00Z', intervalSeconds: 120 }));
  const now = ['--now', '2026-10-22T06:00:00Z'];
  const bare = run([dir, 'status', ...now]);
  assert.equal(bare.status, 1);
  assert.match(bare.stdout, /^MISSING-DUTY green-watch: give it an owner/m);
  assert.equal(run([dir, 'writer', 'keeper', '--tickets', 'ISS-1']).status, 0);
  assert.equal(run([dir, 'duty', 'green-watch', '--owner', 'keeper']).status, 0);
  assert.match(run([dir, 'status', ...now]).stdout, /^MISSING-DUTY status-sweep/m, 'the status sweep is a standing duty too');
  assert.equal(run([dir, 'duty', 'status-sweep', '--owner', 'keeper']).status, 0);
  assert.equal(run([dir, 'status', ...now]).status, 0);
  writeFileSync(path.join(dir, 'config.env'), 'REQUIRED_DUTIES="green-watch pr-shepherd"\n');
  assert.match(run([dir, 'status', ...now]).stdout, /^MISSING-DUTY pr-shepherd/m);
});

test('status fails on state outside the fleet home: a flat watched dir, and a session not started through fleet.sh', (t) => {
  const flat = mkdtempSync(path.join(os.tmpdir(), 'fleet-board-flat-'));
  t.after(() => rmSync(flat, { recursive: true, force: true }));
  writeFileSync(path.join(flat, 'prs.txt'), '');
  const watcher = JSON.stringify({ pid: process.pid, startedAt: '2026-10-22T05:50:00Z', lastTickAt: '2026-10-22T05:59:00Z', intervalSeconds: 120 });
  writeFileSync(path.join(flat, 'watcher.json'), watcher);
  writeFileSync(path.join(flat, 'config.env'), 'REQUIRED_DUTIES=""\n');
  const now = ['--now', '2026-10-22T06:00:00Z'];
  const flatStatus = run([flat, 'status', ...now]);
  assert.equal(flatStatus.status, 1);
  assert.match(flatStatus.stdout, /^FLAT-LAYOUT /m);
  const dir = tempDir(t);
  writeFileSync(path.join(dir, 'watcher.json'), watcher);
  writeFileSync(path.join(dir, 'config.env'), 'REQUIRED_DUTIES=""\n');
  writeFileSync(path.join(dir, 'sessions.txt'), 'remote prd723-vibe\n');
  const home = path.dirname(path.dirname(dir));
  assert.match(run([home, 'status', ...now]).stdout, /^UNMANAGED remote prd723-vibe: not started through fleet.sh/m, 'the home resolves to its active program');
  mkdirSync(path.join(dir, 'sessions'));
  writeFileSync(path.join(dir, 'sessions', 'prd723-vibe.remote.json'), '{}\n');
  assert.equal(run([home, 'status', ...now]).status, 0);
});

// 2026-10-26: a Claude pane writer committed items 1 to 3 and sat in long verification runs for over an
// hour; the answer and two scope additions sent at 14:55 and 15:15 never reached it, and its worktree stayed clean
// at that one commit. Every send reported success and nothing flagged it until the operator asked.
// A visual QA findings file (finding-brief.mjs) for `head`.
const findingsAt = (dir, head, findings = [], name = 'findings.json') => {
  const file = path.join(dir, name);
  writeFileSync(file, JSON.stringify({ head, findings }));
  return file;
};
// Rows W-01 and W-02: the accepted visual-qa-critic record for `file` at `head`, as `helpers.mjs accepted` leaves it: the local
// checkout's acceptance file, or for a remote row the fleet ledger's accepted helper in `dir`.
const acceptCritic = (dir, worktree, head, file, { local = false } = {}) => {
  if (!local) return acceptRemoteCritic(dir, worktree, head, file);
  const report = path.join(dir, 'critic-report.json');
  writeFileSync(report, JSON.stringify({ source: { head }, findings: evidenceFingerprint(file) }));
  recordAcceptedCritic(worktree, head, evidenceFingerprint(report));
  return file;
};

const gitRepo = (t) => {
  const repo = mkdtempSync(path.join(os.tmpdir(), 'fleet-board-wt-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git('init', '-q');
  writeFileSync(path.join(repo, 'filters.ts'), 'export const quickFilters = true;\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t', 'commit', '-qm', 'items 1 to 3');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  return repo;
};

test('a scope change the writer never acknowledges is UNACKED-SCOPE, and a worktree still clean at the old head is SCOPE-NOT-STARTED (2026-10-26)', (t) => {
  const dir = tempDir(t);
  const worktree = gitRepo(t);
  assert.equal(run([dir, 'writer', 'fix-13096', '--tickets', 'ISS-1', '--runtime', 'claude', '--worktree', worktree, '--now', '2026-10-26T14:49:00Z']).status, 0);
  assert.equal(run([dir, 'deliver', 'item-5', '--kind', 'scope', '--to', 'fix-13096', '--text', 'restore legacy Project Detail row selection (AC-5)', '--now', '2026-10-26T15:15:00Z']).status, 0);
  assert.equal(run([dir, 'told', 'item-5', 'fix-13096', '--now', '2026-10-26T15:15:30Z']).status, 0);
  const at = (time) => run([dir, 'status', '--now', time]);
  assert.equal(at('2026-10-26T15:29:00Z').status, 0, 'a told change has 15 minutes to be acknowledged');
  const unacked = at('2026-10-26T15:31:00Z');
  assert.equal(unacked.status, 1);
  assert.match(unacked.stdout, /^UNACKED-SCOPE item-5 fix-13096 15m: the writer has not acknowledged this scope change/m);
  assert.doesNotMatch(unacked.stdout, /SCOPE-NOT-STARTED/, 'thirty minutes pass before an unmoved head counts');
  const incident = at('2026-10-26T16:52:00Z');
  assert.match(incident.stdout, /^UNACKED-SCOPE item-5 fix-13096 96m/m);
  assert.match(incident.stdout, /^SCOPE-NOT-STARTED item-5 fix-13096 96m: its worktree is clean at [0-9a-f]{10}, the head it had when the change was sent/m);
  assert.match(incident.stdout, /1 scope unacked, 1 scope not started/);
  assert.equal(
    run([dir, 'watch-lines', '--now', '2026-10-26T16:52:00Z']).stdout,
    'board UNACKED-SCOPE item-5 fix-13096\nboard SCOPE-NOT-STARTED item-5 fix-13096\n',
    'watch lines carry no minutes, so the watcher wakes once when each appears',
  );
  assert.equal(run([dir, 'watch-lines', '--now', '2026-10-26T17:30:00Z']).stdout, run([dir, 'watch-lines', '--now', '2026-10-26T16:52:00Z']).stdout);

  const pending = run([dir, 'pending', 'fix-13096']);
  assert.equal(pending.status, 1, 'the writer reads its own pending list without waiting for the mailbox');
  assert.match(pending.stdout, /^SCOPE item-5: restore legacy Project Detail row selection \(AC-5\)$/m);
  assert.equal(run([dir, 'ack', 'fix-13096', '--id', 'item-5', '--now', '2026-10-26T16:53:00Z']).status, 0);
  assert.equal(run([dir, 'pending', 'fix-13096']).status, 0);
  const acked = at('2026-10-26T16:54:00Z');
  assert.doesNotMatch(acked.stdout, /UNACKED-SCOPE/);
  assert.match(acked.stdout, /^SCOPE-NOT-STARTED item-5 fix-13096/m, 'an acknowledgement alone does not start the work');
  writeFileSync(path.join(worktree, 'selection.ts'), 'export const rowSelection = true;\n');
  assert.equal(at('2026-10-26T16:55:00Z').status, 0, 'a change in the worktree is the work starting');
});

test('a scope change needs content and a writer whose worktree status can read; a pending answer carries its text', (t) => {
  const dir = tempDir(t);
  assert.equal(run([dir, 'writer', 'w1', '--tickets', 'ISS-1']).status, 0);
  const noTree = run([dir, 'deliver', 'c1', '--kind', 'scope', '--to', 'w1', '--text', 'add item 4']);
  assert.equal(noTree.status, 2);
  assert.match(noTree.stderr, /board writer with a worktree/);
  assert.equal(run([dir, 'writer', 'w1', '--tickets', 'ISS-1', '--worktree', gitRepo(t)]).status, 0);
  const empty = run([dir, 'deliver', 'c1', '--kind', 'scope', '--to', 'w1']);
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /carries its content/);
  assert.equal(run([dir, 'deliver', 'c1', '--kind', 'scope', '--to', 'w1', '--text', 'add item 4']).status, 0);
  assert.match(readFileSync(path.join(dir, 'board.md'), 'utf8'), /^- c1 for w1: add item 4$/m);
  assert.equal(run([dir, 'ack', 'w2', '--id', 'c1']).status, 2, 'only a recipient acknowledges a scope change');

  assert.equal(run([dir, 'question', 'w1', '--id', 'hide-default', '--text', 'Hide completed ON by default? Default: OFF']).status, 0);
  assert.equal(run([dir, 'answered', 'w1', '--id', 'hide-default', '--text', 'ON, with legacy persistence']).status, 0);
  const pending = run([dir, 'pending', 'w1']);
  assert.match(pending.stdout, /^SCOPE c1: add item 4$/m);
  assert.match(pending.stdout, /^ANSWERED hide-default: ON, with legacy persistence$/m);
  assert.equal(run([dir, 'ack', 'w1', '--id', 'hide-default']).status, 0);
  assert.equal(run([dir, 'ack', 'w1', '--id', 'c1']).status, 0);
  assert.equal(run([dir, 'pending', 'w1']).stdout, 'pending: none\n');
});

test('a unit lists its tickets on the board page and in the resume log; a fold adds and a ticket has one unit', (t) => {
  const dir = tempDir(t);
  for (const ticket of ['ISS-2', 'ISS-3']) placeLocal(t, dir, ticket);
  assert.equal(run([dir, 'writer', 'w1', '--tickets', 'ISS-1', '--pr', '7', '--repo', 'o/r']).status, 0);
  assert.equal(run([dir, 'unit', 'ISS-1', '--tickets', 'ISS-1,ISS-2', '--writer', 'w1', '--repo', 'o/r', '--now', '2026-11-09T10:00:00Z']).status, 0);
  assert.equal(run([dir, 'unit', 'ISS-1', '--tickets', 'ISS-3', '--now', '2026-11-09T11:00:00Z']).status, 0);
  const board = JSON.parse(readFileSync(path.join(dir, 'board.json'), 'utf8'));
  assert.deepEqual(board.units['ISS-1'], { tickets: ['ISS-1', 'ISS-2', 'ISS-3'], writer: 'w1', repo: 'o/r', at: '2026-11-09T10:00:00.000Z' });
  assert.match(readFileSync(path.join(dir, 'board.md'), 'utf8'), /## Units\n\n\| Unit \| Writer \| PR \| Tickets \| State \|\n\|---\|---\|---\|---\|---\|\n\| ISS-1 \| w1 \| o\/r#7 \| ISS-1, ISS-2, ISS-3 \| open \|/);
  assert.equal(readFileSync(path.join(dir, 'resume-log.md'), 'utf8'),
    '\n## 2026-11-09 10:00\n- Unit ISS-1 (w1) started: ISS-1, ISS-2\n\n## 2026-11-09 11:00\n- Unit ISS-1 (w1) folded ISS-3: ISS-1, ISS-2, ISS-3\n');
  const second = run([dir, 'unit', 'ISS-4', '--tickets', 'ISS-4,ISS-2']);
  assert.equal(second.status, 2);
  assert.match(second.stderr, /ISS-2 already belongs to unit ISS-1/);
  assert.equal(run([dir, 'unit', 'ISS-5', '--tickets', 'not-a-slug']).status, 2);
});

test('a unit closes only with its writer row\'s PR and a passing review; the board and log show it, and a new unit takes the next free name', (t) => {
  const dir = tempDir(t);
  for (const ticket of ['ISS-2', 'ISS-3']) placeLocal(t, dir, ticket);
  assert.equal(run([dir, 'writer', 'w1', '--tickets', 'ISS-1', '--pr', '7', '--repo', 'o/r']).status, 0);
  assert.equal(run([dir, 'unit', 'ISS-1', '--tickets', 'ISS-1,ISS-2', '--writer', 'w1', '--now', '2026-11-09T10:00:00Z']).status, 0);
  assert.equal(run([dir, 'unit', 'ISS-9', '--closed', '7']).status, 2, 'only a recorded unit closes');
  assert.equal(run([dir, 'unit', 'ISS-5', '--tickets', 'ISS-5']).status, 0);
  const noRow = run([dir, 'unit', 'ISS-5', '--closed', '7']);
  assert.equal(noRow.status, 2, 'a unit with no writer row cannot close');
  assert.match(noRow.stderr, /no PR recorded/);
  for (const typo of ['8', '#8', ['x', 'y#7'].join('/'), 'https://github.com/o/r/pull/70']) {
    const refused = run([dir, 'unit', 'ISS-1', '--closed', typo]);
    assert.equal(refused.status, 2, typo);
    assert.match(refused.stderr, /is not the PR on writer w1's board row/);
  }
  const unreviewed = run([dir, 'unit', 'ISS-1', '--closed', '7']);
  assert.equal(unreviewed.status, 2, 'a unit with no passing review does not close');
  assert.match(unreviewed.stderr, /unit ISS-1 has no recorded review; .*a unit closes only after every member and PRD criterion passed code review and visual QA/);
  assert.match(run([dir, 'status']).stdout, /^UNIT-UNREVIEWED ISS-1 w1 o\/r#7: unit ISS-1 has no recorded review/m, 'status says a unit with a PR is not ready');
  mkdirSync(path.join(dir, 'evidence'), { recursive: true });
  writeFileSync(path.join(dir, 'evidence', 'unit-review-ISS-1.json'), JSON.stringify({ ok: true, tickets: ['ISS-1'] }));
  assert.match(run([dir, 'unit', 'ISS-1', '--closed', '7']).stderr, /does not cover ISS-2, added after it ran/);
  writeFileSync(path.join(dir, 'evidence', 'unit-review-ISS-1.json'), JSON.stringify({ ok: true, tickets: ['ISS-1', 'ISS-2'] }));
  assert.doesNotMatch(run([dir, 'status']).stdout, /UNIT-UNREVIEWED ISS-1/);
  assert.equal(run([dir, 'unit', 'ISS-1', '--closed', 'https://github.com/o/r/pull/7', '--now', '2026-11-09T12:00:00Z']).status, 0);
  const board = JSON.parse(readFileSync(path.join(dir, 'board.json'), 'utf8'));
  assert.match(board.units['ISS-1'].closed.pr, /^o\/r#7$/);
  assert.match(readFileSync(path.join(dir, 'board.md'), 'utf8'), /\| ISS-1 \| w1 \| o\/r#7 \| ISS-1, ISS-2 \| closed with o\/r#7 \|/);
  assert.match(readFileSync(path.join(dir, 'resume-log.md'), 'utf8'), /- Unit ISS-1 \(w1\) closed with o\/r#7: ISS-1, ISS-2\n$/);
  const refold = run([dir, 'unit', 'ISS-1', '--tickets', 'ISS-3']);
  assert.equal(refold.status, 2);
  assert.match(refold.stderr, /unit ISS-1 is closed; start the new unit as ISS-1#2/);
  assert.equal(run([dir, 'unit', 'ISS-1#2', '--tickets', 'ISS-1,ISS-3', '--writer', 'w2']).status, 0, 'a closed unit no longer owns its tickets or blocks its name');
});

test("verified DONE members and their merged PR close and retire a legacy unit", t => {
  const dir = tempDir(t);
  placeLocal(t, dir, "ISS-2");
  assert.equal(run([dir, "writer", "legacy", "--tickets", "ISS-1", "--repo", "o/r"]).status, 0);
  assert.equal(run([dir, "unit", "old", "--tickets", "ISS-1,ISS-2", "--writer", "legacy"]).status, 0);
  const status = path.join(dir, "statuses.json");
  const preload = path.join(dir, "tracker.mjs");
  writeFileSync(preload, `import { readFileSync } from "node:fs";
globalThis.fetch = async url => new Response(JSON.stringify({
  status: JSON.parse(readFileSync(${JSON.stringify(status)}, "utf8"))[String(url).split("/").at(-1)]
}));`);
  const pull = path.join(dir, "pull.json");
  const gh = path.join(dir, "gh");
  writeFileSync(gh, `#!/bin/sh\ncat '${pull}'\n`, { mode: 0o700 });
  const { tokenEnv } = providerDataOr(sessionBinding(), "tickets", "statusLookup", null);
  const env = { BOARD_GH: gh, [tokenEnv]: "fixture", NODE_OPTIONS: `--import ${preload}` };
  const repo = "o/r";
  const number = 7;
  const merged = { number, url: `https://github.com/${repo}/pull/${number}`, state: "MERGED", title: "Deliver old unit", body: "ISS-1 and ISS-2" };
  const mergedRef = `${repo}#${number}`;
  const close = () => run([dir, "unit", "old", "--closed", mergedRef], env);
  writeFileSync(status, JSON.stringify({ "ISS-1": "DONE", "ISS-2": "IN_PROGRESS" }));
  writeFileSync(pull, JSON.stringify(merged));
  assert.match(close().stderr, /ISS-2.*IN_PROGRESS/);
  writeFileSync(status, JSON.stringify({ "ISS-1": "DONE", "ISS-2": "DONE" }));
  writeFileSync(pull, JSON.stringify({ ...merged, state: "CLOSED" }));
  assert.match(close().stderr, /verified MERGED/);
  writeFileSync(pull, JSON.stringify({ ...merged, body: "ISS-1 only" }));
  assert.match(close().stderr, /ISS-2/);
  writeFileSync(pull, JSON.stringify(merged));
  const done = close();
  assert.equal(done.status, 0, done.stderr);
  const retired = run([dir, "retire", "legacy", "--pr", mergedRef], env);
  assert.equal(retired.status, 0, retired.stderr);
  const board = JSON.parse(readFileSync(path.join(dir, "board.json"), "utf8"));
  assert.equal(board.units.old.closed.pr, mergedRef);
  assert.equal(board.units.old.closed.delivery.url, merged.url);
  assert.equal(board.writers.legacy.retiredPr.state, "MERGED");
});

test('status reports advisory unit member gaps and every case it cannot check', (t) => {
  const dir = tempDir(t);
  for (const ticket of ['ISS-2', 'ISS-3', 'ISS-4', 'ISS-5', 'ISS-6']) placeLocal(t, dir, ticket);
  const worktree = mkdtempSync(path.join(os.tmpdir(), 'fleet-board-unit-wt-'));
  const plain = mkdtempSync(path.join(os.tmpdir(), 'fleet-board-unit-plain-'));
  t.after(() => { rmSync(worktree, { recursive: true, force: true }); rmSync(plain, { recursive: true, force: true }); });
  execFileSync('git', ['init', '-q', worktree]);
  const gitDir = execFileSync('git', ['-C', worktree, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim();
  const record = (memberTickets) => writeFileSync(path.join(gitDir, 'vibe-session.json'), JSON.stringify({ liveTicket: 'ISS-1', memberTickets }));
  assert.equal(run([dir, 'writer', 'w1', '--tickets', 'ISS-1', '--worktree', worktree]).status, 0);
  assert.equal(run([dir, 'unit', 'ISS-1', '--tickets', 'ISS-1,ISS-2,ISS-3', '--writer', 'w1']).status, 0);
  let status = run([dir, 'status']);
  assert.equal(status.status, 0, status.stdout + status.stderr);
  assert.match(status.stdout, /^UNIT-MEMBERS-UNCHECKED ISS-1 w1: no vibe session record in its worktree yet;/m);
  record(['ISS-2']);
  status = run([dir, 'status']);
  assert.equal(status.status, 0, status.stdout + status.stderr);
  assert.match(status.stdout, /^UNIT-MEMBERS-UNRECORDED ISS-1 w1: ISS-3; the writer runs vibe-sessions\.mjs touch/m);
  record(['ISS-2', 'ISS-3']);
  status = run([dir, 'status']);
  assert.doesNotMatch(status.stdout, /UNIT-MEMBERS/);
  assert.match(status.stdout, /, 0 unit member problems/);
  assert.equal(run([dir, 'writer', 'w2', '--tickets', 'ISS-4', '--worktree', plain]).status, 0);
  assert.equal(run([dir, 'writer', 'w3', '--tickets', 'ISS-5', '--where', 'remote', '--worktree', worktree]).status, 0);
  assert.equal(run([dir, 'writer', 'w4', '--tickets', 'ISS-6', '--pr', '9']).status, 0);
  for (const [unit, writer] of [['ISS-4', 'w2'], ['ISS-5', 'w3'], ['ISS-6', 'w4'], ['ISS-7', 'ghost'], ['ISS-8', '']]) {
    assert.equal(run([dir, 'unit', unit, '--tickets', unit, ...(writer ? ['--writer', writer] : [])]).status, 0);
  }
  status = run([dir, 'status']);
  assert.equal(status.status, 1, status.stdout + status.stderr);
  assert.match(status.stdout, /^UNIT-UNREVIEWED ISS-6 w4 #9:/m);
  for (const line of [
    /^UNIT-MEMBERS-UNCHECKED ISS-4 w2: cannot read its session record/m,
    /^UNIT-MEMBERS-UNCHECKED ISS-5 w3: remote writer; its session record is on the owning machine;/m,
    /^UNIT-MEMBERS-UNCHECKED ISS-6 w4: its writer row has no --worktree;/m,
    /^UNIT-MEMBERS-UNCHECKED ISS-7 ghost: no board row for writer ghost;/m,
    /^UNIT-MEMBERS-UNCHECKED ISS-8 -: the unit has no writer;/m,
  ]) assert.match(status.stdout, line);
  assert.match(status.stdout, /, 5 unit member problems/);
});

// After a compaction the hooks read the fleet home, so a program kept in a flat dir outside it was acted on
// as a stale one (operator ruling, 2026-11-11): the board refuses to write there and still reads.
test('the board refuses writes to a flat dir outside a fleet home and still reports status there', (t) => {
  const flat = mkdtempSync(path.join(os.tmpdir(), 'fleet-board-flat-write-'));
  t.after(() => rmSync(flat, { recursive: true, force: true }));
  writeFileSync(path.join(flat, 'config.env'), 'REQUIRED_DUTIES=""\n');
  const refused = run([flat, 'duty', 'main-health', '--owner', 'main-ci-watch']);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /not a program in a fleet home.*fleet-home\.mjs migrate/s);
  assert.equal(existsSync(path.join(flat, 'board.json')), false);
  assert.match(run([flat, 'status']).stdout, /^board: 0 writers/m);
  const dir = tempDir(t);
  assert.equal(run([dir, 'duty', 'main-health', '--owner', 'main-ci-watch']).status, 0, 'a program in a home is written');
});

test('with no tracker bound a watched program needs only its green-watch owner, never a status sweep', (t) => {
  const dir = tempDir(t, { initializedRulings: true });
  const generic = { CLAUDE_CODE_SESSION_ID: '', CODEX_THREAD_ID: '' };
  writeFileSync(path.join(dir, 'prs.txt'), 'acme/app 7\n');
  writeFileSync(path.join(dir, 'watcher.json'), JSON.stringify({ pid: process.pid, startedAt: '2026-10-22T05:50:00Z', lastTickAt: '2026-10-22T05:59:00Z', intervalSeconds: 120 }));
  const now = ['--now', '2026-10-22T06:00:00Z'];
  assert.match(run([dir, 'status', ...now], generic).stdout, /^MISSING-DUTY green-watch/m);
  const evidence = path.join(dir, 'placement.json');
  writeFileSync(evidence, JSON.stringify({ codeOnly: false, needsRunningApp: true, localEvidence: ['web screenshots'] }));
  assert.equal(run([dir, 'placement', '#1', '--evidence', evidence], generic).status, 0, 'a local work id is placed like a ticket');
  const writer = run([dir, 'writer', 'keeper', '--tickets', '#1', '--repo', 'acme/app'], generic);
  assert.equal(writer.status, 0, writer.stderr);
  assert.equal(run([dir, 'duty', 'green-watch', '--owner', 'keeper'], generic).status, 0);
  const status = run([dir, 'status', ...now], generic);
  assert.doesNotMatch(status.stdout, /status-sweep/);
  assert.deepEqual([status.status, /^RULINGS-UNCHECKED writer keeper:/m.test(status.stdout)], [0, false], status.stdout);
});

test('a fleet helper can record tracker slugs without a bound tracker', (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'fleet-board-helper-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'programs', 'p1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(home, 'current'), 'p1\n');
  const bin = path.join(home, 'bin');
  mkdirSync(bin);
  // The test only needs this one board process to have a readable lock identity.
  writeFileSync(path.join(bin, 'ps'), '#!/bin/sh\nprintf "fixture process %s\\n" "$4"\n', { mode: 0o755 });
  const unbound = { CLAUDE_CODE_SESSION_ID: '', CODEX_THREAD_ID: '', PATH: bin + path.delimiter + process.env.PATH };
  const unit = (tickets) => run([dir, 'unit', 'fixes', '--tickets', tickets], unbound);
  const recorded = unit('ISS-1,TEAM2-7,#42');
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'board.json'), 'utf8')).units.fixes.tickets, ['ISS-1', 'TEAM2-7', '#42']);
  assert.match(unit('ISS-nope').stderr, /unit needs --tickets/);
});

/** A writer worktree whose branch commits `files` over its trusted origin/main; returns its git runner and the heads. */
const uiWriter = (t, files) => {
  const wt = gitRepo(t);
  const git = (...args) => execFileSync('git', ['-C', wt, '-c', 'user.name=t', '-c', 'user.email=t', ...args], { encoding: 'utf8' }).trim();
  const heads = files.map((file) => {
    mkdirSync(path.dirname(path.join(wt, file)), { recursive: true });
    writeFileSync(path.join(wt, file), `${file}\n`);
    git('add', '.');
    git('commit', '-qm', file);
    return git('rev-parse', 'HEAD');
  });
  return { wt, git, heads };
};

test('ready visual QA excludes UI paths inherited from the fetched default after a stale base pin', (t) => {
  const { wt, git, heads } = uiWriter(t, ['apps/app/header.tsx', 'README.md', 'apps/app/footer.tsx']);
  const oldBase = git('rev-parse', `${heads[0]}^`);
  git('update-ref', 'refs/remotes/origin/trunk', heads[0]);
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  const row = { worktree: wt, trustedBase: { oid: oldBase } };
  assert.equal(readyVisualQa(row, heads[1]).required, false);
  assert.throws(() => readyVisualQa(row, heads[2]), /visual QA is required/);
});

test('writer ready accepts managed reasons covering every changed UI path without rounds', t => {
  const dir = tempDir(t);
  const files = ['apps/app/header.d.ts', 'apps/app/footer.d.ts'];
  const { wt, heads } = uiWriter(t, files);
  const head = heads.at(-1);
  const findings = path.join(dir, 'findings.json');
  assert.equal(run([dir, 'writer', 'w', '--tickets', 'ISS-1', '--worktree', wt, '--head', head]).status, 0);
  const ready = paths => {
    const uncaptured = paths.map(file => ({ path: file, reason: 'type declaration only', verdict: 'accepted' }));
    writeFileSync(findings, JSON.stringify(managedFindingsRecord({ head, findings: [], uncaptured })));
    return run([dir, 'writer', 'w', '--tickets', 'ISS-1', '--ready', head,
      '--visual-qa', acceptCritic(dir, wt, head, findings, { local: true })]);
  };
  const incomplete = ready(files.slice(0, 1));
  assert.equal(incomplete.status, 2, incomplete.stderr);
  assert.match(incomplete.stderr, /visual QA needs captured rounds: use a native visual-qa-critic/);
  const complete = ready(files);
  assert.equal(complete.status, 0, complete.stderr);
});

test('a UI head needs dispositioned visual QA to be marked ready, and status reports stale findings', (t) => {
  const dir = tempDir(t);
  const { wt, heads } = uiWriter(t, ['apps/app/header.tsx', 'apps/app/footer.tsx']);
  const head = heads.at(-1);
  assert.equal(run([dir, 'writer', 'w', '--tickets', 'ISS-1', '--worktree', wt, '--head', head]).status, 0);
  const ready = (...extra) => run([dir, 'writer', 'w', '--tickets', 'ISS-1', '--ready', head, ...extra]);
  const missing = ready();
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /visual QA is required before this head is called ready \(2 changed file\(s\) under the repository's UI paths[\s\S]*run the repository's visual QA skill/);
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'board.json'), 'utf8')).writers.w.ready, undefined, 'nothing is recorded');
  assert.match(ready('--visual-qa', findingsAt(dir, heads[0])).stderr, /ran on [0-9a-f]{40}, not the current source/, 'findings for an older head are stale');
  const open = [{ id: 'F1', summary: 'clipped', route: '/', viewport: '1280', selector: 'h1', touchedSurface: true }];
  assert.match(ready('--visual-qa', acceptCritic(dir, wt, head, findingsAt(dir, head, open), { local: true })).stderr, /F1: a finding on a touched surface needs disposition/);
  const findings = path.join(dir, 'findings.json');
  writeFileSync(findings, JSON.stringify(capturedFindings(dir, { head, findings: [{ ...open[0], disposition: `fixed: ${head}` }] },
    ['apps/app/header.tsx', 'apps/app/footer.tsx'])));
  assert.equal(ready('--visual-qa', acceptCritic(dir, wt, head, findings, { local: true })).status, 0);
  // Match the board head so the status exit code reflects the visual QA advisory alone.
  const pushed = ['--pushed', `w=${head}`];
  writeFileSync(findings, JSON.stringify({ head, findings: open }));
  const changed = run([dir, 'status', ...pushed]);
  assert.equal(changed.status, 0, changed.stdout);
  assert.match(changed.stdout, /^VISUAL-QA-MISSING w [0-9a-f]+: visual QA findings .* changed since the ready declaration/m);
  rmSync(findings);
  const removed = run([dir, 'status', ...pushed]);
  assert.equal(removed.status, 0, removed.stdout);
  assert.match(removed.stdout, /^VISUAL-QA-MISSING w [0-9a-f]+: visual QA findings for ready head [0-9a-f]+ cannot be read/m);
  assert.match(readFileSync(path.join(dir, 'board.md'), 'utf8'), /w: ready [0-9a-f]+, tickets ISS-1, visual QA covered \(2 changed file\(s\)/, 'the log says what the verdict was');
});

test('a ready head outside the UI paths needs no findings, and one with no declared UI paths records why', (t) => {
  const dir = tempDir(t);
  const { wt, heads } = uiWriter(t, ['apps/api/route.ts', 'README.md']);
  assert.equal(run([dir, 'writer', 'w', '--tickets', 'ISS-1', '--worktree', wt, '--ready', heads.at(-1)]).status, 0);
  const generic = { CLAUDE_CODE_SESSION_ID: '', CODEX_THREAD_ID: '' };
  const ui = uiWriter(t, ['apps/app/header.tsx']);
  writeFileSync(path.join(dir, 'placement.json'), JSON.stringify({ codeOnly: false, needsRunningApp: true, localEvidence: ['web screenshots'] }));
  assert.equal(run([dir, 'placement', '#2', '--evidence', path.join(dir, 'placement.json')], generic).status, 0);
  assert.equal(run([dir, 'writer', 'g', '--tickets', '#2', '--repo', 'other/ui', '--worktree', ui.wt, '--ready', ui.heads[0]], generic).status, 0);
  const row = JSON.parse(readFileSync(path.join(dir, 'board.json'), 'utf8')).writers.g;
  assert.equal(row.visualQa.required, false);
  assert.match(row.visualQa.reason, /declares no UI paths/);
});

test('status reports ready-head warnings without refusing, including on a legacy board', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-board-advisory-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { wt, heads } = uiWriter(t, ['apps/api/route.ts']);
  const base = execFileSync('git', ['-C', wt, 'rev-parse', 'origin/main'], { encoding: 'utf8' }).trim();
  writeFileSync(path.join(dir, 'board.json'), JSON.stringify({
    writers: { w: { worktree: wt, ready: base, trustedBase: { oid: base } } },
  }));
  const check = run([dir, 'status']);
  assert.equal(check.status, 0, check.stdout);
  assert.match(check.stdout, /VISUAL-QA-MISSING w [0-9a-f]+: no visual QA verdict for ready head/);
  assert.match(check.stdout, new RegExp(`UNREADY-COMMIT w ${heads[0]}`));
  const watched = run([dir, 'watch-lines']);
  assert.equal(watched.status, 0, watched.stderr);
  assert.match(watched.stdout, /board UNREADY-COMMIT w/);
});

test("settled fleet watcher reports a locally completed writer with no remote branch after the grace period", t => {
  const dir = tempDir(t);
  const tree = path.join(dir, "checkout");
  const remote = path.join(dir, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  execFileSync("git", ["init", "-q", "-b", "topic", tree]);
  execFileSync("git", ["-C", tree, "remote", "add", "origin", remote]);
  writeFileSync(path.join(dir, "program.json"), JSON.stringify({ shape: "one-writer" }));
  const done = run([dir, "writer", "w", "--tickets", "ISS-1", "--status", "DONE", "--worktree", tree,
    "--now", "2026-11-20T10:00:00Z"]);
  assert.equal(done.status, 0, done.stderr);
  assert.doesNotMatch(run([dir, "watch-lines", "--now", "2026-11-20T10:01:00Z"]).stdout, /HANDOFF-MISSING/);
  const late = run([dir, "watch-lines", "--now", "2026-11-20T11:00:00Z"]);
  assert.match(late.stdout, /HANDOFF-MISSING w/);
});

test('a live writer moves to a same-ticket follow-up after GitHub verifies the old PR merged', (t) => {
  const dir = tempDir(t);
  const repo = 'example/widgets';
  const oldBranch = 'vibe/original';
  const newBranch = 'vibe/follow-up';
  const oldHead = 'a'.repeat(40);
  const newHead = 'b'.repeat(40);
  const worktree = path.join(dir, 'checkout');
  const git = (...args) => execFileSync('git', ['-C', worktree, ...args]);
  mkdirSync(worktree);
  git('init', '-q', '-b', oldBranch);
  git('-c', 'user.name=Test', '-c', 'user.email=test', 'commit', '--allow-empty', '-qm', 'initial');
  const writer = [dir, 'writer', 'live'];
  const started = run([...writer, '--tickets', 'ISS-1', '--runtime', 'codex', '--worktree', worktree,
    '--repo', repo, '--pr', '41', '--head', oldHead, '--status', 'DONE']);
  assert.equal(started.status, 0, started.stderr);
  writeFileSync(path.join(dir, 'sessions.txt'), 'local live\n');
  assert.match(run([...writer, '--retired', '--pr', '41']).stderr, /active or unverified session still owns the writer/);

  const file = path.join(dir, 'board.json');
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  const board = read();
  Object.assign(board.writers.live, {
    ready: oldHead, readyHeads: [oldHead], visualQa: { head: oldHead }, trustedBase: { oid: 'c'.repeat(40) },
    mergeListed: { head: oldHead }, mergeHold: { reason: 'waiting for QA' },
  });
  writeFileSync(file, JSON.stringify(board));
  git('branch', '-m', newBranch);
  const gh = path.join(dir, 'gh-follow-up');
  const pull = { number: 41, url: `https://github.com/${repo}/pull/41`, state: 'MERGED', headRefName: oldBranch, headRefOid: oldHead };
  const record = (response = pull) => writeFileSync(gh,
    `#!/bin/sh\n[ "$1 $2 $3 $4 $5" = "pr view 41 --repo ${repo}" ] || exit 1\nprintf '%s\\n' '${JSON.stringify(response)}'\n`, { mode: 0o700 });
  const followUp = [...writer, '--pr', '42', '--branch', newBranch];
  for (const [index, response] of [{ ...pull, state: 'OPEN' }, { ...pull, url: 'https://github.com/other/widgets/pull/41' }].entries()) {
    writeFileSync(file, JSON.stringify(board));
    record(response);
    const unverified = run(followUp, { BOARD_GH: gh });
    assert.equal(unverified.status, 0, unverified.stderr);
    assert.match(unverified.stderr, new RegExp(`^Warning \\[HELD_PR_NOT_TERMINAL\\]: the held PR example\\/widgets#41 is ${response.state}, not verified closed or merged, and its hold \\(waiting for QA\\) is released`, 'm'));
    assertAdvised(dir, unverified, 'HELD_PR_NOT_TERMINAL', index + 1);
    const row = read().writers.live;
    assert.deepEqual([row.pr, row.mergeHold, row.mergedPulls], ['42', undefined, undefined], 'the writer moves on and an unverified pull is never archived as merged');
  }
  writeFileSync(file, JSON.stringify(board));
  record();
  const moved = run(followUp, { BOARD_GH: gh });
  assert.equal(moved.status, 0, moved.stderr);
  const { writers, log } = read();
  const { live } = writers;
  assert.deepEqual(Object.keys(writers), ['live']);
  assert.equal(live.pr, '42');
  assert.equal(live.branch, newBranch);
  assert.equal(live.head, undefined);
  assert.deepEqual(live.tickets, board.writers.live.tickets);
  for (const field of ['repo', 'runtime', 'worktree', 'startedAt']) assert.equal(live[field], board.writers.live[field]);
  for (const field of ['retiredAt', 'ready', 'readyHeads', 'visualQa', 'trustedBase', 'status', 'doneAt', 'mergeListed', 'mergeHold']) {
    assert.equal(live[field], undefined, field);
  }
  assert.deepEqual(live.mergedPulls, [{ repo, number: 41, url: pull.url, state: 'MERGED', branch: oldBranch, head: oldHead }]);
  assert.match(log.at(-1), /example\/widgets#41 merged.*pr 42/);
  assert.equal(run([...followUp, '--head', newHead], { BOARD_GH: gh }).status, 0);
  assert.equal(read().writers.live.head, newHead);
  assert.deepEqual(read().writers.live.mergedPulls, live.mergedPulls);
});

test('a board move keeps the writer and unit while replacing its checkout coordinates', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'board.json');
  const previous = path.join(dir, 'old-checkout');
  const destination = path.join(dir, 'new-checkout');
  const ticketFields = { tickets: ['MOCK-1'], repo: 'example/garden', pr: '12', mergeHold: { reason: 'waiting for QA' } };
  const unit = { writer: 'fern', tickets: ['MOCK-1', 'MOCK-2'], repo: 'example/garden' };
  const checkoutEvidence = { branch: 'old-branch', head: 'a'.repeat(40), headAt: 'then', ready: 'a'.repeat(40),
    readyHeads: ['a'.repeat(40)], visualQa: { required: false }, trustedBase: { oid: 'b'.repeat(40) } };
  writeFileSync(file, JSON.stringify({
    writers: { fern: { ...ticketFields, ...checkoutEvidence, worktree: previous, runtime: 'codex', where: 'local' } },
    units: { seedlings: unit },
  }));

  const result = run([dir, 'move', 'fern', '--worktree', destination, '--runtime', 'claude', '--where', 'remote']);
  assert.equal(result.status, 0, result.stderr);
  const { writers, units, log } = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(writers), ['fern']);
  assert.deepEqual(units, { seedlings: unit });
  const { updatedAt, ...writer } = writers.fern;
  assert.deepEqual(writer, { ...ticketFields, worktree: destination, runtime: 'claude', where: 'remote' });
  assert.equal(log.at(-1), `${updatedAt} fern: moved (runtime codex -> claude, where local -> remote, worktree ${previous} -> ${destination})`);
  assert.ok(readFileSync(path.join(dir, 'board.md'), 'utf8').includes(log.at(-1)));
});

test("a replacement pull request needs its own operator list admission",t=>{
  const dir=tempDir(t),file=path.join(dir,"board.json");
  assert.equal(run([dir,"writer","w1","--tickets","ISS-1","--pr","41","--repo","example/widgets"]).status,0);
  const board=JSON.parse(readFileSync(file,"utf8"));board.writers.w1.mergeListed={head:"a".repeat(40),at:"previous"};
  writeFileSync(file,JSON.stringify(board));writeFileSync(path.join(dir,"rulings.md"),'- Ruling 2026-11-24 (operator message: chat): "Replace the pull request" for ISS-1\n');
  const result=run([dir,"writer","w1","--pr","42","--head","b".repeat(40),"--separate-reason","Replace the pull request"]);
  assert.equal(result.status,0,result.stderr);
  assert.ok(!JSON.parse(readFileSync(file,"utf8")).writers.w1.mergeListed);
});

test("replacing a held pull warns and records unless GitHub verifies it terminal, and the writer moves on either way",t=>{
  const dir=tempDir(t),file=path.join(dir,"board.json"),gh=path.join(dir,"gh-hold");
  assert.equal(run([dir,"writer","w1","--tickets","ISS-1","--pr","41","--repo","example/widgets"]).status,0);
  const board=JSON.parse(readFileSync(file,"utf8"));board.writers.w1.mergeHold={head:"a".repeat(40),reason:"operator QA"};
  writeFileSync(path.join(dir,"rulings.md"),'- Ruling 2026-11-24 (operator message: chat): "Replace the pull request" for ISS-1\n');
  for(const state of ["OPEN","CLOSED"]){
    writeFileSync(file,JSON.stringify(board));
    writeFileSync(gh,"#!/bin/sh\n[ \"$3\" = 41 ] || exit 1\necho '"+JSON.stringify({number:41,url:"https://github.com/example/widgets/pull/41",state,isDraft:false})+"'\n");chmodSync(gh,0o700);
    const result=run([dir,"writer","w1","--pr","42","--separate-reason","Replace the pull request"],{BOARD_GH:gh}),row=JSON.parse(readFileSync(file,"utf8")).writers.w1;
    assert.equal(result.status,0,result.stderr);
    assert.equal(String(row.pr),"42");
    assert.equal(Boolean(row.mergeHold),false);
    if(state==="OPEN"){
      assert.match(result.stderr,/^Warning \[HELD_PR_NOT_TERMINAL\]: the held PR example\/widgets#41 is OPEN, not verified closed or merged, and its hold \(operator QA\) is released\. Suggested route: /m);
      assertAdvised(dir,result,"HELD_PR_NOT_TERMINAL",1);
    } else assert.doesNotMatch(result.stderr,/HELD_PR_NOT_TERMINAL/);
  }
});

test("retiring a held writer warns and records unless GitHub verifies the original pull terminal, and retires either way",t=>{
  const dir=tempDir(t),file=path.join(dir,"board.json"),gh=path.join(dir,"gh-held-history");
  assert.equal(run([dir,"writer","w1","--tickets","ISS-1","--pr","41","--repo","example/widgets"]).status,0);
  const board=JSON.parse(readFileSync(file,"utf8"));board.writers.w1.mergeHold={reason:"QA"};
  let warned=0;
  for(const [state,number,verified] of [["OPEN",41,false],["MERGED",42,false],["CLOSED",41,true]]){
    writeFileSync(file,JSON.stringify(board));
    writeFileSync(gh,"#!/bin/sh\necho '"+JSON.stringify({number,url:"https://github.com/example/widgets/pull/"+number,state})+"'\n");chmodSync(gh,0o700);
    const result=run([dir,"retire","w1","--reason","operator requested retirement"],{BOARD_GH:gh});
    assert.equal(result.status,0,result.stderr);
    const row=JSON.parse(readFileSync(file,"utf8")).writers.w1;
    assert.deepEqual([Boolean(row.retiredAt),row.mergeHold],[true,undefined]);
    if(verified) assert.doesNotMatch(result.stderr,/HELD_PR_NOT_TERMINAL/);
    else {
      assert.match(result.stderr,new RegExp(`^Warning \\[HELD_PR_NOT_TERMINAL\\]: the held PR example\\/widgets#41 is ${state}, not verified closed or merged, and its hold \\(QA\\) is released`,"m"));
      assertAdvised(dir,result,"HELD_PR_NOT_TERMINAL",++warned);
    }
  }
});

test("merge-list-add promotes a held draft only for its pushed ready head, and the board records that head",t=>{
  const dir=tempDir(t),file=path.join(dir,"board.json"),gh=path.join(dir,"gh-transition"),draft=path.join(dir,"draft"),calls=path.join(dir,"gh-calls");
  const head="d".repeat(40);
  assert.equal(run([dir,"writer","w1","--tickets","ISS-1","--pr","41","--repo","example/widgets"]).status,0);
  writeFileSync(draft,"false");
  writeFileSync(gh,["#!/bin/sh",`echo "$*" >> '${calls}'`,
    `if [ "$2" = ready ]; then case "$*" in *--undo*) echo true > '${draft}';; *) echo false > '${draft}';; esac; exit 0; fi`,
    `[ "$3" = 41 ] || exit 1`,
    `printf '{"number":41,"url":"https://github.com/example/widgets/pull/41","state":"OPEN","isDraft":%s,"headRefOid":"${head}"}\\n' "$(cat '${draft}')"`].join("\n")+"\n");
  chmodSync(gh,0o700);
  const board=JSON.parse(readFileSync(file,"utf8"));board.writers.w1.head=head;writeFileSync(file,JSON.stringify(board));
  assert.equal(run([dir,"hold-pr","w1","--reason","operator QA"],{BOARD_GH:gh}).status,0);
  assert.equal(readFileSync(draft,"utf8").trim(),"true");
  const stale=JSON.parse(readFileSync(file,"utf8"));stale.writers.w1.ready="e".repeat(40);stale.writers.w1.visualQa={head:"e".repeat(40),required:false};writeFileSync(file,JSON.stringify(stale));
  const unverified=run([dir,"merge-list-add","w1"],{BOARD_GH:gh});
  assert.equal(unverified.status,0,unverified.stderr);
  assert.match(unverified.stderr,/^Warning \[MERGE_LIST_UNVERIFIED\]: w1 example\/widgets#41 goes on the merge list at d{40} with no recorded ready head matching the PR head\. Suggested route: /m);
  assertAdvised(dir,unverified,"MERGE_LIST_UNVERIFIED",1);
  assert.equal(readFileSync(draft,"utf8").trim(),"false","a ready head the PR does not carry still goes on the merge list");
  assert.deepEqual(JSON.parse(readFileSync(file,"utf8")).writers.w1.mergeListed.unverified,["no recorded ready head matching the PR head"]);
  assert.equal(run([dir,"hold-pr","w1","--reason","operator QA"],{BOARD_GH:gh}).status,0);
  assert.equal(readFileSync(draft,"utf8").trim(),"true");
  const ready=JSON.parse(readFileSync(file,"utf8"));ready.writers.w1.ready=head;ready.writers.w1.visualQa={head,required:false};writeFileSync(file,JSON.stringify(ready));
  const promoted=run([dir,"merge-list-add","w1"],{BOARD_GH:gh});
  assert.equal(promoted.status,0,promoted.stderr);
  assert.equal(readFileSync(draft,"utf8").trim(),"false","admission to the operator list is what makes the PR ready");
  assert.match(readFileSync(calls,"utf8").trim().split("\n").filter((line)=>line.startsWith("pr ready")).at(-1),/^pr ready 41 --repo example\/widgets$/);
  const listed=JSON.parse(readFileSync(file,"utf8")).writers.w1.mergeListed;
  assert.deepEqual([listed.head,listed.unverified],[head,undefined]);
  assert.doesNotMatch(promoted.stderr,/MERGE_LIST_UNVERIFIED/);
});

test("hold-pr persists its reason and turns the exact fleet PR to draft, and merge-list-add without a verified ready head warns, records and admits",t=>{
  const dir=tempDir(t),file=path.join(dir,"board.json"),gh=path.join(dir,"gh-transition"),draft=path.join(dir,"draft"),calls=path.join(dir,"gh-calls");
  const head="c".repeat(40);
  assert.equal(run([dir,"writer","w1","--tickets","ISS-1","--pr","41","--repo","example/widgets"]).status,0);
  const board=JSON.parse(readFileSync(file,"utf8"));board.writers.w1.head=head;writeFileSync(file,JSON.stringify(board));
  writeFileSync(draft,"false");
  writeFileSync(gh,["#!/bin/sh",`echo "$*" >> '${calls}'`,
    `if [ "$2" = ready ]; then case "$*" in *--undo*) echo true > '${draft}';; *) echo false > '${draft}';; esac; exit 0; fi`,
    `[ "$3" = 41 ] || exit 1`,
    `printf '{"number":41,"url":"https://github.com/example/widgets/pull/41","state":"OPEN","isDraft":%s,"headRefOid":"${head}"}\\n' "$(cat '${draft}')"`].join("\n")+"\n");
  chmodSync(gh,0o700);
  const noReason=run([dir,"hold-pr","w1"],{BOARD_GH:gh});
  assert.notEqual(noReason.status,0);assert.match(noReason.stderr,/one-line --reason/);
  const held=run([dir,"hold-pr","w1","--reason","operator QA"],{BOARD_GH:gh});
  assert.equal(held.status,0,held.stderr);
  const row=JSON.parse(readFileSync(file,"utf8")).writers.w1;
  assert.deepEqual({reason:row.mergeHold.reason,head:row.mergeHold.head},{reason:"operator QA",head});
  assert.equal(readFileSync(draft,"utf8").trim(),"true","GitHub draft state now protects the hold");
  assert.match(readFileSync(calls,"utf8"),/pr ready 41 --repo example\/widgets --undo/);
  const unverified=run([dir,"merge-list-add","w1"],{BOARD_GH:gh});
  assert.equal(unverified.status,0,unverified.stderr);
  assert.match(unverified.stderr,/^Warning \[MERGE_LIST_UNVERIFIED\]: w1 example\/widgets#41 goes on the merge list at c{40} with no recorded ready head matching the PR head/m);
  assertAdvised(dir,unverified,"MERGE_LIST_UNVERIFIED",1);
  assert.equal(readFileSync(draft,"utf8").trim(),"false","an unverified admission still promotes the PR");
  const listed=JSON.parse(readFileSync(file,"utf8")).writers.w1;
  assert.deepEqual([listed.mergeListed.head,listed.mergeListed.unverified[0],listed.mergeHold],[head,"no recorded ready head matching the PR head",undefined]);
  const other=run([dir,"hold-pr","w2","--reason","x"],{BOARD_GH:gh});
  assert.notEqual(other.status,0);assert.match(other.stderr,/GitHub transition requires an active writer with a recorded PR/);
});

test("AC-6 D-09 M-01: merge-list-add admits a unit whose recorded review gaps are all disposed, and warns, records and admits one with an undisposed gap",t=>{
  const dir=tempDir(t),file=path.join(dir,"board.json"),gh=path.join(dir,"gh-transition"),draft=path.join(dir,"draft");
  const head="f".repeat(40);
  assert.equal(run([dir,"writer","w1","--tickets","ISS-1","--pr","41","--repo","example/widgets"]).status,0);
  placeLocal(t,dir,"ISS-2");
  const unit=run([dir,"unit","ISS-1","--tickets","ISS-1,ISS-2","--writer","w1","--now","2026-11-26T10:00:00Z"]);
  assert.equal(unit.status,0,unit.stderr);
  writeFileSync(draft,"false");
  writeFileSync(gh,["#!/bin/sh",
    `if [ "$2" = ready ]; then case "$*" in *--undo*) echo true > '${draft}';; *) echo false > '${draft}';; esac; exit 0; fi`,
    `[ "$3" = 41 ] || exit 1`,
    `printf '{"number":41,"url":"https://github.com/example/widgets/pull/41","state":"OPEN","isDraft":%s,"headRefOid":"${head}"}\\n' "$(cat '${draft}')"`].join("\n")+"\n");
  chmodSync(gh,0o700);
  const board=JSON.parse(readFileSync(file,"utf8"));Object.assign(board.writers.w1,{head,ready:head,visualQa:{head,required:false}});writeFileSync(file,JSON.stringify(board));
  assert.equal(run([dir,"hold-pr","w1","--reason","operator QA"],{BOARD_GH:gh}).status,0);
  const disposed={ticket:"ISS-1",criterion:"AC-2",missing:["no visual QA"],rulings:"/program/rulings.md",line:3,ruling:"- Ruling 2026-11-25 (operator message: chat): \"ISS-1 AC-2 is covered elsewhere\"."};
  const undisposed={ticket:"ISS-2",criterion:"AC-1",missing:["no code review"]};
  mkdirSync(path.join(dir,"evidence"),{recursive:true});
  const record=(review)=>writeFileSync(path.join(dir,"evidence","unit-review-ISS-1.json"),JSON.stringify({tickets:["ISS-1","ISS-2"],problems:[],...review}));
  record({ok:false,gaps:[undisposed],disposedGaps:[disposed]});
  const unverified=run([dir,"merge-list-add","w1"],{BOARD_GH:gh});
  assert.equal(unverified.status,0,unverified.stderr);
  assert.match(unverified.stderr,/^Warning \[MERGE_LIST_UNVERIFIED\]: w1 example\/widgets#41 goes on the merge list at f{40} with UNIT-UNREVIEWED ISS-1 w1 example\/widgets#41: unit ISS-1's review has 1 gaps and 0 problems/m);
  assertAdvised(dir,unverified,"MERGE_LIST_UNVERIFIED",1);
  assert.equal(readFileSync(draft,"utf8").trim(),"false","an undisposed gap no longer keeps the PR in draft");
  const gap=JSON.parse(readFileSync(file,"utf8")).writers.w1.mergeListed;
  assert.equal(gap.head,head);
  assert.equal(gap.unverified.length,1);assert.match(gap.unverified[0],/unit ISS-1's review has 1 gaps/);
  assert.equal(run([dir,"hold-pr","w1","--reason","operator QA"],{BOARD_GH:gh}).status,0);
  assert.equal(readFileSync(draft,"utf8").trim(),"true");
  record({ok:true,gaps:[],disposedGaps:[disposed]});
  const admitted=run([dir,"merge-list-add","w1"],{BOARD_GH:gh});
  assert.equal(admitted.status,0,admitted.stderr);
  assert.equal(readFileSync(draft,"utf8").trim(),"false","a review whose only gaps are disposed admits the unit");
  assert.equal(JSON.parse(readFileSync(file,"utf8")).writers.w1.mergeListed.head,head);
  assert.equal(JSON.parse(readFileSync(file,"utf8")).writers.w1.mergeListed.unverified,undefined);
  assert.doesNotMatch(admitted.stderr,/MERGE_LIST_UNVERIFIED/);
});

test("board.mjs unit can fold work into a writer with a push-ready head", (t) => {
  const dir = tempDir(t);
  for (const ticket of ['ISS-2', 'ISS-3']) placeLocal(t, dir, ticket);
  assert.equal(run([dir, 'writer', 'w1', '--tickets', 'ISS-1', '--pr', '7', '--repo', 'o/r']).status, 0);
  assert.equal(run([dir, 'unit', 'ISS-1', '--tickets', 'ISS-1,ISS-2', '--writer', 'w1', '--repo', 'o/r']).status, 0);
  const file = path.join(dir, 'board.json');
  const declared = JSON.parse(readFileSync(file, 'utf8'));
  declared.writers.w1.ready = 'abc1234';
  writeFileSync(file, JSON.stringify(declared));
  const folded = run([dir, 'unit', 'ISS-1', '--tickets', 'ISS-3']);
  assert.equal(folded.status, 0, folded.stderr);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).units['ISS-1'].tickets, ['ISS-1', 'ISS-2', 'ISS-3']);
});

test("AC 21 board.mjs unit refuses a fold that would take its writer's pull request past the fix cap", (t) => {
  const dir = tempDir(t);
  for (const ticket of ['ISS-2', 'ISS-3']) placeLocal(t, dir, ticket);
  assert.equal(run([dir, 'writer', 'w1', '--tickets', 'ISS-1', '--pr', '7', '--repo', 'o/r']).status, 0);
  assert.equal(run([dir, 'unit', 'ISS-1', '--tickets', 'ISS-1,ISS-2', '--writer', 'w1', '--repo', 'o/r']).status, 0);
  writeFileSync(path.join(dir, 'worker-check-state.json'), JSON.stringify({ tickets: { 'ISS-1': { fixes: 9 } } }));
  const refused = run([dir, 'unit', 'ISS-1', '--tickets', 'ISS-3']);
  assert.equal(refused.status, 2);
  assert.ok(refused.stderr.includes("FOLD-REFUSED ISS-3: writer w1's pull request would carry 11 fixes, over the cap of 10"), refused.stderr);
  writeFileSync(path.join(dir, 'worker-check-state.json'), JSON.stringify({ tickets: { 'ISS-1': { fixes: 8 } } }));
  assert.equal(run([dir, 'unit', 'ISS-1', '--tickets', 'ISS-3']).status, 0, 'a fold that reaches the cap is allowed');
});

test('AC 21 a new board writer row records when it started, which the worker check reads for a scope freeze', (t) => {
  const dir = tempDir(t);
  assert.equal(run([dir, 'writer', 'w1', '--tickets', 'ISS-1', '--now', '2026-11-28T09:00:00Z']).status, 0);
  assert.equal(run([dir, 'writer', 'w1', '--status', 'lanes', '--now', '2026-11-29T09:00:00Z']).status, 0);
  const row = JSON.parse(readFileSync(path.join(dir, 'board.json'), 'utf8')).writers.w1;
  assert.equal(row.startedAt, '2026-11-28T09:00:00.000Z');
  assert.equal(row.updatedAt, '2026-11-29T09:00:00.000Z');
});

function assertAdvised(dir, result, code, count) {
  assert.match(result.stderr, new RegExp(`^VIBE_POLICY_ADVISORY \\{"code":"${code}".*"recorded":true\\}$`, 'm'));
  const records = readFileSync(path.join(dir, 'vibe-policy-advisories.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(records.filter((entry) => entry.code === code).length, count);
}

test("board delivery computes explicit experiment searches and saves the local evidence", t => {
  const dir = tempDir(t);
  writeFileSync(path.join(dir, "rulings.md"), "");
  writeFileSync(path.join(dir, "experiments.md"), "");
  const deliver = (...args) => run([dir, "deliver", "sample", "--to", "w1", "--text", "Compare samples", ...args]);
  assert.equal(deliver("--experiment", "retention").status, 0);
  const board = JSON.parse(readFileSync(path.join(dir, "board.json"), "utf8"));
  assert.match(board.deliveries.sample.text, /rulings completed: 0 matches; ledger completed: 0 matches/);
  assert.deepEqual(board.deliveries.sample.experiment, { query: "retention", rulings: 0, ledger: 0 });
  const ledger = readFileSync(path.join(dir, "experiments.md"), "utf8");
  assert.match(ledger, /board\.mjs deliver --experiment.*rulings=0, ledger=0/);
  const [, evidence] = /\[evidence\]\(([^)]+)\)/.exec(ledger);
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, evidence), "utf8")), { query: "retention", rulings: 0, ledger: 0, problem: null });
  rmSync(path.join(dir, "rulings.md"));
  const missing = deliver("--experiment", "retention");
  assert.equal(missing.status, 0, missing.stderr);
  assert.match(missing.stderr, /Experiment search could not read rulings\.md/);
  assert.equal(JSON.parse(readFileSync(path.join(dir, "board.json"), "utf8")).deliveries.sample.experiment, undefined);
});
