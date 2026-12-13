import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before } from 'node:test';
import { isolatedVibeEnvironment, makeHome } from '../../vibe/scripts/test-fixtures.mjs';

export function isolateSessionTests() {
  const suite = makeHome('codex-session-suite-');
  const originalCwd = process.cwd();
  const fixtureEnv = isolatedVibeEnvironment(suite.home, {});
  const originalEnv = Object.fromEntries(Object.keys(fixtureEnv).map((key) => [key, process.env[key]]));
  before(() => {
    Object.assign(process.env, fixtureEnv);
    process.chdir(suite.root);
  });
  after(() => {
    process.chdir(originalCwd);
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    suite.cleanup();
  });
}

/** Records each request and answers from `replies[method]` (a value or a function of params). */
export function stubClient(replies) {
  const calls = [];
  return {
    calls,
    request: async (method, params) => {
      calls.push({ method, params });
      const reply = replies[method];
      if (reply === undefined && (method === 'thread/turns/list' || method === 'thread/items/list')) {
        throw new Error(`method not found: ${method}`);
      }
      if (reply === undefined) throw new Error(`unexpected ${method}`);
      return typeof reply === 'function' ? reply(params) : reply;
    },
  };
}

export function workDir() {
  const dir = mkdtempSync(join(tmpdir(), 'codex-session-'));
  const promptFile = join(dir, 'prompt.md');
  writeFileSync(promptFile, '$vibe resume the session for the ticket.\nProvider: none\n');
  return { dir, promptFile };
}

export function endClient(status, extra = {}) {
  return stubClient({
    'thread/read': { thread: { id: 'T1', status: { type: status === 'inProgress' ? 'active' : 'idle' } } },
    'thread/turns/list': { data: [{ id: 'U1', status }] },
    ...extra,
  });
}

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

const OPERATOR_EMAIL = ['operator', 'example.invalid'].join('@');

/** Builds the linked path and private record shape produced by `vibe new`, without starting a real Vibe session. */
export function linkedVibeWorktreeFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-vibe-worktree-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'README'), 'fixture\n');
  git(repo, 'add', 'README');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=fixture.invalid', 'commit', '-qm', 'initial');
  const worktree = join(repo, '.claude', 'worktrees', 'vibe-example');
  mkdirSync(join(repo, '.claude', 'worktrees'), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', 'vibe/example', worktree, 'HEAD');
  const recordPath = join(git(worktree, 'rev-parse', '--absolute-git-dir'), 'vibe-session.json');
  const record = { slug: 'example', branch: 'vibe/example', summary: 'Example', status: 'active',
    ticket: 'ISS-1', liveTicket: 'ISS-1', liveTicketCreatedBySession: false,
    operator: { id: 'operator', email: OPERATOR_EMAIL, name: 'Operator' },
    baseCommit: git(worktree, 'rev-parse', 'HEAD'), createdAt: '2026-11-07T12:00:00Z' };
  return { dir, repo, worktree, recordPath, record };
}
