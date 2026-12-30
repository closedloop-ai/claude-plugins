import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CLEANUP_EVENT, runCleanupPass } from './cleanup-pass.mjs';

const QUEUED = 'retirement queued for a later pass';
const UNKNOWN = 'worktree has unknown ignored data: notes.txt';

/** A program folder whose passes answer from `sweeps`; `pass` returns the report and whether the pass rewrote it. */
function program(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cleanup-pass-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'board.json'), '{}');
  const event = path.join(dir, CLEANUP_EVENT);
  const read = () => { try { return readFileSync(event, 'utf8'); } catch { return null; } };
  const pass = (sweep) => {
    const before = read();
    const old = new Date(0);
    if (before !== null) utimesSync(event, old, old);
    runCleanupPass(dir, { run: () => sweep instanceof Error ? { status: 1, stdout: '', stderr: sweep.message }
      : { status: 0, stderr: '', stdout: JSON.stringify({ removed: [], leftover: [], ...sweep }) } });
    const text = read();
    return { text, rewritten: text !== null && (before === null || statSync(event).mtimeMs !== 0) };
  };
  return { dir, pass };
}
const kept = (reasons) => Object.entries(reasons).map(([tree, reason]) => `KEPT ${tree}: ${reason}`);
const temporaryPass = (reasons) => ({ leftover: kept(reasons), temporary: kept(reasons) });
const unvisitedPass = (reasons) => ({ leftover: kept(reasons), unvisited: kept(reasons) });
const pr = (number) => `o/r#${number}`;
const count = (text, needle) => text.split(needle).length - 1;

test('a pass with only temporary reasons leaves the report byte for byte and untouched', (t) => {
  const { pass } = program(t);
  const first = pass({ leftover: kept({ '/w/a': UNKNOWN, '/w/b': 'no PR for branch b' }) });
  assert.equal(first.rewritten, true);
  for (const sweep of [
    unvisitedPass({ '/w/a': QUEUED, '/w/b': 'not looked up yet (lookup budget used this pass)' }),
    temporaryPass({ '/w/a': 'session, process or lock remains active', '/w/b': 'HTTP 502' }),
    { leftover: kept({ '/w/a': UNKNOWN }) },
    { leftover: kept({ '/w/b': 'no PR for branch b', '/w/a': UNKNOWN }) },
  ]) assert.deepEqual(pass(sweep), { text: first.text, rewritten: false });
});

test('a worktree no pass has reached is left out until its reason is known, then shown once', (t) => {
  const { pass } = program(t);
  assert.equal(pass(unvisitedPass({ '/w/new': QUEUED })).text, null, 'nothing to say yet');
  const known = pass({ leftover: kept({ '/w/new': UNKNOWN }) });
  assert.equal(known.rewritten, true);
  assert.equal(count(known.text, 'KEPT /w/new'), 1);
  assert.equal(pass({ leftover: kept({ '/w/new': UNKNOWN }) }).rewritten, false);
});

test('a removal, a new kept worktree, a changed lasting reason and a failed host each show once', (t) => {
  const { pass } = program(t);
  const trees = { '/w/a': UNKNOWN, '/w/b': `PR ${pr(2)} is open` };
  pass({ leftover: kept(trees) });

  const removal = pass({ removed: ['/w/a'], removedReasons: { '/w/a': `PR ${pr(1)} is merged` }, leftover: kept({ '/w/b': trees['/w/b'] }) });
  assert.equal(removal.rewritten, true);
  assert.match(removal.text, /^- local: REMOVED \/w\/a: PR o\/r#1 is merged$/m);
  assert.doesNotMatch(removal.text, /KEPT \/w\/a/);
  const after = { '/w/b': trees['/w/b'] };
  assert.equal(pass({ leftover: kept(after) }).rewritten, false);

  after['/w/c'] = 'detached head with no creation record';
  const added = pass({ leftover: kept(after) });
  assert.equal(added.rewritten, true);
  assert.equal(count(added.text, 'KEPT /w/c'), 1);
  assert.equal(pass({ leftover: kept(after) }).rewritten, false);

  after['/w/b'] = UNKNOWN;
  const changed = pass({ leftover: kept(after) });
  assert.equal(changed.rewritten, true);
  assert.match(changed.text, /KEPT \/w\/b: worktree has unknown ignored data: notes\.txt/);
  assert.equal(pass({ leftover: kept(after) }).rewritten, false);

  assert.equal(pass(new Error('cleanup timed out during remote inventory')).rewritten, false);
  assert.equal(pass({ leftover: kept(after) }).rewritten, false);
  assert.equal(pass(new Error('ssh refused')).rewritten, false);
  const failed = pass(new Error('ssh refused'));
  assert.equal(failed.rewritten, true);
  assert.match(failed.text, /^- local: CLEANUP-FAILED ssh refused$/m);
  assert.match(failed.text, /KEPT \/w\/c/, 'the trees of a host that did not answer keep their last known reason');
  assert.equal(pass(new Error('ssh refused')).rewritten, false);
  assert.equal(pass({ leftover: kept(after) }).rewritten, false, "a host that works again is no news");
  assert.doesNotMatch(pass({ leftover: kept({ ...after, '/w/d': 'locked' }) }).text, /CLEANUP-FAILED/);
});

test('a line the bounded sweep leaves out for some passes stays, and one gone for a day is dropped quietly', (t) => {
  const { pass } = program(t);
  const row = { leftover: [`LEFTOVER w1: PR ${pr(1)} remains open`] };
  pass(row);
  for (let index = 0; index < 12; index += 1) assert.equal(pass({}).rewritten, false);
  assert.equal(pass(row).rewritten, false, 'the same line back in its turn is no news');
  for (let index = 0; index < 96; index += 1) assert.equal(pass({}).rewritten, false);
  assert.doesNotMatch(pass({ leftover: kept({ '/w/a': 'locked' }) }).text, /LEFTOVER w1/);
});

test('a board row whose worktree was removed leaves no stale line and no second notice', (t) => {
  const { pass } = program(t);
  pass({ leftover: [`LEFTOVER w1: PR ${pr(1)} remains open`, `LEFTOVER w2: PR ${pr(2)} remains open`] });
  const removal = pass({ removed: ['/w/one'], settled: ['LEFTOVER w1'] });
  assert.doesNotMatch(removal.text, /LEFTOVER w1/);
  assert.equal(pass({ leftover: ['RETIRED w1: worktree /w/one no longer exists, so nothing is left to remove'] }).rewritten, false);
  const byHand = pass({ leftover: ['RETIRED w2: worktree /w/two no longer exists, so nothing is left to remove'] });
  assert.equal(byHand.rewritten, true);
  assert.doesNotMatch(byHand.text, /LEFTOVER w2/);
});

test('a settled tree loses its old reason, quietly when it is gone and with its new reason when it is not', (t) => {
  const { pass } = program(t);
  pass({ leftover: kept({ '/w/a': `PR ${pr(1)} is open`, '/w/b': 'no PR for branch b' }) });
  assert.equal(pass({ settled: ['KEPT /w/b'], leftover: kept({ '/w/a': `PR ${pr(1)} is open` }) }).rewritten, false);
  const busy = pass({ settled: ['KEPT /w/a'], ...temporaryPass({ '/w/a': 'session, process or lock remains active' }) });
  assert.match(busy.text, /^- local: KEPT \/w\/a: session, process or lock remains active$/m);
  assert.doesNotMatch(busy.text, /is open|\/w\/b/);
});

test('a failed lookup is not counted as commits that differ from the pull request', (t) => {
  const { text } = program(t).pass({ leftover: kept({ '/w/a': 'Command failed: gh pr list -R o/r --head b/a --state all',
    '/w/b': 'the primary host could not read branch b of o/r: HTTP 502', '/w/c': 'the primary host sent no verdict for branch c',
    '/w/d': 'worktree head is not the PR head or an ancestor of it', '/w/e': 'remote branch changed head' }) });
  assert.match(text, /^- 3: a lookup failed\n- 2: commits or branch differ from the pull request$/m);
});

test('the report starts with one count per reason and marks those a person decides', (t) => {
  const { pass } = program(t);
  const { text } = pass({ leftover: [...kept({
    '/w/a': 'no PR for branch proof/a', '/w/b': 'no PR for branch helper/b', '/w/c': 'detached head whose creation record names no PR',
    '/w/d': 'detached head with no creation record', '/w/e': 'detached head with no creation record',
    '/w/f': UNKNOWN, '/w/g': `PR ${pr(7)} is open`, '/w/h': 'something new' }), `LEFTOVER w1: PR ${pr(1)} remains open`] });
  assert.deepEqual(text.split('\n').slice(0, 10), ['# Worktree cleanup', '', 'Kept worktrees by reason:', '',
    "- 3: no pull request (never removed automatically; removing them is a person's decision)",
    "- 2: no creation record (never removed automatically; removing them is a person's decision)",
    '- 1: another reason, named below',
    '- 1: ignored data the cleanup does not know',
    '- 1: pull request still open',
    '']);
});

test('the fleet wrapper names the remote inventory step when its transport times out', (t) => {
  const { dir } = program(t);
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'ssh'), '#!/bin/sh\ncat >/dev/null\nexit 124\n', { mode: 0o755 });
  writeFileSync(path.join(dir, 'config.env'),
    `REMOTE_HOST=fixture\nREMOTE_STATE_DIR=${dir}/remote\nREMOTE_SHELL="bash -c"\n`);
  const fleet = fileURLToPath(new URL('./fleet.sh', import.meta.url));
  const result = spawnSync('bash', [fleet, dir, 'remote', 'cleanup'], {
    encoding: 'utf8', env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
  });
  assert.equal(result.status, 124, result.stderr);
  assert.match(result.stderr, /cleanup timed out during remote inventory/);
});
