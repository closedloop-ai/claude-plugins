import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { registerWorktreeRetirement } from './owned-cleanup.mjs';
import { fixture, git } from './owned-cleanup-test-fixture.mjs';
import "./test-slot-isolation.mjs";

const idle = { processCwds: () => [], slotHeld: () => false };
const CACHES = ['.pytest_cache/CACHEDIR.TAG', '.pytest_cache/v/cache/lastfailed', '.ruff_cache/0.14.2/123', '.ruff_cache/.gitignore',
  '.venv/pyvenv.cfg', '.venv/bin/python', '.venv/lib/python3.13/site-packages/x.py', '__pycache__/a.cpython-313.pyc',
  'tools/python/__pycache__/b.cpython-313-pytest-9.0.2.pyc'];

function put(root, ...files) {
  for (const file of files) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), 'x');
  }
}

/** A finished worktree (merged PR, clean, idle) of a repository that ignores the usual caches and private folders. */
function finished(t) {
  const f = fixture(t);
  appendFileSync(path.join(f.repo, '.git', 'info', 'exclude'),
    ['.pytest_cache', '.ruff_cache', '.venv', '__pycache__', '.closedloop-ai/', 'private/', 'notes.txt', '*.log', '.out', ''].join('\n'));
  assert.ok(f.register());
  return f;
}

async function kept(f, reason, message) {
  const swept = await f.sweep({}, idle);
  assert.deepEqual(swept.removed, [], message);
  assert.equal(existsSync(f.worktree), true, message);
  assert.match(swept.leftover.join('\n'), reason, message);
  return swept.leftover.join('\n');
}

test('ISS-16226 AC-87 a finished worktree that holds only Python caches is removed', async (t) => {
  const f = finished(t);
  put(f.worktree, ...CACHES);
  assert.deepEqual((await f.sweep({}, idle)).removed, [f.worktree]);
  assert.equal(existsSync(f.worktree), false);
});

test('ISS-16226 AC-87 caches never hide an unknown file in a table folder or an unpublished plan, and the reason names it', async (t) => {
  const f = finished(t);
  put(f.worktree, ...CACHES, 'a1.log', 'a2.log', 'a3.log', '.closedloop-ai/decision-tables/session.md');
  const reason = await kept(f, /unknown ignored data: \.closedloop-ai\/decision-tables\/session\.md, a1\.log, a2\.log and more$/m,
    'a file vibe did not write is named first, and the whole list was read');
  assert.doesNotMatch(reason, /cache|venv/);
  const g = finished(t);
  put(g.worktree, ...CACHES, '.closedloop-ai/vibe-plans/plan.md');
  await kept(g, /unknown ignored data: \.closedloop-ai\/vibe-plans\/plan\.md$/m);
});

test('ISS-16226 AC-87 caches beside an unknown file keep the worktree, and the reason names the file', async (t) => {
  const f = finished(t);
  put(f.worktree, ...CACHES, 'notes.txt', 'private/data.json');
  await kept(f, /unknown ignored data: notes\.txt, private\/$/m);
});

test('ISS-16226 AC-87 caches do not excuse an edited or untracked file, a later or unpushed commit or a running process', async (t) => {
  const cases = {
    edited: (f) => writeFileSync(path.join(f.worktree, 'README.md'), 'edited\n'),
    untracked: (f) => put(f.worktree, 'draft.md'),
    'committed later': (f) => { put(f.worktree, 'draft.md'); git(f.worktree, 'add', '.'); git(f.worktree, 'commit', '-qm', 'local only'); },
  };
  await Promise.all(Object.entries(cases).map(async ([name, change]) => {
    const f = finished(t);
    put(f.worktree, ...CACHES);
    change(f);
    await kept(f, name === 'committed later' ? /head or common dir changed/ : /dirty or untracked files/, name);
  }));
  const unpushed = fixture(t);
  put(unpushed.worktree, ...CACHES.slice(0, 1));
  git(unpushed.worktree, 'add', '.');
  git(unpushed.worktree, 'commit', '-qm', 'local only');
  assert.throws(() => unpushed.register(), /PR head or branch differs from the worktree/);
  assert.throws(() => registerWorktreeRetirement({ worktree: unpushed.worktree, repo: unpushed.repo, pr: { ...unpushed.pr, state: 'MERGED' },
    proof: { kind: 'merged' } }, { home: unpushed.home }), /worktree head is not the PR head or an ancestor of it/);
  const busy = finished(t);
  put(busy.worktree, ...CACHES);
  const swept = await busy.sweep({}, { ...idle, processCwds: () => [4242] });
  assert.deepEqual(swept.removed, []);
  assert.match(swept.leftover.join('\n'), /session, process or lock remains active/);
});

test('ISS-16226 AC-87 only a real cache folder counts: a file, a link or a folder with other content is kept', async (t) => {
  const cases = {
    'a plain file named like a cache': ['.venv', (f) => writeFileSync(path.join(f.worktree, '.venv'), 'notes')],
    'a file in a wrong place': ['scripts/__pycache__', (f) => writeFileSync(path.join(f.worktree, 'scripts', '__pycache__'), 'notes')],
    'a link to a folder elsewhere': ['.ruff_cache', (f) => symlinkSync(f.home, path.join(f.worktree, '.ruff_cache'))],
    'notes inside bytecode': ['__pycache__/', (f) => put(f.worktree, '__pycache__/a.cpython-313.pyc', '__pycache__/notes.md')],
    'an editable checkout inside .venv': ['.venv/', (f) => put(f.worktree, '.venv/pyvenv.cfg', '.venv/src/pkg/edited.py')],
  };
  await Promise.all(Object.entries(cases).map(async ([name, [shown, change]]) => {
    const f = finished(t);
    put(f.worktree, '.pytest_cache/CACHEDIR.TAG');
    change(f);
    const reason = await kept(f, /unknown ignored data/, name);
    assert.ok(reason.endsWith(`unknown ignored data: ${shown}`), `${name}: ${reason}`);
  }));
});

/** Commit `text` as `folder`'s .gitattributes on the origin's main branch and fetch it into the retained checkout. */
function declareOnMain(f, text, folder = 'tools/build') {
  const seed = path.join(f.home, 'seed');
  put(seed, path.join(folder, '.gitattributes'));
  writeFileSync(path.join(seed, folder, '.gitattributes'), text);
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'declare build output');
  git(seed, 'push', '-q', f.bare, 'main');
  git(f.repo, 'fetch', '-q', 'origin');
}

test('ISS-16226 AC-87 a build folder the default branch marks rebuildable is removed with a worktree older than the mark', async (t) => {
  const f = finished(t);
  declareOnMain(f, '/.out vibe-rebuildable\n');
  put(f.worktree, ...CACHES, 'tools/build/.out/cli.mjs');
  assert.deepEqual((await f.sweep({}, idle)).removed, [f.worktree]);
});

test('ISS-16226 AC-87 an unmarked build folder, the same name elsewhere and a mark on the branch itself keep the worktree', async (t) => {
  const unmarked = finished(t);
  put(unmarked.worktree, 'tools/build/.out/cli.mjs');
  await kept(unmarked, /unknown ignored data: tools\/build\/\.out\/$/m);

  const elsewhere = finished(t);
  declareOnMain(elsewhere, '/.out vibe-rebuildable\n');
  put(elsewhere.worktree, 'tools/build/.out/cli.mjs', '.out/keep');
  await kept(elsewhere, /unknown ignored data: \.out\/$/m);

  const own = fixture(t);
  appendFileSync(path.join(own.repo, '.git', 'info', 'exclude'), '.out\n');
  writeFileSync(path.join(own.worktree, '.gitattributes'), '.out vibe-rebuildable\n');
  git(own.worktree, 'add', '.gitattributes');
  git(own.worktree, 'commit', '-qm', 'mark my own data');
  git(own.worktree, 'push', '-q');
  own.pr.head = git(own.worktree, 'rev-parse', 'HEAD');
  writeFileSync(own.sessionFile, JSON.stringify({ status: 'handed-off', pullRequest: { repo: own.pr.repo, number: own.pr.number, head: own.pr.head } }));
  assert.ok(own.register());
  put(own.worktree, '.out/keep');
  await kept(own, /unknown ignored data: \.out\/$/m, 'only the committed default branch can mark a folder');
});

test('ISS-16226 AC-87 a mark never covers decision tables or plans, at any depth', async (t) => {
  for (const file of ['.closedloop-ai/decision-tables/session.md', '.closedloop-ai/old/vibe-plans/plan.md']) {
    const f = finished(t);
    declareOnMain(f, '.closedloop-ai vibe-rebuildable\n', '.');
    put(f.worktree, ...CACHES, file);
    await kept(f, /unknown ignored data: \.closedloop-ai\//m, file);
  }
});

test('ISS-16226 AC-87 this repository marks its own build output and nothing else', () => {
  const root = git(import.meta.dirname, 'rev-parse', '--show-toplevel');
  const value = (name) => git(root, 'check-attr', 'vibe-rebuildable', '--', name).split(': ').at(-1);
  assert.equal(value('tools/vibe-closedloop-build/.out'), 'set');
  for (const name of ['.out', 'tools/vibe-closedloop-build', 'tools/vibe-closedloop-build/src', '.closedloop-ai']) {
    assert.equal(value(name), 'unspecified', name);
  }
});
