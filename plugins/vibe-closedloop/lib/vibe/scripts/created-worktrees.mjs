// The creation records the worktree cleanup reads (worktree-sweep.mjs): which worktree a vibe script, orchestrator or
// worker made, from which checkout, why, and for which ticket or PR. Every vibe script that runs `git worktree add`
// calls noteCreatedWorktree right after it; created-worktrees.test.mjs fails on one that does not. A record alone never
// makes a worktree removable: a detached one still needs a record that names a merged PR.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanupDir, regularJson, writeAtomic } from './owned-state.mjs';

export const CreationKind = Object.freeze({ Proof: 'proof', QaMain: 'qa-main', LaneRun: 'lane-run', Takeover: 'takeover', Scratch: 'scratch', Writer: 'writer' });
const PR_REF = /^([\w.-]+\/[\w.-]+)#(\d+)$/;

const createdDir = (home) => path.join(cleanupDir(home), 'created');
const recordFile = (home, worktree) => path.join(createdDir(home), `${createHash('sha256').update(worktree).digest('hex')}.json`);

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 }).trim();
}

const commonDir = (cwd) => realpathSync(git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'));

/** `{ repo, number }` for an `owner/repo#n` reference; throws on anything else. */
export function parsePrRef(value) {
  const match = PR_REF.exec(value ?? '');
  if (!match) throw new Error('a PR is named as owner/repo#number');
  return { repo: match[1], number: Number(match[2]) };
}

function saveRecord({ worktree, repo, kind, ticket, pr }, home) {
  if (!Object.values(CreationKind).includes(kind)) throw new Error(`--kind is one of ${Object.values(CreationKind).join(', ')}`);
  const root = realpathSync(worktree);
  const retained = realpathSync(repo);
  if (root === retained) throw new Error('the retained checkout is not a created worktree');
  if (git(root, 'rev-parse', '--show-toplevel') !== root) throw new Error('the path is not a worktree root');
  if (commonDir(root) !== commonDir(retained)) throw new Error('the worktree belongs to another repository');
  const record = { worktree: root, repo: retained, kind, ticket, pr: pr ? parsePrRef(pr) : null, createdAt: new Date().toISOString() };
  writeAtomic(recordFile(home, root), record);
  return record;
}

/**
 * Record a worktree an orchestrator or worker created by hand (a proof, QA main, lane run, takeover, scratch or writer
 * tree) with its ticket or PR, so the sweep can tie it to a PR later, a detached one included.
 */
export function recordCreatedWorktree({ worktree, repo, kind, ticket = null, pr = null }, { home = os.homedir() } = {}) {
  if (!ticket && !pr) throw new Error('a created worktree is recorded with its ticket or its PR');
  return saveRecord({ worktree, repo, kind, ticket, pr }, home);
}

/** A test runner whose home folder is the person's own must not write there. */
function liveHomeInTest(home) {
  if (!process.env.NODE_TEST_CONTEXT && process.env.VITEST !== 'true') return false;
  try { return !`${realpathSync(home)}${path.sep}`.startsWith(`${realpathSync(os.tmpdir())}${path.sep}`); }
  catch { return true; }
}

/**
 * Record the worktree the calling script just created from `repo`, which may itself be a linked worktree. A record that
 * cannot be written is said on stderr and never fails the creation. Records whose worktree is gone are dropped.
 * @param {{ worktree: string, repo: string, kind: string, ticket?: string | null }} created
 * @param {{ home?: string }} [options]
 */
export function noteCreatedWorktree({ worktree, repo, kind, ticket = null }, { home = os.homedir() } = {}) {
  if (liveHomeInTest(home)) return null;
  try {
    for (const record of createdWorktrees({ home }).values()) {
      if (!existsSync(record.worktree)) rmSync(record.file, { force: true });
    }
    const common = commonDir(repo);
    return saveRecord({ worktree, repo: path.basename(common) === '.git' ? path.dirname(common) : repo, kind, ticket, pr: null }, home);
  } catch (error) {
    process.stderr.write(`WORKTREE-NOT-RECORDED ${worktree}: ${String(error?.message ?? error).replace(/\s+/g, ' ').slice(0, 200)}\n`);
    return null;
  }
}

/** Every creation record, by worktree path; an unreadable one is skipped. */
export function createdWorktrees({ home = os.homedir() } = {}) {
  const dir = createdDir(home);
  const records = new Map();
  if (!existsSync(dir)) return records;
  for (const name of readdirSync(dir).filter((item) => item.endsWith('.json'))) {
    try {
      const file = path.join(dir, name);
      const record = regularJson(file);
      if (file === recordFile(home, record.worktree)) records.set(record.worktree, { ...record, file });
    } catch { /* A malformed record ties nothing. */ }
  }
  return records;
}
