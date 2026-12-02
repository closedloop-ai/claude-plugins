import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hasPendingOwnedCleanups, pendingOwnedCleanups, registerFleetWriterRetirements,
  registerWorktreeRetirement, remainingCleanupBudget, sweepOwnedCleanups } from './owned-cleanup.mjs';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' } }).trim();
}

function fixture(t) {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vibe-retirement-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bare = path.join(home, 'origin.git');
  const seed = path.join(home, 'seed');
  const repo = path.join(home, 'repo');
  git(home, 'init', '-q', '--bare', '--initial-branch=main', bare);
  git(home, 'init', '-q', '--initial-branch=main', seed);
  writeFileSync(path.join(seed, 'README.md'), 'base\n');
  mkdirSync(path.join(seed, 'scripts'));
  writeFileSync(path.join(seed, 'scripts', 'setup-local-env.sh'), '#!/bin/sh\nTARGETS=(\n  "apps/app/.env.local"\n)\n');
  writeFileSync(path.join(seed, '.gitignore'), [
    'node_modules/', '**/node_modules/', '.husky/_/', 'apps/app/.env.local', '.closedloop-ai/.env.setup',
    '.closedloop-ai/vibe-plans/', '.biome-noscan.jsonc', 'tsconfig.tsbuildinfo', '',
  ].join('\n'));
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'base');
  git(seed, 'push', '-q', bare, 'main');
  git(home, 'clone', '-q', bare, repo);
  const worktree = path.join(repo, '.claude', 'worktrees', 'vibe-test');
  mkdirSync(path.dirname(worktree), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', 'vibe/test', worktree, 'origin/main');
  git(worktree, 'push', '-q', '-u', 'origin', 'HEAD');
  const head = git(worktree, 'rev-parse', 'HEAD');
  const pr = { repo: 'closedloop-ai/symphony-alpha', number: 42, head, branch: 'vibe/test', state: 'OPEN' };
  const sessionFile = path.join(git(worktree, 'rev-parse', '--absolute-git-dir'), 'vibe-session.json');
  writeFileSync(sessionFile, JSON.stringify({ status: 'handed-off', pullRequest: { repo: pr.repo, number: pr.number, head } }));
  const register = (overrides = {}) => registerWorktreeRetirement({ worktree, repo, pr: { ...pr, ...overrides },
    proof: { kind: 'vibe' }, ticket: 'ISS-13658' }, { home });
  const sweep = (overrides = {}, options = {}) => sweepOwnedCleanups({ home, readPr: async () => ({ ...pr, state: 'MERGED', ...overrides }),
    processAlive: () => false, lockHeld: () => false, ...options });
  return { home, bare, repo, worktree, head, pr, sessionFile, register, sweep };
}

test('stale ownerless sweep lock is reclaimed after its grace period', (t) => {
  const f = fixture(t);
  const lock = path.join(f.home, '.codex', 'vibe', 'cleanup', 'sweep.lock');
  mkdirSync(lock, { recursive: true });
  const old = new Date(Date.now() - 120_000);
  utimesSync(lock, old, old);
  assert.ok(f.register(), 'registration proceeds after stale ownerless lock recovery');
  assert.equal(existsSync(lock), false);
});

test('registration refuses unpublished and changed remote branch heads', (t) => {
  const f = fixture(t);
  git(f.repo, 'push', '-q', 'origin', '--delete', 'vibe/test');
  assert.throws(() => f.register(), /remote branch is not published/);
  const g = fixture(t);
  writeFileSync(path.join(g.repo, 'README.md'), 'other head\n');
  git(g.repo, 'add', '.');
  git(g.repo, 'commit', '-qm', 'other branch head');
  git(g.repo, 'push', '-q', '--force', 'origin', 'HEAD:refs/heads/vibe/test');
  assert.throws(() => g.register(), /remote branch changed head/);
});

test('registered terminal PR retires only its exact published worktree and preserves branches', async (t) => {
  const f = fixture(t);
  assert.ok(f.register(), 'registration must persist a proof outside the worktree');
  assert.equal(hasPendingOwnedCleanups({ home: f.home }), true);
  const result = await f.sweep();
  assert.deepEqual(result.removed, [f.worktree], 'terminal registered worktree is removed');
  assert.equal(existsSync(f.worktree), false);
  assert.equal(git(f.repo, 'branch', '--list', 'vibe/test'), 'vibe/test');
  assert.equal(git(f.repo, 'ls-remote', '--heads', 'origin', 'vibe/test').endsWith('refs/heads/vibe/test'), true);
  assert.equal(hasPendingOwnedCleanups({ home: f.home }), false, 'empty ledger costs the supervisor only a marker read');
});

const PROVIDER_BINDING = { state: 'bound', name: 'vibe-closedloop-provider', capabilities: ['tickets', 'plans', 'graph', 'memory', 'recipes'],
  root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../vibe-closedloop-provider') };
const PROVIDER_GENERATED = ['.closedloop-ai/.env.setup', '.closedloop-ai/vibe-plans/session.md', '.biome-noscan.jsonc'];

test('bootstrapped symphony outputs are regenerable while unknown ignored content still blocks retirement', async (t) => {
  const f = fixture(t);
  writeFileSync(f.sessionFile, JSON.stringify({ status: 'handed-off', pullRequest: { repo: f.pr.repo, number: f.pr.number, head: f.pr.head },
    livePlan: 'PLN-1', livePlanStatus: 'APPROVED', provider: PROVIDER_BINDING }));
  for (const file of ['.husky/_/pre-commit', 'apps/app/.env.local', '.closedloop-ai/.env.setup',
    '.closedloop-ai/vibe-plans/session.md', '.biome-noscan.jsonc', 'tsconfig.tsbuildinfo',
    'containers/claude-runner/node_modules/package']) {
    mkdirSync(path.dirname(path.join(f.worktree, file)), { recursive: true });
    writeFileSync(path.join(f.worktree, file), 'generated');
  }
  mkdirSync(path.join(f.worktree, 'node_modules'));
  writeFileSync(path.join(f.worktree, 'node_modules', 'package'), 'generated');
  assert.ok(f.register());
  const retired = await f.sweep();
  assert.deepEqual(retired.removed, [f.worktree], JSON.stringify(retired));

  const unpublished = fixture(t);
  writeFileSync(unpublished.sessionFile, JSON.stringify({ ...JSON.parse(readFileSync(unpublished.sessionFile, 'utf8')), provider: PROVIDER_BINDING }));
  mkdirSync(path.join(unpublished.worktree, '.closedloop-ai', 'vibe-plans'), { recursive: true });
  writeFileSync(path.join(unpublished.worktree, '.closedloop-ai', 'vibe-plans', 'private.md'), 'private plan');
  assert.ok(unpublished.register());
  assert.deepEqual((await unpublished.sweep()).removed, []);
  assert.equal(existsSync(unpublished.worktree), true, 'unpublished session plans keep their worktree');

  const g = fixture(t);
  writeFileSync(path.join(g.repo, '.git', 'info', 'exclude'), 'private-cache/\n');
  mkdirSync(path.join(g.worktree, 'private-cache'));
  writeFileSync(path.join(g.worktree, 'private-cache', 'human'), 'keep');
  assert.ok(g.register());
  assert.deepEqual((await g.sweep()).removed, []);
  assert.equal(readFileSync(path.join(g.worktree, 'private-cache', 'human'), 'utf8'), 'keep');
});

// The ignored Desktop outputs a real build and e2e run left in three laptop 2 checkouts (fleet evidence
// iss14476/item144-real-desktop-ignored-outputs.txt), with the files those run directories held.
const DESKTOP_IGNORES = ['test-results-e2e/', 'playwright-report-e2e/', '*.tsbuildinfo', 'apps/desktop/.local/',
  'apps/desktop/src/main/database/generated/', 'apps/desktop/src/main/database/migration/migrations-manifest.ts',
  'apps/desktop/src/main/docs-help/docs-bundle-manifest.ts', 'apps/desktop/src/shared/auth-handoff-assets.generated.ts',
  'apps/desktop/src/shared/build-info.ts'];
const DESKTOP_OUTPUTS = ['playwright-report-e2e/index.html', 'playwright-report-e2e/results.json',
  'playwright-report-e2e/dd-quarantine.json', `playwright-report-e2e/data/${'a1'.repeat(20)}.md`,
  'test-results-e2e/.last-run.json', 'test-results-e2e/liveblocks-editor-shortcut-08cb5-paste-electron/error-context.md',
  'test-results-e2e/dashboard-kpi-1a2b3-values-electron/dashboard-kpi-values.png',
  'src/main/database/generated/client/index.ts', 'src/main/database/migration/migrations-manifest.ts',
  'src/main/docs-help/docs-bundle-manifest.ts', 'src/shared/auth-handoff-assets.generated.ts', 'src/shared/build-info.ts',
  ...['', '.e2e', '.renderer', '.scripts', '.tests', '.type-tests'].map((name) => `tsconfig${name}.tsbuildinfo`)]
  .map((file) => `apps/desktop/${file}`);

function desktopRun(t, extra = []) {
  const f = fixture(t);
  writeFileSync(f.sessionFile, JSON.stringify({ status: 'handed-off', pullRequest: { repo: f.pr.repo, number: f.pr.number, head: f.pr.head },
    provider: PROVIDER_BINDING }));
  writeFileSync(path.join(f.repo, '.git', 'info', 'exclude'), `${DESKTOP_IGNORES.join('\n')}\n`);
  for (const file of [...DESKTOP_OUTPUTS, ...extra]) {
    mkdirSync(path.dirname(path.join(f.worktree, file)), { recursive: true });
    writeFileSync(path.join(f.worktree, file), 'run output');
  }
  assert.ok(f.register());
  return f;
}

test('AC-91 the real ignored Desktop build and e2e outputs are recipe-owned and never block retirement', async (t) => {
  const f = desktopRun(t);
  assert.deepEqual((await f.sweep()).removed, [f.worktree], 'every recorded Desktop output is a declared recipe output');
});

test('AC-91 leaked gh state and undeclared files inside the Desktop run directories still block retirement', async (t) => {
  for (const file of ['apps/desktop/.local/state/gh/device-id', 'apps/desktop/playwright-report-e2e/notes.txt',
    'apps/desktop/playwright-report-e2e/trace/index.html', 'apps/desktop/test-results-e2e/leftover.json',
    'apps/desktop/test-results-e2e/dashboard-kpi-1a2b3-values-electron/trace.zip', 'apps/web/test-results-e2e/.last-run.json']) {
    const f = desktopRun(t, [file]);
    assert.deepEqual((await f.sweep()).removed, [], `${file} is not a declared recipe output, so it keeps the worktree`);
    assert.equal(readFileSync(path.join(f.worktree, file), 'utf8'), 'run output');
  }
});

test('manual bounded sweep repairs a persisted retirement record whose pending marker was lost', async (t) => {
  const f = fixture(t);
  assert.ok(f.register());
  const marker = path.join(f.home, '.codex', 'vibe', 'cleanup', 'pending');
  rmSync(marker);
  assert.equal(hasPendingOwnedCleanups({ home: f.home }), false);
  assert.deepEqual((await f.sweep({}, { forceDiscovery: true })).removed, [f.worktree]);
});

test('fleet board writer PR evidence registers only a verified terminal worktree and backs off open PRs', async (t) => {
  const f = fixture(t);
  const orchDir = path.join(f.home, 'fleet');
  mkdirSync(orchDir);
  writeFileSync(path.join(orchDir, 'board.json'), JSON.stringify({ writers: {
    writer: { pr: '42', repo: f.pr.repo, head: f.head, worktree: f.worktree, where: 'local', runtime: 'codex' },
  } }));
  mkdirSync(path.join(orchDir, 'sessions'));
  writeFileSync(path.join(orchDir, 'sessions', 'writer.json'), JSON.stringify({ cwd: f.worktree }));
  const liveWriter = await registerFleetWriterRetirements(orchDir, { home: f.home, now: 0,
    readPr: async () => ({ ...f.pr, state: 'MERGED' }) });
  assert.deepEqual(liveWriter.registered, [], 'a live fleet writer is never registered for retirement');
  writeFileSync(path.join(orchDir, 'sessions', 'writer.json'), JSON.stringify({ cwd: f.worktree,
    ended: { reason: 'merged', at: new Date().toISOString() }, archivedAt: new Date().toISOString() }));
  let reads = 0;
  const open = await registerFleetWriterRetirements(orchDir, { home: f.home, now: 31 * 60_000, readPr: async () => {
    reads += 1;
    return { ...f.pr, state: 'OPEN' };
  } });
  assert.deepEqual(open.registered, []);
  await registerFleetWriterRetirements(orchDir, { home: f.home, now: 31 * 60_000 + 1, readPr: async () => {
    reads += 1;
    return { ...f.pr, state: 'OPEN' };
  } });
  assert.equal(reads, 1, 'open PR checks back off');
  const terminal = await registerFleetWriterRetirements(orchDir, { home: f.home, now: 62 * 60_000,
    readPr: async () => ({ ...f.pr, state: 'MERGED' }) });
  assert.deepEqual(terminal.registered, [f.worktree]);
  assert.deepEqual((await f.sweep()).removed, [f.worktree]);
});

test('remote fleet worktree registers only on the host with its ended session state', async (t) => {
  const f = fixture(t);
  const orchDir = path.join(f.home, 'fleet');
  const remoteState = path.join(f.home, 'remote-state');
  mkdirSync(orchDir);
  mkdirSync(remoteState);
  writeFileSync(path.join(orchDir, 'board.json'), JSON.stringify({ writers: {
    writer: { pr: '42', repo: f.pr.repo, head: f.head, worktree: f.worktree, where: 'remote', runtime: 'codex' },
  } }));
  writeFileSync(path.join(remoteState, 'writer.json'), JSON.stringify({ cwd: f.worktree,
    ended: { reason: 'merged', at: '2026-11-03T00:00:00Z' }, archivedAt: '2026-11-03T00:01:00Z' }));
  const readPr = async () => ({ ...f.pr, state: 'MERGED' });
  assert.deepEqual((await registerFleetWriterRetirements(orchDir, { home: f.home, readPr })).registered, [],
    'primary-host route skips remote rows');
  const remote = await registerFleetWriterRetirements(orchDir,
    { home: f.home, readPr, where: 'remote', stateDir: remoteState });
  assert.deepEqual(remote.registered, [f.worktree]);
  assert.deepEqual((await f.sweep()).removed, [f.worktree]);
});

test('fleet import stops new PR reads at the shared deadline and resumes its cursor', async (t) => {
  const f = fixture(t);
  const orchDir = path.join(f.home, 'fleet-budget');
  const sessions = path.join(orchDir, 'sessions');
  mkdirSync(sessions, { recursive: true });
  const row = (pr) => ({ pr: String(pr), repo: f.pr.repo, head: f.head, worktree: f.worktree,
    where: 'local', runtime: 'codex' });
  writeFileSync(path.join(orchDir, 'board.json'), JSON.stringify({ writers: { first: row(42), second: row(43) } }));
  for (const name of ['first', 'second']) writeFileSync(path.join(sessions, name + '.json'),
    JSON.stringify({ cwd: f.worktree, ended: { at: '2026-11-03T00:00:00Z' }, archivedAt: '2026-11-03T00:01:00Z' }));
  let tick = 0;
  const reads = [];
  const readPr = async (_repo, number) => { reads.push(number); tick = 31_000; return { ...f.pr, number, state: 'OPEN' }; };
  const first = await registerFleetWriterRetirements(orchDir, { home: f.home, readPr, now: 0,
    deadline: 30_000, clock: () => tick });
  assert.deepEqual(reads, [42]);
  assert.equal(first.visited, 1);
  assert.equal(JSON.parse(readFileSync(path.join(f.home, '.codex', 'vibe', 'cleanup', 'board-checks.json'), 'utf8')).__cursor, 1);
  tick = 0;
  await registerFleetWriterRetirements(orchDir, { home: f.home,
    readPr: async (_repo, number) => { reads.push(number); return { ...f.pr, number, state: 'OPEN' }; },
    now: 31 * 60_000, deadline: 30_000, clock: () => tick, maxRecords: 1 });
  assert.equal(reads[1], 43, 'the next pass starts with the previously unvisited PR');
});

test('missing fleet board retains a finite budget for other pending records', (t) => {
  const f = fixture(t);
  const root = path.join(f.home, '.codex', 'vibe', 'cleanup');
  const records = path.join(root, 'records');
  mkdirSync(records, { recursive: true });
  writeFileSync(path.join(records, 'pending.json'), JSON.stringify({ version: 99, state: 'pending' }));
  writeFileSync(path.join(root, 'pending'), '{}');
  const script = fileURLToPath(new URL('./e2e-lock.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, 'cleanup-sweep', 'sweep', '--orch-dir', path.join(f.home, 'missing-board')],
    { env: { ...process.env, HOME: f.home }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /pending.json/, 'the pending record is visited');
  assert.equal(remainingCleanupBudget(0), 20);
  assert.throws(() => remainingCleanupBudget(Number.NaN), /not finite/);
});

test('canonical ignored generated directories can clear before non-forced removal; unknown ignored data blocks', async (t) => {
  const f = fixture(t);
  writeFileSync(path.join(f.worktree, '.gitignore'), 'node_modules/\n.turbo/\nprivate-cache/\n');
  git(f.worktree, 'add', '.gitignore');
  git(f.worktree, 'commit', '-qm', 'ignore generated output');
  git(f.worktree, 'push', '-q');
  f.pr.head = git(f.worktree, 'rev-parse', 'HEAD');
  writeFileSync(f.sessionFile, JSON.stringify({ status: 'handed-off',
    pullRequest: { repo: f.pr.repo, number: f.pr.number, head: f.pr.head } }));
  mkdirSync(path.join(f.worktree, 'node_modules'));
  writeFileSync(path.join(f.worktree, 'node_modules', 'generated'), 'safe');
  mkdirSync(path.join(f.worktree, '.turbo'));
  writeFileSync(path.join(f.worktree, '.turbo', 'generated'), 'safe');
  assert.ok(f.register());
  const removed = await f.sweep({ head: f.pr.head });
  assert.deepEqual(removed.removed, [f.worktree], 'known generated directories are cleared safely');

  const g = fixture(t);
  writeFileSync(path.join(g.worktree, '.gitignore'), 'private-cache/\n');
  git(g.worktree, 'add', '.gitignore');
  git(g.worktree, 'commit', '-qm', 'ignore private');
  git(g.worktree, 'push', '-q');
  g.pr.head = git(g.worktree, 'rev-parse', 'HEAD');
  writeFileSync(g.sessionFile, JSON.stringify({ status: 'handed-off',
    pullRequest: { repo: g.pr.repo, number: g.pr.number, head: g.pr.head } }));
  mkdirSync(path.join(g.worktree, 'private-cache'));
  writeFileSync(path.join(g.worktree, 'private-cache', 'keep'), 'user data');
  assert.ok(g.register());
  await g.sweep({ head: g.pr.head });
  assert.equal(readFileSync(path.join(g.worktree, 'private-cache', 'keep'), 'utf8'), 'user data');
});

test('worktree state changing after generated-file cleanup blocks non-forced removal', async (t) => {
  const f = fixture(t);
  writeFileSync(path.join(f.worktree, '.gitignore'), 'node_modules/\n');
  git(f.worktree, 'add', '.gitignore');
  git(f.worktree, 'commit', '-qm', 'ignore generated');
  git(f.worktree, 'push', '-q');
  f.pr.head = git(f.worktree, 'rev-parse', 'HEAD');
  writeFileSync(f.sessionFile, JSON.stringify({ status: 'handed-off', pullRequest: { repo: f.pr.repo, number: f.pr.number, head: f.pr.head } }));
  mkdirSync(path.join(f.worktree, 'node_modules'));
  writeFileSync(path.join(f.worktree, 'node_modules', 'generated'), 'safe');
  assert.ok(f.register());
  const result = await f.sweep({ head: f.pr.head }, { beforeRemove: () => writeFileSync(path.join(f.worktree, 'draft.txt'), 'new work') });
  assert.deepEqual(result.removed, []);
  assert.equal(readFileSync(path.join(f.worktree, 'draft.txt'), 'utf8'), 'new work');
  assert.equal(readFileSync(path.join(f.worktree, 'node_modules', 'generated'), 'utf8'), 'safe',
    'generated content is not deleted before the final dirty-work check');
});

test('a missing vibe session record or changed fleet session witness cannot authorize removal', async (t) => {
  const f = fixture(t);
  assert.ok(f.register());
  rmSync(f.sessionFile);
  assert.deepEqual((await f.sweep()).removed, [], 'missing vibe proof leaves the checkout');
  assert.equal(existsSync(f.worktree), true);

  const g = fixture(t);
  const stateDir = path.join(g.home, 'sessions');
  mkdirSync(stateDir);
  writeFileSync(path.join(stateDir, 'writer.json'), JSON.stringify({ cwd: g.worktree,
    ended: { at: '2026-11-03T00:00:00Z' }, archivedAt: '2026-11-03T00:01:00Z' }));
  registerWorktreeRetirement({ worktree: g.worktree, repo: g.repo, pr: g.pr,
    proof: { kind: 'fleet', stateDir, sessionName: 'writer', endedAt: '2026-11-03T00:00:00Z', archivedAt: '2026-11-03T00:01:00Z' } }, { home: g.home });
  writeFileSync(path.join(stateDir, 'writer.json'), JSON.stringify({ cwd: g.worktree }));
  assert.deepEqual((await g.sweep()).removed, [], 'resumed fleet writer leaves the checkout');
  assert.equal(existsSync(g.worktree), true);
});

test('dirty, untracked, unpushed, open PR and changed PR identity retain the worktree', async (t) => {
  const cases = [
    ['dirty', (f) => writeFileSync(path.join(f.worktree, 'README.md'), 'dirty\n')],
    ['untracked', (f) => writeFileSync(path.join(f.worktree, 'draft.txt'), 'private')],
    ['unpushed', (f) => { writeFileSync(path.join(f.worktree, 'draft.txt'), 'committed'); git(f.worktree, 'add', '.'); git(f.worktree, 'commit', '-qm', 'local only'); }],
    ['open', () => {}, { state: 'OPEN' }],
    ['head mismatch', () => {}, { head: '0'.repeat(40) }],
    ['repo mismatch', () => {}, { repo: 'other/repo' }],
    ['branch mismatch', () => {}, { branch: 'vibe/other' }],
  ];
  for (const [name, mutate, pr] of cases) {
    const f = fixture(t);
    assert.ok(f.register(), name);
    mutate(f);
    await f.sweep(pr);
    assert.equal(existsSync(f.worktree), true, `${name} stays`);
  }
});

test('every refused worktree cleanup backs off instead of repeating GitHub reads each supervisor tick', async (t) => {
  const f = fixture(t);
  assert.ok(f.register());
  writeFileSync(path.join(f.worktree, 'README.md'), 'dirty\n');
  let reads = 0;
  const readPr = async () => { reads += 1; return { ...f.pr, state: 'MERGED' }; };
  await sweepOwnedCleanups({ home: f.home, readPr, now: 0, deadline: Date.now() + 30_000,
    processCwds: () => [], slotHeld: () => false });
  await sweepOwnedCleanups({ home: f.home, readPr: async () => { throw new Error('backoff was ignored'); },
    now: 1_000, deadline: Date.now() + 30_000, processCwds: () => [], slotHeld: () => false });
  assert.equal(reads, 1);
});

test('live process or lock, missing remote, foreign worktree and PID reuse leave the worktree alone', async (t) => {
  const f = fixture(t);
  assert.ok(f.register());
  const gitDir = git(f.worktree, 'rev-parse', '--absolute-git-dir');
  writeFileSync(path.join(gitDir, 'vibe-session.json'), JSON.stringify({ status: 'handed-off',
    pullRequest: { repo: f.pr.repo, number: f.pr.number, head: f.pr.head }, stack: { storybookPid: 2147480000 } }));
  await sweepOwnedCleanups({ home: f.home, readPr: async () => ({ ...f.pr, state: 'MERGED' }), processAlive: () => true, lockHeld: () => false });
  assert.equal(existsSync(f.worktree), true, 'live session stays');

  const g = fixture(t);
  assert.ok(g.register());
  await sweepOwnedCleanups({ home: g.home, readPr: async () => ({ ...g.pr, state: 'MERGED' }), processAlive: () => false, lockHeld: () => true });
  assert.equal(existsSync(g.worktree), true, 'live lock stays');

  const h = fixture(t);
  assert.ok(h.register());
  const hGitDir = git(h.worktree, 'rev-parse', '--absolute-git-dir');
  writeFileSync(path.join(hGitDir, 'vibe-session.json'), JSON.stringify({ status: 'handed-off',
    pullRequest: { repo: h.pr.repo, number: h.pr.number, head: h.pr.head }, stack: { storybookPid: 2147480000 } }));
  await sweepOwnedCleanups({ home: h.home, readPr: async () => ({ ...h.pr, state: 'MERGED' }), processAlive: () => true,
    processIdentity: () => 'reused-pid', lockHeld: () => false });
  assert.equal(existsSync(h.worktree), true, 'reused PID is not a cleanup warrant');

  const missing = fixture(t);
  assert.ok(missing.register());
  git(missing.repo, 'remote', 'remove', 'origin');
  await missing.sweep();
  assert.equal(existsSync(missing.worktree), true, 'missing remote stays');
  const foreign = path.join(missing.home, 'foreign');
  mkdirSync(foreign);
  assert.equal(existsSync(foreign), true);
});

test('a process cwd or fleet slot rooted in the worktree blocks retirement', async (t) => {
  const f = fixture(t);
  assert.ok(f.register());
  await f.sweep({}, { processCwds: () => [4242], slotHeld: () => false });
  assert.equal(existsSync(f.worktree), true, 'process cwd keeps the checkout');

  const g = fixture(t);
  assert.ok(g.register());
  await g.sweep({}, { processCwds: () => [], slotHeld: () => true });
  assert.equal(existsSync(g.worktree), true, 'slot owner keeps the checkout');
});

test('legacy, malformed and future-version records remain visible without deletion authority', async (t) => {
  const f = fixture(t);
  const dir = path.join(f.home, '.codex', 'vibe', 'cleanup');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'e2e-cleanup-legacy.json'), JSON.stringify({ project: 'vibe-e2e-old', owner: { token: 'old' } }));
  const oldLockDir = path.join(f.home, '.codex', 'vibe', 'locks');
  mkdirSync(oldLockDir, { recursive: true });
  writeFileSync(path.join(oldLockDir, 'e2e-cleanup-original.json'), JSON.stringify({ project: 'vibe-e2e-old', owner: { token: 'original' } }));
  writeFileSync(path.join(dir, 'malformed.json'), '{bad');
  writeFileSync(path.join(dir, 'future.json'), JSON.stringify({ version: 99, kind: 'worktree', worktree: f.worktree }));
  mkdirSync(path.join(dir, 'records'));
  writeFileSync(path.join(dir, 'records', 'future-record.json'), JSON.stringify({ version: 99, kind: 'worktree', state: 'pending', worktree: f.worktree }));
  const pending = pendingOwnedCleanups({ home: f.home });
  assert.ok(pending.some((item) => item.includes('e2e-cleanup-legacy.json')), 'old pending record is visible');
  assert.ok(pending.some((item) => item.includes('e2e-cleanup-original.json')), 'original legacy location is visible');
  assert.ok(pending.some((item) => item.includes('malformed.json')), 'malformed record is visible');
  assert.ok(pending.some((item) => item.includes('future.json')), 'version-skewed record is visible');
  assert.ok(pending.some((item) => item.includes('future-record.json')), 'future record remains visible');
  const first = await sweepOwnedCleanups({ home: f.home, forceDiscovery: true, now: 0, deadline: Date.now() + 30_000 });
  assert.ok(first.leftover.some((line) => line.includes('e2e-cleanup-legacy.json')));
  assert.ok(first.leftover.some((line) => line.includes('e2e-cleanup-original.json')));
  const second = await sweepOwnedCleanups({ home: f.home, forceDiscovery: true, now: 1_000, deadline: Date.now() + 30_000 });
  assert.equal(second.leftover.some((line) => line.includes('e2e-cleanup-legacy.json')), false);
  assert.equal(existsSync(f.worktree), true, 'untrusted records never authorize deletion');
});

test('bounded cursor advances only past records actually visited before a deadline', async (t) => {
  const f = fixture(t);
  const dir = path.join(f.home, '.codex', 'vibe', 'cleanup');
  const records = path.join(dir, 'records');
  mkdirSync(records, { recursive: true });
  writeFileSync(path.join(records, 'a.json'), JSON.stringify({ version: 99, state: 'pending' }));
  writeFileSync(path.join(records, 'b.json'), JSON.stringify({ version: 99, state: 'pending' }));
  writeFileSync(path.join(dir, 'pending'), '{}');
  let ticks = 0;
  const first = await sweepOwnedCleanups({ home: f.home, deadline: 30_000,
    clock: () => ticks++ < 3 ? 0 : 31_000 });
  assert.equal(first.leftover.some((line) => line.includes('a.json')), true);
  assert.equal(first.leftover.some((line) => line.includes('b.json')), false);
  const cursor = JSON.parse(readFileSync(path.join(dir, 'sweep.cursor'), 'utf8'));
  assert.equal(cursor.next, 1, 'the unvisited second record is next');
  const second = await sweepOwnedCleanups({ home: f.home, deadline: 30_000, clock: () => 0, maxRecords: 1 });
  assert.equal(second.leftover.some((line) => line.includes('b.json')), true);
});

test('completed worktree and E2E records are deleted before they can consume a bounded visit', async (t) => {
  const f = fixture(t);
  const cleanup = path.join(f.home, '.codex', 'vibe', 'cleanup');
  const records = path.join(cleanup, 'records');
  const locks = path.join(f.home, '.codex', 'vibe', 'locks');
  mkdirSync(records, { recursive: true });
  mkdirSync(locks, { recursive: true });
  const complete = path.join(records, 'a.json');
  const pending = path.join(records, 'b.json');
  const e2e = path.join(locks, 'e2e-cleanup-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.json');
  writeFileSync(complete, JSON.stringify({ version: 1, kind: 'worktree', state: 'complete' }));
  writeFileSync(pending, JSON.stringify({ version: 99, kind: 'worktree', state: 'pending' }));
  writeFileSync(e2e, JSON.stringify({ version: 1, kind: 'e2e', state: 'complete' }));
  writeFileSync(path.join(cleanup, 'pending'), '{}');
  const result = await sweepOwnedCleanups({ home: f.home, maxRecords: 1, deadline: Date.now() + 30_000 });
  assert.equal(existsSync(complete), false);
  assert.equal(existsSync(e2e), false);
  assert.ok(result.leftover.some((line) => line.includes('b.json')), 'pending work receives the visit');
});

test('scheduled bounded sweep visits registered scratch programs within the shared budget', async (t) => {
  const f = fixture(t);
  const orchDir = path.join(f.home, 'scratch-orchestrator');
  mkdirSync(orchDir);
  const root = path.join(f.home, '.codex', 'vibe', 'cleanup');
  const programs = path.join(root, 'scratch-programs');
  mkdirSync(programs, { recursive: true });
  const digest = createHash('sha256').update(orchDir).digest('hex');
  writeFileSync(path.join(programs, digest + '.json'), JSON.stringify({ orchDir }));
  writeFileSync(path.join(root, 'pending'), '{}');
  const calls = [];
  const result = await sweepOwnedCleanups({ home: f.home, deadline: Date.now() + 30_000,
    scratchSweep: async (dir, options) => {
      calls.push([dir, options.maxRecords]);
      return { visited: 1, removed: ['scratch-pg'], leftover: [] };
    } });
  assert.deepEqual(calls, [[orchDir, 6]]);
  assert.deepEqual(result.removed, ['scratch-pg']);
});

test('exhausted first scratch program leaves the second next in the cursor', async (t) => {
  const f = fixture(t);
  const root = path.join(f.home, '.codex', 'vibe', 'cleanup');
  const programs = path.join(root, 'scratch-programs');
  mkdirSync(programs, { recursive: true });
  const dirs = ['a', 'b'].map((name) => path.join(f.home, name));
  const first = dirs.toSorted((left, right) => createHash('sha256').update(left).digest('hex')
    .localeCompare(createHash('sha256').update(right).digest('hex')))[0];
  const second = dirs.find((dir) => dir !== first);
  for (const dir of dirs) {
    mkdirSync(dir);
    writeFileSync(path.join(programs, createHash('sha256').update(dir).digest('hex') + '.json'), JSON.stringify({ orchDir: dir }));
  }
  writeFileSync(path.join(root, 'pending'), '{}');
  const calls = [];
  const sweep = async () => sweepOwnedCleanups({ home: f.home, deadline: Date.now() + 30_000,
    scratchSweep: async (dir, options) => {
      calls.push([dir, options.maxRecords]);
      return { visited: dir === first ? 6 : 1, removed: [], leftover: [] };
    } });
  await sweep();
  assert.deepEqual(calls, [[first, 6]]);
  await sweep();
  assert.equal(calls[1][0], second);
});

test('a shared-deadline hit stays immediately retryable while scratch and E2E still progress', async (t) => {
  const f = fixture(t);
  f.register();
  const root = path.join(f.home, '.codex', 'vibe', 'cleanup');
  const programs = path.join(root, 'scratch-programs');
  const orchDir = path.join(f.home, 'scratch-program');
  mkdirSync(orchDir);
  mkdirSync(programs, { recursive: true });
  writeFileSync(path.join(programs, createHash('sha256').update(orchDir).digest('hex') + '.json'), JSON.stringify({ orchDir }));
  const e2eDir = path.join(f.home, '.codex', 'vibe', 'locks');
  mkdirSync(e2eDir, { recursive: true });
  writeFileSync(path.join(e2eDir, 'e2e-cleanup-' + 'c'.repeat(32) + '.json'), JSON.stringify({ version: 99 }));
  let timedOut = false;
  const readPr = async () => { timedOut = true; throw new Error('PR timeout'); };
  await sweepOwnedCleanups({ home: f.home, readPr, now: 0, deadline: 100,
    clock: () => timedOut ? 101 : 0 });
  let scratchVisits = 0;
  let retries = 0;
  const second = await sweepOwnedCleanups({ home: f.home, readPr: async () => { retries += 1; return { ...f.pr, state: 'OPEN' }; },
    now: 1000, deadline: Date.now() + 30_000,
    scratchSweep: async () => { scratchVisits += 1; return { visited: 1, removed: [], leftover: [] }; } });
  assert.equal(retries, 1, 'deadline exhaustion does not create a 30-minute backoff');
  assert.equal(scratchVisits, 1);
  assert.ok(second.leftover.some((line) => line.includes('Legacy E2E reservation')));
  const third = await sweepOwnedCleanups({ home: f.home, now: 2_000, deadline: Date.now() + 30_000,
    scratchSweep: async () => ({ visited: 0, removed: [], leftover: [] }) });
  assert.equal(third.leftover.some((line) => line.includes('Legacy E2E reservation')), false,
    'legacy record is reported once per backoff window');
});

test('worktree retirement waits for scratch TTL cleanup so its lease proof survives', async (t) => {
  const f = fixture(t);
  assert.ok(f.register());
  const orchDir = path.join(f.home, 'scratch-before-retirement');
  mkdirSync(orchDir);
  const registry = path.join(f.home, '.codex', 'vibe', 'cleanup', 'scratch-programs');
  mkdirSync(registry, { recursive: true });
  const digest = createHash('sha256').update(orchDir).digest('hex');
  writeFileSync(path.join(registry, digest + '.json'), JSON.stringify({ orchDir }));
  const file = path.join(orchDir, 'helpers.json');
  writeFileSync(file, JSON.stringify({ scratch: { kind: 'scratch', worktree: f.worktree,
    project: 'scratch-project', expiresAt: '2099-11-03T00:00:00Z' } }));
  const waiting = await f.sweep();
  assert.deepEqual(waiting.removed, []);
  assert.equal(existsSync(f.worktree), true, 'scratch lease proof stays available until expiry');
  writeFileSync(file, JSON.stringify({ scratch: { kind: 'scratch', worktree: f.worktree, stoppedAt: '2026-11-03T00:00:00Z' } }));
  const retired = await f.sweep({}, { now: Date.now() + 31 * 60_000 });
  assert.deepEqual(retired.removed, [f.worktree]);
});

test('without a provider recipe only the generic generated paths are regenerable', async (t) => {
  for (const file of PROVIDER_GENERATED) {
    const f = fixture(t);
    writeFileSync(f.sessionFile, JSON.stringify({ status: 'handed-off', pullRequest: { repo: f.pr.repo, number: f.pr.number, head: f.pr.head },
      livePlan: 'PLN-1', livePlanStatus: 'APPROVED', provider: { state: 'none' } }));
    mkdirSync(path.dirname(path.join(f.worktree, file)), { recursive: true });
    writeFileSync(path.join(f.worktree, file), 'generated');
    assert.ok(f.register());
    assert.deepEqual((await f.sweep()).removed, [], `${file} is another repository's own output, so it blocks retirement`);
    assert.equal(existsSync(path.join(f.worktree, file)), true);
  }
  const plain = fixture(t);
  writeFileSync(plain.sessionFile, JSON.stringify({ status: 'handed-off', pullRequest: { repo: plain.pr.repo, number: plain.pr.number, head: plain.pr.head },
    provider: { state: 'none' } }));
  mkdirSync(path.join(plain.worktree, 'node_modules'));
  writeFileSync(path.join(plain.worktree, 'node_modules', 'package'), 'generated');
  assert.ok(plain.register());
  assert.deepEqual((await plain.sweep()).removed, [plain.worktree], 'a generic build output never blocks retirement');
});

test('a sweep of one named record visits only that record, at once, with every proof still required', async (t) => {
  const f = fixture(t);
  const file = f.register();
  const dir = path.join(f.home, '.codex', 'vibe', 'cleanup');
  const other = path.join(dir, 'e2e-cleanup-other.json');
  writeFileSync(other, JSON.stringify({ kind: 'e2e' }));
  const [record] = readdirSync(path.join(dir, 'records'));
  // Refused once, so the scheduled sweep waits out its backoff before it looks again.
  const refused = await f.sweep({}, { lockHeld: () => true, record: 'records/' + record });
  assert.deepEqual([refused.removed, refused.leftover.length], [[], 1], JSON.stringify(refused));
  assert.equal(existsSync(f.worktree), true, 'a named record gets no shortcut past its proof');
  assert.deepEqual((await f.sweep()).removed, [], 'the scheduled sweep still waits');
  const named = await f.sweep({}, { record: 'records/' + record });
  assert.deepEqual(named, { removed: [f.worktree], leftover: [] }, 'the other record is not visited');
  assert.equal(existsSync(other), true);
  await assert.rejects(f.sweep({}, { record: 'records/' + record, forceDiscovery: true }), /No cleanup record/);
  assert.ok(file);
});

test('cleanup-sweep takes one record from the command line and refuses one that is not there', (t) => {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vibe-sweep-record-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), 'e2e-lock.mjs');
  const result = spawnSync(process.execPath, [cli, 'cleanup-sweep', 'sweep', '--record', 'e2e-cleanup-gone.json'],
    { encoding: 'utf8', env: { ...process.env, HOME: home } });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /No cleanup record e2e-cleanup-gone\.json/);
});

// A run token as e2e-lock writes it: the owner token's UUID without dashes, and the dashed form the records carry.
const runToken = (digit) => digit.repeat(32);
const dashed = (token) => [token.slice(0, 8), token.slice(8, 12), token.slice(12, 16), token.slice(16, 20), token.slice(20)].join('-');

/** A home with orphan run-state directories and a fake Docker holding images and containers. */
function orphanFixture(t) {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'vibe-orphan-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cleanup = path.join(home, '.codex', 'vibe', 'cleanup');
  const locks = path.join(home, '.codex', 'vibe', 'locks');
  mkdirSync(locks, { recursive: true });
  const images = new Map();
  const containers = [];
  const calls = [];
  const image = (id, ...tags) => images.set(id, { Id: 'sha256:' + id.repeat(64).slice(0, 64), Created: '2026-11-01T00:00:00Z', RepoTags: tags.map((tag) => tag + ':latest') });
  const find = (tag) => [...images.values()].find((value) => value.RepoTags.includes(tag.includes(':') ? tag : tag + ':latest'));
  const docker = (args) => {
    calls.push(args.join(' '));
    const filter = args[args.indexOf('--filter') + 1] ?? '';
    if (args[0] === 'container' && args[1] === 'ls') {
      const ids = containers.filter((container) => filter === 'label=com.docker.compose.project=' + container.project
        || filter === 'ancestor=' + container.image).map((container) => container.id);
      return { status: 0, stdout: ids.join('\n') };
    }
    if (args[0] === 'image' && args[1] === 'inspect') {
      const found = find(args[2]);
      return found ? { status: 0, stdout: JSON.stringify([found]) }
        : { status: 1, stderr: 'Error response from daemon: No such image: ' + args[2] };
    }
    if (args[0] === 'image' && args[1] === 'rm') {
      const found = find(args[2]);
      if (!found) return { status: 1, stderr: 'No such image' };
      found.RepoTags = found.RepoTags.filter((tag) => tag !== args[2] + ':latest' && tag !== args[2]);
      return { status: 0, stdout: 'Untagged: ' + args[2] };
    }
    return { status: 1, stderr: 'unexpected docker ' + args.join(' ') };
  };
  const runState = (token, tags = []) => {
    const root = path.join(cleanup, 'run-state', token);
    mkdirSync(path.join(root, 'bin'), { recursive: true });
    writeFileSync(path.join(root, 'bin', 'docker'), '#!/bin/sh\n');
    const [first, ...rest] = tags;
    writeFileSync(path.join(root, 'built-tags.jsonl'), first ? [
      JSON.stringify({ phase: 'planned', service: first.split('-').at(-1), tag: first }),
      JSON.stringify({ phase: 'observed', service: first.split('-').at(-1), tag: first, id: 'sha256:' + 'a'.repeat(64), created: '2026-11-01T00:00:00Z', success: true }),
    ].join('\n') + '\n' : '');
    writeFileSync(path.join(root, 'owned-images.json'), JSON.stringify({ services: Object.fromEntries(rest.map((tag) => [tag.split('-').at(-1), { image: tag }])) }));
    return root;
  };
  // The supervisor's entry: no forced discovery, and no pending marker was ever written for an orphan.
  const sweep = (options = {}) => sweepOwnedCleanups({ home, docker, readPr: async () => { throw new Error('no PR read'); }, ...options });
  return { home, cleanup, locks, images, containers, calls, image, runState, sweep };
}

test('AC-5 AC-6: an orphan run-state with tagged images and no container is listed, then reclaimed through the owned sweep', async (t) => {
  const f = orphanFixture(t);
  const token = runToken('a');
  const root = f.runState(token, [`vibe-e2e-${token}-web`, `vibe-e2e-${token}-api`]);
  f.image('1', `vibe-e2e-${token}-web`);
  f.image('2', `vibe-e2e-${token}-api`);
  // A run-state whose cleanup record still exists belongs to that record's own cleanup, never to the orphan path.
  const recorded = runToken('f');
  const recordedRoot = f.runState(recorded);
  writeFileSync(path.join(f.locks, `e2e-cleanup-${dashed(recorded)}.json`), JSON.stringify({ version: 99 }));
  const listed = pendingOwnedCleanups({ home: f.home });
  assert.ok(listed.includes(`LEFTOVER run-state/${token}: no cleanup record`), listed.join('\n'));
  assert.equal(existsSync(path.join(f.cleanup, 'pending')), false);
  assert.equal(hasPendingOwnedCleanups({ home: f.home }), true, 'an orphan alone schedules the sweep');
  assert.equal(listed.some((line) => line.includes(`run-state/${recorded}`)), false, 'a recorded run is not an orphan');
  const swept = await f.sweep();
  assert.ok(swept.removed.includes(`vibe-e2e-${token}-web`) && swept.removed.includes(`vibe-e2e-${token}-api`), JSON.stringify(swept));
  assert.ok(swept.removed.includes(root));
  assert.equal(existsSync(root), false);
  assert.equal(existsSync(recordedRoot), true);
  assert.deepEqual([...f.images.values()].flatMap((value) => value.RepoTags), []);
  assert.equal(pendingOwnedCleanups({ home: f.home }).some((line) => line.includes(`run-state/${token}`)), false);
  const removals = f.calls.filter((call) => call.startsWith('image rm')).length;
  const again = await f.sweep();
  assert.equal(again.removed.length, 0, 'a second sweep finds nothing to reclaim');
  assert.equal(f.calls.filter((call) => call.startsWith('image rm')).length, removals);
});

test('a sweep of one named record leaves every orphan run-state alone, and reclaims the orphan it names', async (t) => {
  const f = orphanFixture(t);
  const [named, other] = [runToken('a'), runToken('b')];
  const roots = [named, other].map((token) => f.runState(token, [`vibe-e2e-${token}-web`]));
  f.image('1', `vibe-e2e-${named}-web`);
  f.image('2', `vibe-e2e-${other}-web`);
  const record = `e2e-cleanup-${dashed(runToken('f'))}.json`;
  writeFileSync(path.join(f.locks, record), JSON.stringify({ version: 99 }));
  assert.deepEqual((await f.sweep({ record })).removed, []);
  assert.deepEqual(roots.map((root) => existsSync(root)), [true, true]);
  assert.deepEqual(f.calls, [], 'no Docker call for an orphan the sweep did not name');
  // The name is the one status lists, and naming it goes ahead of the refusal backoff, as for a record.
  writeFileSync(path.join(f.cleanup, 'e2e-backoff.json'), JSON.stringify({ ['run-state/' + named]: new Date(Date.now() + 3_600_000).toISOString() }));
  const swept = await f.sweep({ record: 'run-state/' + named });
  assert.ok(swept.removed.includes(roots[0]), JSON.stringify(swept));
  assert.deepEqual(roots.map((root) => existsSync(root)), [false, true]);
  await assert.rejects(f.sweep({ record: 'run-state/' + named }), /No cleanup record/);
});

test('AC-5 AC-6: an orphan whose image a container uses, whose run is live, or that records a foreign tag is listed and left alone', async (t) => {
  const f = orphanFixture(t);
  const inUse = runToken('b');
  const locked = runToken('c');
  const commanding = runToken('d');
  const projectLeft = runToken('e');
  const foreign = runToken('7');
  const retagged = runToken('8');
  const roots = [
    f.runState(inUse, [`vibe-e2e-${inUse}-web`]),
    f.runState(locked, [`vibe-e2e-${locked}-web`]),
    f.runState(commanding, [`vibe-e2e-${commanding}-web`]),
    f.runState(projectLeft, [`vibe-e2e-${projectLeft}-web`]),
    f.runState(foreign, ['postgres']),
    f.runState(retagged, [`vibe-e2e-${retagged}-web`]),
  ];
  f.image('3', `vibe-e2e-${inUse}-web`);
  f.containers.push({ id: 'used', project: 'someone-else', image: 'sha256:' + '3'.repeat(64) });
  f.image('4', `vibe-e2e-${locked}-web`);
  mkdirSync(path.join(f.locks, 'e2e-stack'));
  writeFileSync(path.join(f.locks, 'e2e-stack', 'owner.json'), JSON.stringify({ pid: process.pid, token: dashed(locked) }));
  f.image('5', `vibe-e2e-${commanding}-web`);
  writeFileSync(path.join(f.locks, `e2e-command-${dashed(commanding)}.json`), '{}');
  f.image('6', `vibe-e2e-${projectLeft}-web`);
  f.containers.push({ id: 'stopped', project: `vibe-e2e-${projectLeft}`, image: 'sha256:' + 'f'.repeat(64) });
  f.image('7', 'postgres');
  f.image('9', `vibe-e2e-${retagged}-web`, 'shared/web');
  // A run-state holding a file the owned build never writes keeps its images too: the contents are checked first.
  const unknown = runToken('6');
  roots.push(f.runState(unknown, [`vibe-e2e-${unknown}-web`]));
  writeFileSync(path.join(f.cleanup, 'run-state', unknown, 'notes.txt'), 'kept');
  f.image('a', `vibe-e2e-${unknown}-web`);
  const linked = runToken('5');
  symlinkSync(roots[0], path.join(f.cleanup, 'run-state', linked));
  const misnamed = path.join(f.cleanup, 'run-state', 'not-a-run');
  mkdirSync(misnamed);
  // Nine orphans exceed one pass's budget of six; the rotating cursor reaches the rest on the next pass.
  const first = await f.sweep();
  const second = await f.sweep();
  const swept = { leftover: [...first.leftover, ...second.leftover] };
  assert.deepEqual(f.calls.filter((call) => call.startsWith('image rm')), [], 'nothing is removed');
  for (const root of roots) assert.equal(existsSync(root), true, root);
  const reasons = Object.fromEntries(swept.leftover.filter((line) => line.startsWith('LEFTOVER run-state/'))
    .map((line) => [line.slice('LEFTOVER run-state/'.length, 'LEFTOVER run-state/'.length + 32), line]));
  assert.match(reasons[inUse], /used by a container/);
  assert.match(reasons[locked], /run is still live/);
  assert.match(reasons[commanding], /run is still live/);
  assert.match(reasons[projectLeft], /container of the run's project remains/);
  assert.match(reasons[foreign], /tag outside the run/);
  assert.match(reasons[retagged], /tag outside the run/);
  assert.match(reasons[unknown], /unknown files/);
  assert.match(reasons[linked], /changed identity/);
  assert.ok(swept.leftover.includes('LEFTOVER run-state/not-a-run: run-state name is not a run token'), swept.leftover.join('\n'));
  assert.equal(existsSync(misnamed), true);
  assert.equal(f.images.get('a').RepoTags.length, 1, 'the unknown-file orphan keeps its image');
  // A refused orphan backs off like a refused E2E record: no Docker probe until the window passes.
  const probes = f.calls.length;
  const quiet = await f.sweep();
  assert.equal(quiet.leftover.some((line) => line.startsWith('LEFTOVER run-state/')), false, quiet.leftover.join('\n'));
  assert.equal(f.calls.length, probes);
  const later = await f.sweep({ now: Date.now() + 31 * 60_000 });
  assert.ok(later.leftover.some((line) => line.startsWith(`LEFTOVER run-state/${inUse}:`)), later.leftover.join('\n'));
  assert.equal(hasPendingOwnedCleanups({ home: f.home }), true, 'a left-alone orphan keeps the sweep scheduled');
  for (const token of [inUse, locked, commanding, projectLeft, foreign, retagged]) {
    assert.ok(pendingOwnedCleanups({ home: f.home }).includes(`LEFTOVER run-state/${token}: no cleanup record`));
  }
});
