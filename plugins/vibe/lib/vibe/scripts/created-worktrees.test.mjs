import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { prepareBase } from '../../../skills/handoff/scripts/frozen-render.mjs';
import { createdWorktrees, CreationKind, noteCreatedWorktree } from './created-worktrees.mjs';
import { fixture, git } from './owned-cleanup-test-fixture.mjs';
import { discoverWorktreeRetirements } from './worktree-sweep.mjs';
import "./test-slot-isolation.mjs";

const root = fileURLToPath(new URL('../../../../../', import.meta.url));
const script = (name) => path.join(root, 'plugins', 'vibe', 'skills', name);
const CALLS = {
  'plugins/vibe/lib/vibe/scripts/cloud-frozen-render.mjs': ['worktree: base, repo: head, kind: CreationKind.Scratch'],
  'plugins/vibe/skills/cl-sweep/scripts/cli-worktree.mjs': ['worktree, repo, kind: CreationKind.Writer'],
  'plugins/vibe/skills/handoff/scripts/frozen-render.mjs': ['worktree: dir, repo, kind: CreationKind.Scratch'],
  'plugins/vibe/skills/vibe/scripts/vibe-session-worktrees.mjs': ['worktree, repo, kind: CreationKind.Writer, ticket: values.ticket'],
  'tools/vibe-workers/src/main-sync-input-origin.ts': ['worktree: cold, repo: root, kind: CreationKind.Scratch'],
  'tools/vibe-workers/src/main-sync-main-comparison.ts': ['worktree: this.checkout, repo: this.root, kind: CreationKind.QaMain'],
};
const only = (home) => {
  const records = [...createdWorktrees({ home }).values()];
  assert.equal(records.length, 1);
  return records[0];
};
/** Run a vibe script the way a person's shell does: its own home folder, no chat. */
function run(f, file, args) {
  const env = { ...process.env, HOME: f.home, CLAUDE_CODE_SESSION_ID: '', CODEX_THREAD_ID: '' };
  const result = spawnSync(process.execPath, [file, ...args], { cwd: f.repo, encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

test('ISS-16226 AC-88 starting a session records its worktree with the ticket, with no separate command', (t) => {
  const f = fixture(t);
  const made = run(f, script('vibe/scripts/vibe-sessions.mjs'), ['new', '--slug', 'one', '--summary', 'One', '--ticket', 'T-1', '--repo', f.repo,
    '--operator-id', 'u1', '--operator-email', 'person@example.invalid']);
  const { worktree, repo, kind, ticket, pr } = only(f.home);
  assert.deepEqual({ worktree, repo, kind, ticket, pr },
    { worktree: made.session.worktree, repo: f.repo, kind: CreationKind.Writer, ticket: 'T-1', pr: null });
});

test('ISS-16226 AC-88 a sweep ticket worktree is recorded when it is created', (t) => {
  const f = fixture(t);
  const target = path.join(f.home, 'ticket');
  run(f, script('cl-sweep/scripts/cli-worktree.mjs'), ['create', '--repo', f.repo, '--path', target, '--branch', 'codex/one', '--base', 'HEAD']);
  assert.deepEqual([only(f.home).worktree, only(f.home).kind], [target, CreationKind.Writer]);
});

test('ISS-16226 AC-88 a frozen render base is recorded against the main checkout, not the session worktree it was made from', (t) => {
  const f = fixture(t);
  const before = process.env.HOME;
  process.env.HOME = f.home;
  t.after(() => { process.env.HOME = before; });
  const dir = path.join(f.home, 'base');
  prepareBase({ repo: f.worktree, base: f.head, storyFiles: [], dir });
  assert.deepEqual([only(f.home).worktree, only(f.home).repo, only(f.home).kind], [dir, f.repo, CreationKind.Scratch]);
});

test('ISS-16226 AC-88 a record that cannot be written is said and never fails the creation; records of gone worktrees are dropped', (t) => {
  const f = fixture(t);
  const said = [];
  const write = process.stderr.write;
  t.after(() => { process.stderr.write = write; });
  process.stderr.write = (text) => { said.push(String(text)); return true; };
  mkdirSync(path.join(f.home, '.codex', 'vibe', 'cleanup'), { recursive: true });
  const blocked = path.join(f.home, '.codex', 'vibe', 'cleanup', 'created');
  writeFileSync(blocked, 'a file where the folder belongs');
  const note = (worktree) => noteCreatedWorktree({ worktree, repo: f.repo, kind: CreationKind.Scratch }, { home: f.home });
  assert.equal(note(f.worktree), null);
  assert.match(said.join(''), /^WORKTREE-NOT-RECORDED .*vibe-test: /);
  process.stderr.write = write;
  rmSync(blocked);

  const gone = path.join(f.home, 'gone');
  git(f.repo, 'worktree', 'add', '-q', '--detach', gone, 'HEAD');
  assert.ok(note(gone));
  git(f.repo, 'worktree', 'remove', gone);
  assert.ok(note(f.worktree));
  assert.equal(only(f.home).worktree, f.worktree);
});

test('ISS-16226 AC-88 a record a script wrote never makes a detached worktree removable by itself', async (t) => {
  const f = fixture(t);
  const scratch = path.join(f.home, 'scratch');
  git(f.repo, 'worktree', 'add', '-q', '--detach', scratch, 'origin/main');
  noteCreatedWorktree({ worktree: scratch, repo: f.repo, kind: CreationKind.Scratch }, { home: f.home });
  const found = await discoverWorktreeRetirements({ home: f.home, repos: [], slugOf: () => f.pr.repo, findPr: async () => [],
    readPr: async () => assert.fail('no pull request is named') });
  assert.deepEqual(found.registered, []);
  assert.match(found.kept.join('\n'), /scratch: detached head whose creation record names no PR/);
});

test('ISS-16226 AC-88 every vibe script that runs git worktree add records the worktree', () => {
  const files = execFileSync('git', ['ls-files', '-z', 'plugins/vibe', 'plugins/vibe-closedloop-provider', 'tools/vibe-workers/src'],
    { cwd: root, encoding: 'utf8' }).split('\0')
    .filter((file) => /\.(?:mjs|cjs|js|ts|sh|py)$/.test(file) && !/\/(?:dist|fixtures|evals)\/|\.test\.|[-/]test[-_]|fixtures?\.|(?:^|\/)test_/.test(file));
  const sites = files.flatMap((file) => {
    const lines = readFileSync(path.join(root, file), 'utf8').split('\n');
    return lines.flatMap((line, index) => /["'`]worktree["'`],\s*["'`]add["'`]|^\s*(?!\/\/|#|\*).*\bgit\b.*\bworktree add\b/.test(line)
      ? [{ file, recorded: lines.slice(index, index + 45).some((next) => next.includes('noteCreatedWorktree({')), line: line.trim() }] : []);
  });
  // The one site that only prints the command for a person to run.
  const printed = sites.filter(({ line }) => line.startsWith('const add = `git worktree add -- '));
  assert.equal(printed.length, 1);
  assert.deepEqual(sites.filter((site) => !printed.includes(site) && !site.recorded), []);
  // The folder just made, the checkout it came from and why, per script.
  const calls = Object.fromEntries(files.flatMap((file) => {
    const found = [...readFileSync(path.join(root, file), 'utf8').matchAll(/noteCreatedWorktree\(\{([^}]*)\}\)/g)];
    return found.length ? [[file, found.map(([, text]) => text.trim())]] : [];
  }));
  assert.deepEqual(calls, CALLS);
});
