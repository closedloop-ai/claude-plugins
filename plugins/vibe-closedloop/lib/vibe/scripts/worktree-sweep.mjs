// Finds finished worktrees that no board row names (operator ruling, 2026-12-02: "we need something in vibe
// that pushes the orchestrator to handle this cleanup automatically so a user doesn't have to remind you"; the program
// orchestrator's ruling the same day: record the worktrees vibe and the fleet create, and find every other one with
// `git worktree list`, tying each to a PR by its branch; one it cannot tie is reported, never removed).
//
// Discovery only registers a worktree for retirement (owned-cleanup.mjs `merged` proof); the bounded sweep still
// removes it only when it is clean, has no process, lock or slot inside, and the PR is merged or closed on a final read.
// A worktree is kept, with its reason, when its PR lookup fails, its branch has no PR, several PRs or an open or
// cross-repository one, it is detached with no creation record naming a merged PR, it is locked, or it is the main
// checkout. On a host where `gh` cannot read PRs, the primary host's verdicts (primaryVerdicts) stand in for the
// lookups; a verdict that is missing, failed or older than VERDICT_MAX_AGE_MS keeps the worktree.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { capturedJson } from './captured-json.mjs';
import { currentPr, hasRetirementRecord, pendingWorktreePulls, registerWorktreeRetirement } from './owned-cleanup.mjs';
import { cleanupDir, regularJson, writeAtomic } from './owned-state.mjs';
import { githubRepository } from './github-remote.mjs';
import { readVibeUserConfig } from './vibe-user-config.mjs';

export const CreationKind = Object.freeze({ Proof: 'proof', QaMain: 'qa-main', LaneRun: 'lane-run', Takeover: 'takeover', Scratch: 'scratch', Writer: 'writer' });
export const VERDICT_MAX_AGE_MS = 30 * 60_000;
const KEPT_BACKOFF_MS = 30 * 60_000;
const MAX_LOOKUPS = 8;
const PR_REF = /^([\w.-]+\/[\w.-]+)#(\d+)$/;
const BRANCH_BATCH = 25;

const createdDir = (home) => path.join(cleanupDir(home), 'created');
const discoveryFile = (home) => path.join(cleanupDir(home), 'discovery.json');
const digest = (value) => createHash('sha256').update(value).digest('hex');

function git(cwd, args, { timeoutMs = 20_000 } = {}) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs }).trim();
}

/** `{ repo, number }` for an `owner/repo#n` reference; throws on anything else. */
export function parsePrRef(value) {
  const match = PR_REF.exec(value ?? '');
  if (!match) throw new Error('a PR is named as owner/repo#number');
  return { repo: match[1], number: Number(match[2]) };
}

/**
 * Record a worktree an orchestrator or worker just created (a proof, QA main, lane run, takeover, scratch or writer
 * tree) with its ticket or PR, so the sweep can tie it to a PR later, a detached one included.
 */
export function recordCreatedWorktree({ worktree, repo, kind, ticket = null, pr = null }, { home = os.homedir() } = {}) {
  if (!Object.values(CreationKind).includes(kind)) throw new Error(`--kind is one of ${Object.values(CreationKind).join(', ')}`);
  if (!ticket && !pr) throw new Error('a created worktree is recorded with its ticket or its PR');
  const root = realpathSync(worktree);
  const retained = realpathSync(repo);
  if (root === retained) throw new Error('the retained checkout is not a created worktree');
  if (git(root, ['rev-parse', '--show-toplevel']) !== root) throw new Error('the path is not a worktree root');
  const common = (cwd) => realpathSync(git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  if (common(root) !== common(retained)) throw new Error('the worktree belongs to another repository');
  const record = { worktree: root, repo: retained, kind, ticket, pr: pr ? parsePrRef(pr) : null, createdAt: new Date().toISOString() };
  writeAtomic(path.join(createdDir(home), `${digest(root)}.json`), record);
  return record;
}

/** Every creation record, by worktree path; an unreadable one is skipped. */
export function createdWorktrees({ home = os.homedir() } = {}) {
  const dir = createdDir(home);
  const records = new Map();
  if (!existsSync(dir)) return records;
  for (const name of readdirSync(dir).filter((item) => item.endsWith('.json'))) {
    try {
      const record = regularJson(path.join(dir, name));
      if (name === `${digest(record.worktree)}.json`) records.set(record.worktree, { ...record, file: path.join(dir, name) });
    } catch { /* A malformed record ties nothing. */ }
  }
  return records;
}

/** The entries of `git worktree list --porcelain` for `repo`: path, head, branch (empty when detached) and lock. */
export function listWorktrees(repo, options) {
  const entries = [];
  let entry = null;
  for (const line of git(repo, ['worktree', 'list', '--porcelain'], options).split('\n')) {
    if (line.startsWith('worktree ')) {
      entry = { worktree: line.slice(9), head: null, branch: '', locked: false, bare: false, prunable: false };
      entries.push(entry);
    } else if (entry && line.startsWith('HEAD ')) entry.head = line.slice(5);
    else if (entry && line.startsWith('branch ')) entry.branch = line.slice(7).replace(/^refs\/heads\//, '');
    else if (entry && /^locked(?: |$)/.test(line)) entry.locked = true;
    else if (entry && line === 'bare') entry.bare = true;
    else if (entry && /^prunable(?: |$)/.test(line)) entry.prunable = true;
  }
  return entries;
}

/** The GitHub `owner/repo` of `repo`'s origin; throws when it is not a GitHub remote. */
export function originSlug(repo, options) {
  const slug = githubRepository(git(repo, ['remote', 'get-url', 'origin'], options));
  if (!slug) throw new Error('origin is not a GitHub repository');
  return slug;
}

/** Every PR GitHub lists for `branch` in `repo`, any state. Throws when gh cannot answer: a failed lookup is never "no PR". */
export function branchPrs(repo, branch, { timeoutMs = 30_000 } = {}) {
  const raw = execFileSync('gh', ['pr', 'list', '--repo', repo, '--head', branch, '--state', 'all', '--limit', '20',
    '--json', 'number,state,headRefOid,headRefName,isCrossRepository'],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: Math.min(30_000, Math.max(1, timeoutMs)) });
  const rows = capturedJson(raw);
  if (!Array.isArray(rows)) throw new Error('gh returned no PR list');
  return rows.map((row) => branchPull(repo, row));
}

/** The one PR `entry` ties to, or `{ kept }` with the reason it ties to none. */
async function tie(entry, slug, created, { readPr, findPr, timeoutMs }) {
  if (!entry.branch && created?.pr) {
    const live = await readPr(created.pr.repo, created.pr.number, { timeoutMs });
    return { pr: live };
  }
  if (!entry.branch) return { kept: created ? 'detached head whose creation record names no PR' : 'detached head with no creation record' };
  const prs = await findPr(slug, entry.branch, { timeoutMs });
  if (prs.some((pr) => pr.crossRepository)) return { kept: `branch ${entry.branch} has a PR from another repository` };
  if (prs.length === 0) return { kept: `no PR for branch ${entry.branch}` };
  if (prs.length > 1) return { kept: `${prs.length} PRs for branch ${entry.branch}` };
  return { pr: prs[0] };
}

/** The same host-local checkout inventory feeds lookup requests and retirement discovery. */
function worktreeInventory(repos, created, slugOf) {
  const retained = new Set([...repos, ...[...created.values()].map((record) => record.repo)].flatMap((repo) => {
    try { return [realpathSync(repo)]; } catch { return []; }
  }));
  const entries = [];
  const kept = [];
  for (const repo of [...retained].sort()) {
    try {
      const worktrees = listWorktrees(repo).slice(1).filter((entry) => !entry.bare);
      if (!worktrees.length) continue;
      let slug, lookupError;
      try { slug = slugOf(repo); } catch (error) { lookupError = oneLine(error); }
      for (const entry of worktrees) entries.push({ repo, slug, lookupError, entry });
    } catch (error) {
      kept.push(`KEPT ${repo}: its worktrees could not be listed (${oneLine(error)})`);
    }
  }
  return { entries, kept };
}

/** Register eligible trees in bounded rotation and collect a reason for each deferred or ineligible tree. */
export async function discoverWorktreeRetirements({ home = os.homedir(), repos = [], readPr = currentPr, findPr = branchPrs, slugOf = originSlug,
  now = Date.now(), deadline = Date.now() + 30_000, clock = Date.now, maxLookups = MAX_LOOKUPS } = {}) {
  const created = createdWorktrees({ home });
  const { entries, kept } = worktreeInventory(repos, created, slugOf);
  const registered = [];
  const pending = [];
  let cache = {};
  try { cache = regularJson(discoveryFile(home)); } catch { /* First pass or malformed cache: check everything. */ }
  const next = {};
  const candidates = entries.filter(({ entry }) => {
    if (!hasRetirementRecord(entry.worktree, { home })) return true;
    pending.push(entry.worktree);
    return false;
  });
  const offset = candidates.length ? (Number(cache.__cursor) || 0) % candidates.length : 0;
  let visited = 0;
  let lastLooked = -1;
  for (let index = 0; index < candidates.length; index += 1) {
    const position = (offset + index) % candidates.length;
    const { repo, slug, lookupError, entry } = candidates[position];
    const worktree = entry.worktree;
    const cached = cache[worktree];
    const keep = (reason, retry = true) => {
      const line = `KEPT ${worktree}: ${reason}`;
      kept.push(line);
      if (retry) next[worktree] = { until: new Date(now + KEPT_BACKOFF_MS).toISOString(), line };
    };
    if (entry.locked) { keep('locked'); continue; }
    if (entry.prunable || !existsSync(worktree)) { keep('listed by git but missing on disk'); continue; }
    if (lookupError) { keep(lookupError); continue; }
    if (cached && now < Date.parse(cached.until)) {
      kept.push(cached.line);
      next[worktree] = cached;
      continue;
    }
    if (visited >= maxLookups || clock() >= deadline) {
      if (cached) {
        kept.push(cached.line);
        next[worktree] = cached;
      } else keep('not looked up yet (lookup budget used this pass)', false);
      continue;
    }
    visited += 1;
    lastLooked = position;
    try {
      const tied = await tie(entry, slug, created.get(worktree), { readPr, findPr, timeoutMs: deadline - clock() });
      if (tied.kept) { keep(tied.kept); continue; }
      const { pr } = tied;
      if (!['MERGED', 'CLOSED'].includes(pr.state)) { keep(`PR ${pr.repo}#${pr.number} is open`); continue; }
      registerWorktreeRetirement({ worktree, repo, pr: { repo: pr.repo, number: Number(pr.number), head: pr.head,
        branch: pr.branch, state: pr.state }, proof: { kind: 'merged' }, ticket: created.get(worktree)?.ticket ?? null }, { home });
      registered.push(worktree);
    } catch (error) {
      keep(oneLine(error));
    }
  }
  for (const record of created.values()) {
    if (!existsSync(record.worktree)) rmSync(record.file, { force: true });
  }
  next.__cursor = lastLooked >= 0 ? lastLooked + 1 : offset;
  writeAtomic(discoveryFile(home), next);
  return { registered, kept, pending, visited };
}

/** The host's configured checkout and retained clones identifiable from the board. */
export function boardRepos(board, where = 'local', { home = os.homedir() } = {}) {
  const repos = new Set();
  try {
    const { repo } = readVibeUserConfig(home);
    if (typeof repo === 'string' && path.isAbsolute(repo) && existsSync(path.join(repo, '.git'))) repos.add(repo);
  } catch { /* Board and creation records still identify retained clones. */ }
  for (const row of Object.values(board?.writers ?? {})) {
    if (row?.where !== where || typeof row.worktree !== 'string' || !path.isAbsolute(row.worktree)) continue;
    try {
      const common = git(row.worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
      if (path.basename(common) === '.git') repos.add(path.dirname(common));
    } catch {
      // Archived rows can outlive the standard linked checkout they identify.
      const match = /^(.*)\/\.claude\/worktrees\/[^/]+$/.exec(row.worktree);
      if (match && existsSync(path.join(match[1], '.git'))) repos.add(match[1]);
    }
  }
  return [...repos];
}

/** Send GitHub identities only. Local paths and working-copy state stay on the sweep host. */
export function cleanupRequests(board, { where = 'remote', home = os.homedir(), slugOf = originSlug } = {}) {
  const created = createdWorktrees({ home });
  const { entries } = worktreeInventory(boardRepos(board, where, { home }), created, slugOf);
  const branches = new Map();
  const pulls = new Map();
  const addPull = (repo, number) => {
    const n = Number(number);
    if (/^[\w.-]+\/[\w.-]+$/.test(repo) && Number.isSafeInteger(n) && n > 0) pulls.set(`${repo}#${n}`, { repo, number: n });
  };
  for (const { slug, entry } of entries) {
    if (!slug) continue;
    if (entry.branch) branches.set(`${slug} ${entry.branch}`, { repo: slug, branch: entry.branch });
    else {
      const pr = created.get(entry.worktree)?.pr;
      if (pr?.repo === slug) addPull(slug, pr.number);
    }
  }
  for (const { repo, number } of pendingWorktreePulls({ home })) addPull(repo, number);
  for (const row of Object.values(board?.writers ?? {})) {
    if (row?.where === where) addPull(row.repo, row.pr);
  }
  return { branches: [...branches.values()], pulls: [...pulls.values()] };
}

/** Query exact head refs in batches. Two matches suffice to establish ambiguity. */
function queryBranches(requests, { timeoutMs }) {
  const fields = requests.map(({ repo, branch }, index) => {
    const [owner, name] = repo.split('/');
    return `r${index}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
      pullRequests(first: 2, headRefName: ${JSON.stringify(branch)}) {
        nodes { number state headRefOid headRefName isCrossRepository }
      }
    }`;
  });
  try {
    const raw = execFileSync('gh', ['api', 'graphql', '-f', `query={ ${fields.join(' ')} }`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs });
    return capturedJson(raw).data;
  } catch (error) {
    // GraphQL can return successful aliases alongside a repository-specific error.
    const partial = error.stdout && capturedJsonPartial(error.stdout);
    if (partial) return partial;
    throw error;
  }
}

function capturedJsonPartial(raw) {
  try { return capturedJson(raw).data; } catch { return null; }
}

/** Resolve the far host's requested head refs and explicit PRs within a shared time budget. */
export async function primaryVerdicts(requests, { query = queryBranches, readPr = currentPr, now = Date.now(),
  deadline = Date.now() + 45_000, clock = Date.now } = {}) {
  const prs = {};
  const branches = {};
  const pending = (Array.isArray(requests?.branches) ? requests.branches : []).filter(({ repo, branch } = {}) =>
    /^[\w.-]+\/[\w.-]+$/.test(repo) && typeof branch === 'string' && branch.length > 0);
  const timeout = () => {
    const left = deadline - clock();
    if (left <= 0) throw new Error('PR lookup budget used this pass');
    return Math.min(left, 30_000);
  };
  for (let offset = 0; offset < pending.length; offset += BRANCH_BATCH) {
    const batch = pending.slice(offset, offset + BRANCH_BATCH);
    let response, failure;
    try { response = await query(batch, { timeoutMs: timeout() }); }
    catch (error) { failure = oneLine(error); }
    for (const [index, { repo, branch }] of batch.entries()) {
      const key = `${repo} ${branch}`;
      const rows = response?.[`r${index}`]?.pullRequests?.nodes;
      if (!Array.isArray(rows) || rows.some((row) => row?.headRefName !== branch)) {
        branches[key] = { error: failure ?? 'GitHub did not return the requested head ref' };
        continue;
      }
      branches[key] = rows.map((row) => branchPull(repo, row));
      for (const pr of branches[key]) prs[`${repo}#${pr.number}`] = pr;
    }
  }
  for (const { repo, number } of Array.isArray(requests?.pulls) ? requests.pulls : []) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !Number.isSafeInteger(number) || number <= 0) continue;
    const key = `${repo}#${number}`;
    if (Object.hasOwn(prs, key)) continue;
    try { prs[key] = await readPr(repo, number, { timeoutMs: timeout() }); }
    catch (error) { prs[key] = { error: oneLine(error) }; }
  }
  return { checkedAt: new Date(now).toISOString(), prs, branches };
}

function branchPull(repo, row) {
  return { repo, number: row.number, head: row.headRefOid, branch: row.headRefName,
    state: String(row.state ?? '').toUpperCase(), crossRepository: row.isCrossRepository === true };
}

/** `readPr` and `findPr` that answer from the primary host's verdicts; a missing, failed or stale verdict throws. */
export function verdictReaders(verdicts, { now = Date.now(), maxAgeMs = VERDICT_MAX_AGE_MS } = {}) {
  const checked = Date.parse(verdicts?.checkedAt ?? '');
  const fresh = () => {
    if (!Number.isFinite(checked) || now - checked > maxAgeMs || checked > now + 60_000) throw new Error('the primary host\'s PR verdicts are missing or stale');
  };
  const answer = (table, key, entry = key) => {
    fresh();
    const value = verdicts[table]?.[entry];
    if (value === undefined || value === null) throw new Error(`the primary host sent no verdict for ${key}`);
    if (value.error) throw new Error(`the primary host could not read ${key}: ${value.error}`);
    return value;
  };
  return {
    readPr: async (repo, number) => answer('prs', `${repo}#${number}`),
    findPr: async (repo, branch) => {
      const rows = answer('branches', `branch ${branch} of ${repo}`, `${repo} ${branch}`);
      if (!Array.isArray(rows)) throw new Error(`the primary host's verdict for ${repo} ${branch} is not a PR list`);
      return rows;
    },
  };
}

const oneLine = (error) => String(error instanceof Error ? error.message : error).replace(/\s+/g, ' ').slice(0, 200);
