// push-check proof lines (push-proof.mjs) through the real board CLI; split from board.test.mjs by responsibility.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { after } from 'node:test';
import { bindProviderInProcess } from '../../vibe/scripts/test-fixtures.mjs';
import { acceptRemoteCritic, fixture, NEEDS_APP } from './writer-placement-test-fixture.mjs';

bindProviderInProcess(after);

/** An isolated program whose tickets are placed on disjoint files, with a writer of accepted visual QA findings for a remote worktree's head. */
function program(t, tickets) {
  const f = fixture(t);
  const candidates = f.evidence('candidates', { tickets: Array.from({ length: 8 }, (_, i) => ({ slug: 'ISS-' + (i + 1), repo: 'o/r', files: ['file-' + i], surfaces: [] })) });
  for (const ticket of tickets) {
    const placed = f.run('placement', ticket, '--evidence', f.evidence(`placement-${ticket}`, NEEDS_APP), '--candidates', candidates);
    assert.equal(placed.status, 0, placed.stderr);
  }
  const findingsAt = (head, worktree) => {
    const file = path.join(f.dir, 'findings.json');
    writeFileSync(file, JSON.stringify({ head, findings: [] }));
    return acceptRemoteCritic(f.dir, worktree, head, file);
  };
  return { ...f, findingsAt };
}

test('AC-9 push-check refuses a vibe head whose new test has no mutation proof or whose body names an unrun operator command', t => {
  const { dir, run } = program(t, ['ISS-1']);
  const wt = path.join(dir, 'proof-wt');
  mkdirSync(path.join(wt, 'src'), { recursive: true });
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
  writeFileSync(path.join(git('rev-parse', '--absolute-git-dir'), 'vibe-session.json'), JSON.stringify({ status: 'active', summary: 'Add a filter', flagKeys: { surfaces: [] } }));
  run('writer', 'w', '--tickets', 'ISS-1', '--head', base, '--worktree', wt);
  writeFileSync(path.join(wt, 'src', 'pins.test.mjs'), "import test from 'node:test';\ntest('pins the filter', () => {});\n");
  git('add', '.');
  git('commit', '--quiet', '-m', 'add test');
  const head = git('rev-parse', 'HEAD');
  run('writer', 'w', '--tickets', 'ISS-1', '--ready', head);
  const unproven = run('push-check', 'w', '--head', head);
  assert.equal(unproven.status, 1, unproven.stdout);
  assert.match(unproven.stdout, /PROOF-MISSING w [0-9a-f]+: test src\/pins\.test\.mjs case "pins the filter" has no mutation proof \(proof-receipts\.mjs mutation\)/);
  const body = path.join(dir, 'body.md');
  writeFileSync(body, 'After deploy, run `node scripts/backfill.mjs --all` once.\n');
  const withBody = run('push-check', 'w', '--head', head, '--body', body);
  assert.equal(withBody.status, 1);
  assert.match(withBody.stdout, /PROOF-MISSING w [0-9a-f]+: operator command `node scripts\/backfill\.mjs --all` has no recorded run on this head/);
  writeFileSync(path.join(git('rev-parse', '--absolute-git-dir'), 'vibe-proof-receipt.json'), JSON.stringify({ kind: { value: 'bug-fix', source: 'ISS-1 is a bug report' } }));
  const bugFix = run('push-check', 'w', '--head', head);
  assert.equal(bugFix.status, 1);
  assert.match(bugFix.stdout, /PROOF-MISSING w [0-9a-f]+: bug fix: no reproduction receipt and no accepted cannot-reproduce reason for this head/);
});

/** A committed repository registered as a local writer, with a ready head that adds one test case. */
function readyWriter(dir, run, name, ticket, branch) {
  const wt = path.join(dir, `${name}-wt`);
  mkdirSync(path.join(wt, 'src'), { recursive: true });
  const git = (...args) => spawnSync('git', ['-C', wt, '-c', 'user.name=Test', '-c', 'user.email=test', ...args], { encoding: 'utf8' }).stdout.trim();
  git('init', '--quiet', '-b', branch);
  git('commit', '--quiet', '--allow-empty', '-m', 'pushed base');
  git('branch', 'pushed', git('rev-parse', 'HEAD'));
  git('branch', '--set-upstream-to=pushed');
  run('writer', name, '--tickets', ticket, '--head', git('rev-parse', 'HEAD'), '--worktree', wt);
  writeFileSync(path.join(wt, 'src', 'pins.test.mjs'), "import test from 'node:test';\ntest('pins the filter', () => {});\n");
  git('add', '.');
  git('commit', '--quiet', '-m', 'add test');
  const head = git('rev-parse', 'HEAD');
  run('writer', name, '--tickets', ticket, '--ready', head);
  return head;
}

test('AC-9 push-check refuses a vibe row whose receipts it cannot read, and checks only body commands on other rows without refusing the rest', t => {
  const { dir, run, findingsAt } = program(t, ['ISS-7', 'ISS-8']);
  const head = 'c'.repeat(40);
  const remote = run('writer', 'remote-vibe', '--tickets', 'ISS-7', '--where', 'remote', '--worktree', '/srv/remote/worktree', '--branch', 'vibe/iss-7',
    '--head', head, '--ready', head, '--base', 'b'.repeat(40), '--visual-qa', findingsAt(head, '/srv/remote/worktree'));
  assert.equal(remote.status, 0, remote.stderr);
  const remoteCheck = run('push-check', 'remote-vibe', '--head', head);
  assert.equal(remoteCheck.status, 1, remoteCheck.stdout);
  assert.match(remoteCheck.stdout, /^PROOF-UNCHECKED remote-vibe c+: a vibe row's proof receipts are not readable here; run proof-receipts\.mjs check on its host; it is not ready$/m);
  assert.doesNotMatch(remoteCheck.stdout, /READY remote-vibe/);
  const plain = readyWriter(dir, run, 'plain', 'ISS-8', 'feat/owner-filter');
  const unchecked = /PROOF-UNCHECKED plain [0-9a-f]+: not a vibe row; reproduction, mutation proofs and ticket commands are not checked/;
  const noBody = run('push-check', 'plain', '--head', plain);
  assert.equal(noBody.status, 0, noBody.stdout);
  assert.match(noBody.stdout, /^READY plain /);
  assert.match(noBody.stdout, unchecked);
  const body = path.join(dir, 'body.md');
  writeFileSync(body, 'After deploy, run `node scripts/backfill.mjs --all` once.\n');
  const withBody = run('push-check', 'plain', '--head', plain, '--body', body);
  assert.equal(withBody.status, 1, withBody.stdout);
  assert.match(withBody.stdout, /PROOF-MISSING plain [0-9a-f]+: operator command `node scripts\/backfill\.mjs --all` has no recorded run on this head/);
  assert.doesNotMatch(withBody.stdout, /test src\/pins\.test\.mjs/);
});

test('AC-9 push-check refuses a remote row whose kind it cannot read and names the fix; a remote vibe branch is checked and a known non-vibe branch only noted', t => {
  const { run, findingsAt } = program(t, ['ISS-4', 'ISS-5', 'ISS-6']);
  const head = 'd'.repeat(40);
  const remote = (name, ticket, ...branch) => {
    const registered = run('writer', name, '--tickets', ticket, '--where', 'remote', '--worktree', `/srv/remote/${name}`, ...branch,
      '--head', head, '--ready', head, '--base', 'b'.repeat(40), '--visual-qa', findingsAt(head, `/srv/remote/${name}`));
    assert.equal(registered.status, 0, registered.stderr);
    return run('push-check', name, '--head', head);
  };
  const unknown = remote('no-branch', 'ISS-4');
  assert.equal(unknown.status, 1, unknown.stdout);
  assert.match(unknown.stdout, /^PROOF-UNCHECKED no-branch d+: a remote row registered without --branch has no readable kind; re-register it with board\.mjs writer no-branch --branch <its branch> so the kind can be read; it is not ready$/m);
  assert.doesNotMatch(unknown.stdout, /READY no-branch/);
  const vibe = remote('vibe-branch', 'ISS-5', '--branch', 'vibe/iss-5');
  assert.equal(vibe.status, 1, vibe.stdout);
  assert.match(vibe.stdout, /^PROOF-UNCHECKED vibe-branch d+: a vibe row's proof receipts are not readable here/m);
  const plain = remote('plain-branch', 'ISS-6', '--branch', 'feat/remote-filter');
  assert.equal(plain.status, 0, plain.stdout);
  assert.match(plain.stdout, /^READY plain-branch d+\nPROOF-UNCHECKED plain-branch d+: not a vibe row; reproduction, mutation proofs and ticket commands are not checked$/m);
});

/**
 * A writer row recorded ready with no local tree. A critic is accepted for a worktree, so the row is declared ready as a
 * remote one; unless `where` is 'remote', it then loses its worktree, as a row an earlier release called ready has none.
 */
function readyWithoutTree({ dir, run, findingsAt }, name, ticket, head, where) {
  const worktree = `/srv/remote/${name}`;
  const registered = run('writer', name, '--tickets', ticket, '--where', 'remote', '--worktree', worktree, '--base', 'b'.repeat(40),
    '--head', head, '--ready', head, '--visual-qa', findingsAt(head, worktree));
  assert.equal(registered.status, 0, registered.stderr);
  if (where === 'remote') return;
  const file = path.join(dir, 'board.json');
  const board = JSON.parse(readFileSync(file, 'utf8'));
  for (const key of ['where', 'worktree', 'trustedBase']) Reflect.deleteProperty(board.writers[name], key);
  writeFileSync(file, JSON.stringify(board));
}

test('AC-9 push-check refuses a tree-less row with no branch and names the fix, with or without a PR body', t => {
  const p = program(t, ['ISS-4']);
  const head = 'e'.repeat(40);
  readyWithoutTree(p, 'treeless', 'ISS-4', head);
  const body = path.join(p.dir, 'body.md');
  writeFileSync(body, 'After deploy, run `node scripts/backfill.mjs --all` once.\n');
  for (const extra of [[], ['--body', body]]) {
    const check = p.run('push-check', 'treeless', '--head', head, ...extra);
    assert.equal(check.status, 1, check.stdout);
    assert.match(check.stdout, /^PROOF-UNCHECKED treeless e+: a row registered with no --worktree and no --branch has no readable kind; re-register it with board\.mjs writer treeless --branch <its branch> so the kind can be read; it is not ready$/m);
    assert.doesNotMatch(check.stdout, /READY treeless/);
  }
});

test('AC-9 a row refused for an unreadable kind is checked once re-registered with --branch, on the remote and the tree-less arm', t => {
  const p = program(t, ['ISS-4', 'ISS-5']);
  const head = 'f'.repeat(40);
  for (const [name, ticket, where] of [['remote-row', 'ISS-4', 'remote'], ['treeless-row', 'ISS-5', 'local']]) {
    readyWithoutTree(p, name, ticket, head, where);
    const refused = p.run('push-check', name, '--head', head);
    assert.equal(refused.status, 1, refused.stdout);
    assert.match(refused.stdout, new RegExp(`^PROOF-UNCHECKED ${name} f+: .* has no readable kind; re-register it with board\\.mjs writer ${name} --branch <its branch>`, 'm'));
    const fixed = p.run('writer', name, '--branch', `feat/${name}`);
    assert.equal(fixed.status, 0, fixed.stderr);
    const checked = p.run('push-check', name, '--head', head);
    assert.equal(checked.status, 0, checked.stdout);
    assert.match(checked.stdout, new RegExp(`^READY ${name} f+\\nPROOF-UNCHECKED ${name} f+: not a vibe row; reproduction, mutation proofs and ticket commands are not checked$`, 'm'));
  }
});
