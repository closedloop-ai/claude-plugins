import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixture, git } from './owned-cleanup-test-fixture.mjs';
import { registerFleetWriterRetirements, sweepOwnedCleanups } from './owned-cleanup.mjs';
import { CreationKind, createdWorktrees, discoverWorktreeRetirements, primaryVerdicts, recordCreatedWorktree,
  VERDICT_MAX_AGE_MS, verdictReaders } from './worktree-sweep.mjs';
import "./test-slot-isolation.mjs";

const E2E_LOCK = fileURLToPath(new URL('./e2e-lock.mjs', import.meta.url));
const SLUG = 'closedloop-ai/symphony-alpha';
const idle = { processAlive: () => false, lockHeld: () => false, processCwds: () => [], slotHeld: () => false };

/** A board row for the fixture's worktree, with a Claude session that never reached handed-off. */
function staleBoard(f, row = {}) {
  const orchDir = path.join(f.home, 'orch');
  mkdirSync(orchDir, { recursive: true });
  writeFileSync(f.sessionFile, JSON.stringify({ status: 'active' }));
  writeFileSync(path.join(orchDir, 'board.json'), JSON.stringify({ writers: { w1: { where: 'local', runtime: 'claude',
    repo: f.pr.repo, pr: String(f.pr.number), head: f.head, worktree: f.worktree, ...row } } }));
  return orchDir;
}

/** A second worktree of the fixture's clone on `branch`, published to origin unless `publish` is false. */
function extraTree(f, name, branch, { publish = true, detach = false } = {}) {
  const worktree = path.join(f.repo, '.claude', 'worktrees', name);
  if (detach) git(f.repo, 'worktree', 'add', '-q', '--detach', worktree, 'origin/main');
  else git(f.repo, 'worktree', 'add', '-q', '-b', branch, worktree, 'origin/main');
  if (publish && !detach) git(worktree, 'push', '-q', '-u', 'origin', 'HEAD');
  return { worktree, head: git(worktree, 'rev-parse', 'HEAD') };
}

const merged = (f, worktree, branch, head, extra = {}) => ({ repo: SLUG, number: 77, head, branch, state: 'MERGED', ...extra });
const discover = (f, options) => discoverWorktreeRetirements({ home: f.home, repos: [f.repo], slugOf: () => SLUG, ...options });

test('ISS-15026 AC-2 a stale not-handed-off board row with a merged PR and a clean, idle tree is removed, branch kept', async (t) => {
  const f = fixture(t);
  const orchDir = staleBoard(f);
  const result = await registerFleetWriterRetirements(orchDir, { home: f.home, now: 0, readPr: async () => ({ ...f.pr, state: 'MERGED' }) });
  assert.deepEqual(result.registered, [f.worktree], 'the merged PR stands in for the stale session state');
  const swept = await f.sweep({}, idle);
  assert.deepEqual(swept.removed, [f.worktree]);
  assert.equal(existsSync(f.worktree), false);
  assert.equal(git(f.repo, 'rev-parse', '--verify', 'refs/heads/vibe/test'), f.head, 'the branch is kept');
});

test('ISS-15026 AC-2 AC-6 a stale-state tree that is dirty, has a live process cwd or an open PR is kept with its reason', async (t) => {
  const dirty = fixture(t);
  await registerFleetWriterRetirements(staleBoard(dirty), { home: dirty.home, now: 0, readPr: async () => ({ ...dirty.pr, state: 'MERGED' }) });
  writeFileSync(path.join(dirty.worktree, 'README.md'), 'edited\n');
  const keptDirty = await dirty.sweep({}, idle);
  assert.deepEqual(keptDirty.removed, []);
  assert.match(keptDirty.leftover.join('\n'), /LEFTOVER/);
  assert.equal(existsSync(dirty.worktree), true);

  const busy = fixture(t);
  await registerFleetWriterRetirements(staleBoard(busy), { home: busy.home, now: 0, readPr: async () => ({ ...busy.pr, state: 'MERGED' }) });
  const keptBusy = await busy.sweep({}, { ...idle, processCwds: () => [4242] });
  assert.deepEqual(keptBusy.removed, []);
  assert.equal(existsSync(busy.worktree), true, 'a live process cwd keeps the tree');

  const open = fixture(t);
  const pending = await registerFleetWriterRetirements(staleBoard(open), { home: open.home, now: 0, readPr: async () => ({ ...open.pr, state: 'OPEN' }) });
  assert.deepEqual(pending.registered, []);
  assert.match(pending.leftover.join('\n'), /PR closedloop-ai\/symphony-alpha#42 remains open/);
});

test('ISS-15026 AC-2 a tree behind its merged PR head is removed; one ahead of it is never registered', async (t) => {
  const f = fixture(t);
  const other = path.join(f.home, 'other');
  git(f.home, 'clone', '-q', '-b', 'vibe/test', f.bare, other);
  writeFileSync(path.join(other, 'later.md'), 'later\n');
  git(other, 'add', '.');
  git(other, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'later');
  git(other, 'push', '-q', 'origin', 'vibe/test');
  const prHead = git(other, 'rev-parse', 'HEAD');
  git(f.worktree, 'fetch', '-q', 'origin');
  const orchDir = staleBoard(f, { head: prHead });
  const result = await registerFleetWriterRetirements(orchDir, { home: f.home, now: 0,
    readPr: async () => ({ ...f.pr, head: prHead, state: 'MERGED' }) });
  assert.deepEqual(result.registered, [f.worktree], 'an ancestor of the merged head is covered by the PR');
  const swept = await f.sweep({ head: prHead }, idle);
  assert.deepEqual(swept.removed, [f.worktree]);

  const g = fixture(t);
  writeFileSync(path.join(g.worktree, 'unpushed.md'), 'local only\n');
  git(g.worktree, 'add', '.');
  git(g.worktree, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'unpushed');
  const ahead = await registerFleetWriterRetirements(staleBoard(g), { home: g.home, now: 0, readPr: async () => ({ ...g.pr, state: 'MERGED' }) });
  assert.deepEqual(ahead.registered, []);
  assert.match(ahead.leftover.join('\n'), /not on the PR branch at or behind its head/);
});

test('ISS-15026 comment finding a board row whose worktree is gone is retired and reported once', async (t) => {
  const f = fixture(t);
  const orchDir = staleBoard(f, { worktree: path.join(f.home, 'gone') });
  const first = await registerFleetWriterRetirements(orchDir, { home: f.home, now: 0, readPr: async () => assert.fail('no PR read for a gone tree') });
  assert.equal(first.leftover.length, 1);
  assert.match(first.leftover[0], /^RETIRED w1: worktree .*gone no longer exists/);
  assert.doesNotMatch(first.leftover[0], /ENOENT/);
  const second = await registerFleetWriterRetirements(orchDir, { home: f.home, now: 1, readPr: async () => assert.fail('no PR read') });
  assert.deepEqual(second.leftover, [], 'the retired row is not reported again');
});

test('ISS-15026 AC-1 AC-3 git worktree list finds an unrecorded tree, ties it to its merged PR by branch, and the sweep removes it', async (t) => {
  const f = fixture(t);
  const lane = extraTree(f, 'lane-run', 'proof/iss-1');
  const found = await discover(f, { findPr: async (repo, branch) => (branch === 'proof/iss-1' ? [merged(f, lane.worktree, branch, lane.head)] : []),
    readPr: async () => assert.fail('a branch tie reads no recorded PR') });
  assert.deepEqual(found.registered, [lane.worktree]);
  assert.match(found.kept.join('\n'), /KEPT .*vibe-test: no PR for branch vibe\/test/, 'the fixture tree has no PR in this lookup, so it is only reported');
  const swept = await sweepOwnedCleanups({ home: f.home, readPr: async () => merged(f, lane.worktree, 'proof/iss-1', lane.head), ...idle });
  assert.deepEqual(swept.removed, [lane.worktree]);
  assert.equal(existsSync(f.worktree), true, 'the untied tree is never removed');
});

test('ISS-15026 AC-6 discovery keeps every tree it cannot tie to exactly one merged or closed PR, each with its reason', async (t) => {
  const f = fixture(t);
  const trees = {
    failed: extraTree(f, 'failed', 'b/failed'), none: extraTree(f, 'none', 'b/none'), two: extraTree(f, 'two', 'b/two'),
    open: extraTree(f, 'open', 'b/open'), fork: extraTree(f, 'fork', 'b/fork'), locked: extraTree(f, 'locked', 'b/locked'),
    detached: extraTree(f, 'detached', null, { detach: true }),
  };
  git(f.repo, 'worktree', 'lock', trees.locked.worktree);
  const pr = (branch, extra) => merged(f, null, branch, trees[branch.slice(2)].head, extra);
  const answers = {
    'b/none': [], 'b/two': [pr('b/two'), pr('b/two', { number: 78 })], 'b/open': [pr('b/open', { state: 'OPEN' })],
    'b/fork': [pr('b/fork', { crossRepository: true })], 'vibe/test': [], 'b/locked': [pr('b/locked')],
  };
  const found = await discover(f, { maxLookups: 20, findPr: async (repo, branch) => {
    if (branch === 'b/failed') throw new Error('HTTP 403 Forbidden');
    return answers[branch];
  } });
  assert.deepEqual(found.registered, []);
  const kept = found.kept.join('\n');
  for (const reason of [/failed: HTTP 403 Forbidden/, /none: no PR for branch b\/none/, /two: 2 PRs for branch b\/two/,
    /open: PR closedloop-ai\/symphony-alpha#77 is open/, /fork: branch b\/fork has a PR from another repository/,
    /locked: locked/, /detached: detached head with no creation record/]) assert.match(kept, reason);
  for (const { worktree } of Object.values(trees)) assert.equal(existsSync(worktree), true);
});

test('ISS-15026 AC-3 each creation kind is recorded with its ticket or PR, and a recorded detached tree ties to its merged PR', async (t) => {
  const f = fixture(t);
  const made = {};
  for (const kind of Object.values(CreationKind)) {
    const tree = extraTree(f, `made-${kind}`, null, { detach: true });
    const result = spawnSync(process.execPath, [E2E_LOCK, 'cleanup-sweep', 'record', '--worktree', tree.worktree, '--repo', f.repo,
      '--kind', kind, ...(kind === CreationKind.Proof ? ['--pr', `${SLUG}#77`] : ['--ticket', 'ISS-15026'])],
    { encoding: 'utf8', env: { ...process.env, HOME: f.home } });
    assert.equal(result.status, 0, result.stderr);
    made[kind] = tree;
  }
  const records = createdWorktrees({ home: f.home });
  assert.deepEqual([...records.values()].map((record) => record.kind).sort(), Object.values(CreationKind).sort());
  assert.deepEqual(records.get(made.proof.worktree).pr, { repo: SLUG, number: 77 });
  assert.equal(records.get(made.writer.worktree).ticket, 'ISS-15026');
  assert.throws(() => recordCreatedWorktree({ worktree: made['qa-main'].worktree, repo: f.repo, kind: CreationKind.Scratch }, { home: f.home }), /ticket or its PR/);
  assert.throws(() => recordCreatedWorktree({ worktree: f.repo, repo: f.repo, kind: CreationKind.Proof, ticket: 'x' }, { home: f.home }), /retained checkout/);
  assert.throws(() => recordCreatedWorktree({ worktree: made['qa-main'].worktree, repo: f.repo, kind: 'other', ticket: 'x' }, { home: f.home }), /--kind/);

  const found = await discover(f, { maxLookups: 20, findPr: async () => [], readPr: async (repo, number) => merged(f, null, 'proof/x', made.proof.head, { number }) });
  assert.deepEqual(found.registered, [made.proof.worktree], 'only the tree whose record names a merged PR is registered');
  assert.match(found.kept.join('\n'), /made-qa-main: detached head whose creation record names no PR/);
  const swept = await sweepOwnedCleanups({ home: f.home, readPr: async () => merged(f, null, 'proof/x', made.proof.head), ...idle });
  assert.deepEqual(swept.removed, [made.proof.worktree]);
});

test('ISS-15026 AC-5 the far host decides from the primary host\'s verdicts: merged removed, open kept, stale or missing kept', async (t) => {
  const f = fixture(t);
  const done = extraTree(f, 'remote-done', 'r/done');
  const live = extraTree(f, 'remote-live', 'r/live');
  const board = { writers: { w1: { where: 'remote', repo: SLUG, pr: '77' }, w2: { where: 'local', repo: 'other/repo', pr: '1' } } };
  const listed = [];
  const verdicts = await primaryVerdicts(board, { now: 1_000_000, listPrs: async (repo) => {
    listed.push(repo);
    return [merged(f, null, 'r/done', done.head), merged(f, null, 'r/live', live.head, { number: 78, state: 'OPEN' })];
  }, readPr: async () => assert.fail('a listed PR is not read again') });
  assert.deepEqual(listed, [SLUG], 'only the far host\'s rows are looked up');
  const shipped = JSON.parse(JSON.stringify(verdicts));
  const stale = await discover(f, { maxLookups: 20, ...verdictReaders(shipped, { now: 1_000_000 + VERDICT_MAX_AGE_MS + 1 }) });
  assert.deepEqual(stale.registered, []);
  assert.match(stale.kept.join('\n'), /remote-done: the primary host's PR verdicts are missing or stale/);

  const g = fixture(t);
  const gDone = extraTree(g, 'remote-done', 'r/done');
  const gLive = extraTree(g, 'remote-live', 'r/live');
  const fresh = await primaryVerdicts(board, { now: 2_000_000, listPrs: async () => [merged(g, null, 'r/done', gDone.head),
    merged(g, null, 'r/live', gLive.head, { number: 78, state: 'OPEN' })] });
  const readers = verdictReaders(JSON.parse(JSON.stringify(fresh)), { now: 2_000_000 + 60_000 });
  const found = await discover(g, { maxLookups: 20, ...readers });
  assert.deepEqual(found.registered, [gDone.worktree]);
  assert.match(found.kept.join('\n'), /remote-live: PR closedloop-ai\/symphony-alpha#78 is open/);
  assert.match(found.kept.join('\n'), /vibe-test: the primary host sent no verdict for branch vibe\/test/);
  const swept = await sweepOwnedCleanups({ home: g.home, ...readers, ...idle });
  assert.deepEqual(swept.removed, [gDone.worktree]);
  assert.equal(existsSync(gLive.worktree), true);

  const none = verdictReaders(null);
  await assert.rejects(none.readPr(SLUG, 77), /missing or stale/);
  const failed = verdictReaders({ checkedAt: new Date().toISOString(), repos: { [SLUG]: { error: 'HTTP 403' } }, prs: {}, branches: {} });
  await assert.rejects(failed.findPr(SLUG, 'r/done'), /could not read closedloop-ai\/symphony-alpha: HTTP 403/);
});

test('ISS-15026 AC-5 a verdict whose head the tree cannot reach keeps the tree', async (t) => {
  const f = fixture(t);
  const tree = extraTree(f, 'remote-moved', 'r/moved');
  const readers = verdictReaders({ checkedAt: new Date().toISOString(), repos: { [SLUG]: 'listed' }, prs: {},
    branches: { [`${SLUG} r/moved`]: [merged(f, null, 'r/moved', 'f'.repeat(40))] } });
  const found = await discover(f, { maxLookups: 20, ...readers });
  assert.deepEqual(found.registered, []);
  assert.match(found.kept.join('\n'), /remote-moved: worktree head is not the PR head or an ancestor of it/);
  assert.equal(existsSync(tree.worktree), true);
  assert.equal(readFileSync(path.join(tree.worktree, 'README.md'), 'utf8'), 'base\n');
});

test('ISS-15026 AC-1 discovery reaches every tree in turn when more trees are kept than one pass looks up', async (t) => {
  const f = fixture(t);
  for (const name of ['k1', 'k2', 'k3', 'k4']) extraTree(f, name, `b/${name}`);
  const last = extraTree(f, 'z-done', 'b/z-done');
  const findPr = async (repo, branch) => (branch === 'b/z-done' ? [merged(f, null, branch, last.head)] : []);
  const pass = (minutes) => discover(f, { maxLookups: 2, now: minutes * 60_000, findPr });
  const first = await pass(0);
  const second = await pass(15);
  assert.deepEqual([first.registered, second.registered], [[], []]);
  assert.deepEqual([first.visited, second.visited], [2, 2]);
  const third = await pass(30);
  assert.deepEqual(third.registered, [last.worktree], 'the sixth tree is looked up on the third pass, not starved by the first four');
  assert.deepEqual([...second.kept].sort().filter((line) => !line.includes('not looked up yet')).length, 4,
    'a tree in its backoff repeats its last reason');
});

test('ISS-15026 AC-1 a kept record or board row repeats its reason during its backoff, so a recurring report stays the same', async (t) => {
  const f = fixture(t);
  f.register();
  let reads = 0;
  const open = async () => { reads += 1; return { ...f.pr, state: 'OPEN' }; };
  const first = await sweepOwnedCleanups({ home: f.home, now: 0, readPr: open, ...idle });
  const second = await sweepOwnedCleanups({ home: f.home, now: 15 * 60_000, readPr: open, ...idle });
  assert.equal(reads, 1, 'the backoff holds');
  assert.deepEqual(second.leftover, first.leftover);
  assert.match(first.leftover[0], /PR remains open$/);

  const g = fixture(t);
  const orchDir = staleBoard(g);
  const rowFirst = await registerFleetWriterRetirements(orchDir, { home: g.home, now: 0, readPr: async () => ({ ...g.pr, state: 'OPEN' }) });
  const rowSecond = await registerFleetWriterRetirements(orchDir, { home: g.home, now: 15 * 60_000, readPr: async () => assert.fail('backoff') });
  assert.deepEqual(rowSecond.leftover, rowFirst.leftover);
});
