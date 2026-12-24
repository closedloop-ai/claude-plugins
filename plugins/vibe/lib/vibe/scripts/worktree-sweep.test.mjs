import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixture, git } from './owned-cleanup-test-fixture.mjs';
import { CreationKind, createdWorktrees, recordCreatedWorktree } from './created-worktrees.mjs';
import { registerFleetWriterRetirements, sweepOwnedCleanups } from './owned-cleanup.mjs';
import { readProcessIdentity } from '../../../shared/process-identity.mjs';
import { discoverWorktreeRetirements, primaryVerdicts, VERDICT_MAX_AGE_MS, verdictReaders } from './worktree-sweep.mjs';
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
const githubPull = (number, headRefName, headRefOid, state) => ({ number, headRefName, headRefOid, state, isCrossRepository: false });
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
  assert.match(keptBusy.leftover.join('\n'), /session, process or lock remains active/);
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
  const requests = { branches: ['r/done', 'r/live'].map((branch) => ({ repo: SLUG, branch })),
    pulls: [{ repo: SLUG, number: 77 }] };
  const reply = (doneHead, liveHead) => async (batch) => {
    assert.deepEqual(batch, requests.branches);
    return { r0: { pullRequests: { nodes: [githubPull(77, 'r/done', doneHead, 'MERGED')] } },
      r1: { pullRequests: { nodes: [githubPull(78, 'r/live', liveHead, 'OPEN')] } } };
  };
  const verdicts = await primaryVerdicts(requests, { now: 1_000_000, query: reply(done.head, live.head),
    readPr: async () => assert.fail('a listed PR is not read again') });
  const shipped = JSON.parse(JSON.stringify(verdicts));
  const stale = await discover(f, { maxLookups: 20, ...verdictReaders(shipped, { now: 1_000_000 + VERDICT_MAX_AGE_MS + 1 }) });
  assert.deepEqual(stale.registered, []);
  assert.match(stale.kept.join('\n'), /remote-done: the primary host's PR verdicts are missing or stale/);

  const g = fixture(t);
  const gDone = extraTree(g, 'remote-done', 'r/done');
  const gLive = extraTree(g, 'remote-live', 'r/live');
  const fresh = await primaryVerdicts(requests, { now: 2_000_000, query: reply(gDone.head, gLive.head) });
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
  const failed = verdictReaders({ checkedAt: new Date().toISOString(), prs: {}, branches: { [`${SLUG} r/done`]: { error: 'HTTP 403' } } });
  await assert.rejects(failed.findPr(SLUG, 'r/done'), /could not read branch r\/done of closedloop-ai\/symphony-alpha: HTTP 403/);
});

/** Exercise the real cleanup CLI against real worktrees and a head-filtered GitHub fixture. */
function cleanupCli(f, pulls, writers = {}) {
  const bin = path.join(f.home, 'bin');
  const orch = path.join(f.home, 'orch');
  const config = path.join(f.home, '.codex', 'vibe');
  const requestsFile = path.join(f.home, 'requests.json');
  const verdictsFile = path.join(f.home, 'verdicts.json');
  const ghCalls = path.join(f.home, 'gh-calls');
  for (const directory of [bin, orch, config]) mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(config, 'config.json'), JSON.stringify({ repo: f.repo }));
  writeFileSync(path.join(orch, 'board.json'), JSON.stringify({ writers }));
  // The actual origin is the fixture's bare repo. Only its identity is replaced.
  writeFileSync(path.join(bin, 'git'), '#!/bin/sh\nif [ "$3 $4 $5" = "remote get-url origin" ]; then\n'
    + `  printf '%s\\n' 'https://github.com/${SLUG}.git'\nelse\n  PATH=\${PATH#*:} exec git "$@"\nfi\n`, { mode: 0o755 });
  writeFileSync(path.join(bin, 'gh'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const pulls = ${JSON.stringify(pulls)};
fs.appendFileSync(${JSON.stringify(ghCalls)}, JSON.stringify(args) + '\\n');
const list = (branch, limit) => pulls.filter((pr) => !branch || pr.headRefName === branch).slice(0, limit);
if (args[0] === 'api' && args[1] === 'graphql') {
  const data = {};
  const query = args.find((arg) => arg.startsWith('query='));
  for (const match of query.matchAll(/(r\\d+): repository[^{}]*\\{\\s*pullRequests\\(first: (\\d+), headRefName: ("[^"]+")\\)/g)) {
    data[match[1]] = { pullRequests: { nodes: list(JSON.parse(match[3]), Number(match[2])) } };
  }
  console.log(JSON.stringify({ data }));
} else if (args[0] === 'pr' && args[1] === 'list') {
  console.log(JSON.stringify(list(args.includes('--head') ? args[args.indexOf('--head') + 1] : null,
    Number(args[args.indexOf('--limit') + 1]))));
} else if (args[0] === 'api') {
  const pull = pulls.find((pr) => args[1] === 'repos/${SLUG}/pulls/' + pr.number);
  if (!pull) process.exit(3);
  console.log(JSON.stringify({ number: pull.number, base: { repo: { full_name: '${SLUG}' } },
    head: { sha: pull.headRefOid, ref: pull.headRefName }, state: pull.state === 'OPEN' ? 'open' : 'closed',
    merged_at: pull.state === 'MERGED' ? '2026-01-01' : null }));
} else process.exit(2);
`, { mode: 0o755 });
  const call = (...args) => {
    const run = spawnSync(process.execPath, [E2E_LOCK, 'cleanup-sweep', ...args],
      { cwd: f.repo, encoding: 'utf8', env: { ...process.env, HOME: f.home, PATH: bin + path.delimiter + process.env.PATH } });
    assert.equal(run.status, 0, run.stderr || String(run.error));
    return JSON.parse(run.stdout);
  };
  const route = (where) => ['--orch-dir', orch, '--where', where];
  return {
    sweepLocal: () => call('sweep', ...route('local')),
    sweepRemote: () => {
      const requests = call('requests', ...route('remote'));
      assert.equal(existsSync(ghCalls), false, 'the far host inventories Git without GitHub');
      writeFileSync(requestsFile, JSON.stringify(requests));
      const verdicts = call('verdicts', '--requests', requestsFile);
      writeFileSync(verdictsFile, JSON.stringify(verdicts));
      const before = readFileSync(ghCalls, 'utf8');
      const result = call('sweep', ...route('remote'), '--verdicts', verdictsFile);
      assert.equal(readFileSync(ghCalls, 'utf8'), before, 'only the primary host performs GitHub lookups');
      return { requests, verdicts, result };
    },
  };
}

test('ISS-16072 AC-1 AC-3 the far sweep retires an old merged PR from a repo with no board row', (t) => {
  const f = fixture(t);
  const old = extraTree(f, 'old-merged', 'archive/old', { publish: false });
  const newer = Array.from({ length: 310 }, (_, index) => githubPull(1000 - index, `new/${index}`, old.head, 'MERGED'));
  const { requests, verdicts, result } = cleanupCli(f, [...newer, githubPull(13, 'archive/old', old.head, 'MERGED')]).sweepRemote();
  assert.deepEqual(requests.branches.sort((a, b) => a.branch.localeCompare(b.branch)),
    [{ repo: SLUG, branch: 'archive/old' }, { repo: SLUG, branch: 'vibe/test' }]);
  assert.deepEqual(verdicts.branches[`${SLUG} vibe/test`], [], 'a checked branch with zero PRs has a verdict');
  assert.deepEqual(result.removed, [old.worktree]);
  assert.equal(existsSync(old.worktree), false);
});

test('ISS-16072 AC-2 AC-3 the far sweep keeps an open PR and a dirty merged worktree with reasons', (t) => {
  const f = fixture(t);
  const open = extraTree(f, 'open', 'keep/open');
  const dirty = extraTree(f, 'dirty', 'keep/dirty');
  writeFileSync(path.join(dirty.worktree, 'README.md'), 'edited\n');
  const { result } = cleanupCli(f, [githubPull(12, 'keep/open', open.head, 'OPEN'),
    githubPull(13, 'keep/dirty', dirty.head, 'MERGED')]).sweepRemote();
  assert.deepEqual(result.removed, []);
  assert.match(result.leftover.join('\n'), /open: PR .*#12 is open/);
  assert.match(result.leftover.join('\n'), /dirty: worktree has dirty or untracked files/);
  assert.equal(existsSync(open.worktree), true);
  assert.equal(existsSync(dirty.worktree), true);
});

test('ISS-16072 AC-2 AC-4 a full board leaves local removal time and the sweep reports each tree', (t) => {
  const f = fixture(t);
  const closed = Array.from({ length: 6 }, (_, index) => ({
    ...extraTree(f, `closed-${index}`, `done/closed-${index}`, { publish: false }), number: 61 + index,
  }));
  const locked = extraTree(f, 'locked', 'keep/locked');
  const ambiguous = extraTree(f, 'ambiguous', 'keep/ambiguous');
  git(f.repo, 'worktree', 'lock', locked.worktree);
  const writers = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`w${index}`, { where: 'remote' }]));
  const result = cleanupCli(f, [
    ...closed.map(({ number, head }, index) => githubPull(number, `done/closed-${index}`, head, 'CLOSED')),
    githubPull(72, 'keep/ambiguous', ambiguous.head, 'MERGED'),
    githubPull(73, 'keep/ambiguous', ambiguous.head, 'OPEN'),
  ], writers).sweepLocal();
  assert.equal(result.removed.length, 4);
  for (const { worktree, number } of closed) {
    if (result.removed.includes(worktree)) {
      assert.equal(existsSync(worktree), false);
      assert.equal(result.removedReasons[worktree], `PR ${SLUG}#${number} is closed and the worktree is clean and idle`);
    } else {
      assert.equal(existsSync(worktree), true);
      assert.ok(result.leftover.includes(`KEPT ${worktree}: retirement queued for a later pass`));
    }
  }
  assert.match(result.leftover.join('\n'), /locked: locked/);
  assert.match(result.leftover.join('\n'), /ambiguous: 2 PRs for branch/);
  assert.match(result.leftover.join('\n'), /vibe-test: no PR for branch/);
  for (const tree of [locked.worktree, ambiguous.worktree, f.worktree]) assert.equal(existsSync(tree), true);
});

test('ISS-15026 AC-5 a verdict whose head the tree cannot reach keeps the tree', async (t) => {
  const f = fixture(t);
  const tree = extraTree(f, 'remote-moved', 'r/moved');
  const readers = verdictReaders({ checkedAt: new Date().toISOString(), prs: {},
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

test('ISS-16226 AC-86 a sweep that does not reach a tree repeats its last lasting reason and never replaces it with a temporary one', (t) => {
  const f = fixture(t);
  const trees = Array.from({ length: 12 }, (_, index) => extraTree(f, `done-${index}`, `done/${index}`, { publish: false }));
  for (const { worktree } of trees) writeFileSync(path.join(worktree, 'README.md'), 'edited\n');
  const cli = cleanupCli(f, trees.map(({ head }, index) => githubPull(61 + index, `done/${index}`, head, 'MERGED')));
  const first = cli.sweepLocal();
  assert.ok(first.unvisited.length > 0, 'one pass cannot reach every tree');
  assert.ok(first.unvisited.every((line) => first.leftover.includes(line)));
  const lasting = (result) => new Set(result.leftover.filter((line) => line.endsWith(': worktree has dirty or untracked files')));
  let known = lasting(first);
  let last = first;
  for (let pass = 0; pass < 3; pass += 1) {
    last = cli.sweepLocal();
    for (const line of known) assert.ok(last.leftover.includes(line), 'a known reason stands whether or not this pass visits the tree');
    known = lasting(last);
  }
  assert.equal(known.size, trees.length);
  assert.deepEqual(last.unvisited, []);
  assert.equal(last.leftover.some((line) => line.includes('retirement queued')), false);
});

test('ISS-16226 AC-86 a failed lookup, a deadline or a busy tree is temporary and leaves the last known reason in place', async (t) => {
  const f = fixture(t);
  f.register();
  writeFileSync(path.join(f.worktree, 'README.md'), 'edited\n');
  const sweep = (minutes, options) => sweepOwnedCleanups({ home: f.home, now: minutes * 60_000, worktreeReports: new Map(),
    readPr: async () => ({ ...f.pr, state: 'MERGED' }), ...idle, ...options });
  const failedLookup = async () => { throw Object.assign(new Error('Command failed: gh api'), { status: 1 }); };
  const unknownYet = await sweep(0, { readPr: failedLookup });
  assert.deepEqual(unknownYet.temporary, unknownYet.leftover, 'with no known reason the failure itself is shown, marked temporary');
  const dirty = [`KEPT ${f.worktree}: worktree has dirty or untracked files`];
  const lasting = await sweep(31, {});
  assert.deepEqual([lasting.leftover, lasting.temporary], [dirty, []]);
  writeFileSync(f.sessionFile, JSON.stringify({ ...JSON.parse(readFileSync(f.sessionFile, 'utf8')), stack: { storybookPid: 4242 } }));
  let late = false;
  const passing = [{ readPr: failedLookup }, { processCwds: () => [4242] }, { lockHeld: () => true }, { processAlive: () => true },
    { deadline: 5_000, clock: () => (late ? 10_000 : 0), readPr: async () => { late = true; return { ...f.pr, state: 'MERGED' }; } }];
  for (const [index, options] of passing.entries()) {
    assert.deepEqual((await sweep(62 + 31 * index, options)).leftover, dirty, `temporary case ${index}`);
  }
  assert.ok(late, 'the last pass ran into its deadline');

  const g = fixture(t);
  const pass = (minutes, findPr) => discover(g, { now: minutes * 60_000, findPr });
  const none = await pass(0, async () => []);
  const failed = await pass(31, failedLookup);
  assert.deepEqual([failed.kept, failed.temporary], [none.kept, []]);
});

test('ISS-16226 AC-86 a reason that ended with its pull request or its tree is settled, not repeated', async (t) => {
  const open = async (pr) => ({ ...pr, state: 'OPEN' });
  const failedLookup = async () => { throw Object.assign(new Error('Command failed: gh api'), { status: 1 }); };
  const f = fixture(t);
  f.register();
  const sweep = (minutes, options) => sweepOwnedCleanups({ home: f.home, now: minutes * 60_000, worktreeReports: new Map(), ...idle, ...options });
  assert.match((await sweep(0, { readPr: () => open(f.pr) })).leftover[0], /PR remains open$/);
  const ended = await sweep(31, { readPr: async () => ({ ...f.pr, state: 'MERGED' }), findPr: failedLookup });
  assert.deepEqual([ended.leftover, ended.settled], [[`KEPT ${f.worktree}: Command failed: gh api`], [`KEPT ${f.worktree}`]]);
  git(f.repo, 'worktree', 'remove', f.worktree);
  assert.deepEqual((await sweep(62, {})).settled, [`KEPT ${f.worktree}`], 'a person removed the tree');

  const g = fixture(t);
  const byHand = extraTree(g, 'by-hand', 'b/by-hand');
  const pass = (minutes, state) => discover(g, { now: minutes * 60_000,
    findPr: async (_repo, branch) => (branch === 'vibe/test' ? [{ ...g.pr, state }] : []) });
  assert.deepEqual((await pass(0, 'OPEN')).settled, []);
  git(g.repo, 'worktree', 'remove', byHand.worktree);
  const merged = await pass(31, 'MERGED');
  assert.deepEqual(merged.registered, [g.worktree]);
  assert.deepEqual(new Set(merged.settled), new Set([g.worktree, byHand.worktree].map((tree) => `KEPT ${tree}`)));

  const h = fixture(t);
  const orchDir = staleBoard(h);
  const row = (minutes, readPr) => registerFleetWriterRetirements(orchDir, { home: h.home, now: minutes * 60_000, readPr });
  await row(0, () => open(h.pr));
  const done = await row(31, async () => ({ ...h.pr, state: 'MERGED' }));
  assert.deepEqual([...new Set(done.settled)], ['LEFTOVER w1', `KEPT ${h.worktree}`]);
});

test('ISS-16226 AC-86 a board row that registers its tree again keeps the reason the last sweep found', async (t) => {
  const f = fixture(t);
  const orchDir = staleBoard(f);
  const row = (minutes) => registerFleetWriterRetirements(orchDir, { home: f.home, now: minutes * 60_000, readPr: async () => ({ ...f.pr, state: 'MERGED' }) });
  await row(0);
  writeFileSync(path.join(f.worktree, 'README.md'), 'edited\n');
  const sweep = (options) => sweepOwnedCleanups({ home: f.home, worktreeReports: new Map(), readPr: async () => ({ ...f.pr, state: 'MERGED' }), ...idle, ...options });
  const dirty = [`KEPT ${f.worktree}: worktree has dirty or untracked files`];
  assert.deepEqual((await sweep({})).leftover, dirty);
  const again = await row(31);
  assert.deepEqual([again.registered, again.settled], [[f.worktree], ['LEFTOVER w1']]);
  assert.deepEqual((await sweep({ lockHeld: () => true })).leftover, dirty);
});

test('ISS-16226 AC-86 a running e2e stack is marked as not news, a broken e2e record is not', async (t) => {
  const f = fixture(t);
  const locks = path.join(f.home, '.codex', 'vibe', 'locks');
  mkdirSync(locks, { recursive: true });
  const record = (token, extra) => writeFileSync(path.join(locks, `e2e-cleanup-${token}.json`), JSON.stringify({ version: 1, kind: 'e2e',
    absentAtReservation: true, token: token.replaceAll('-', ''), project: `vibe-e2e-${token.replaceAll('-', '')}`,
    startedAt: new Date().toISOString(), plannedTags: [], launchPending: false, owner: { token, pid: process.pid, identity: readProcessIdentity(process.pid) }, ...extra }));
  record('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  record('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', { absentAtReservation: false });
  const swept = await sweepOwnedCleanups({ home: f.home, forceDiscovery: true, worktreeReports: new Map(), ...idle });
  assert.equal(swept.leftover.length, 2);
  assert.deepEqual(swept.unvisited, swept.leftover.filter((line) => line.includes('Live E2E owner')));
  assert.equal(swept.unvisited.length, 1);
});
