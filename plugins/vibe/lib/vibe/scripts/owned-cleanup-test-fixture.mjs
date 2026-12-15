// The temp-repository fixture the owned-cleanup and worktree-sweep suites share: a bare origin, a clone and one
// published worktree on vibe/test with a handed-off vibe session record.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerWorktreeRetirement, sweepOwnedCleanups } from './owned-cleanup.mjs';

export function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' } }).trim();
}

export function fixture(t) {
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
