// Where a cloud coding job starts and publishes: the configured result branch prefix, the base it is built on, and the
// files it declares. cloud-worker.mjs, cloud-import.mjs and the fleet board share these checks.

import path from "node:path";
import { branchName, defaultBranchName, GONE_BASE } from "./fetched-default.mjs";
import { policyAdvisory } from "./policy-advisory.mjs";
import { isAncestor } from "./git-inventory.mjs";
import { git } from "./session-record.mjs";

export const PREFIX_KEY = "vibe.cloudBranchPrefix";
const DEFAULT_PREFIX = "cloud/";
const NAME = "[A-Za-z0-9][A-Za-z0-9-]*";
const PREFIX = /^(?!refs\/)(?:[A-Za-z0-9][A-Za-z0-9_-]*\/)*[A-Za-z0-9][A-Za-z0-9_-]*[/-]$/;
const RESULT_BRANCH = /^(?!refs\/)(?:[A-Za-z0-9][A-Za-z0-9_-]*\/)*[A-Za-z0-9][A-Za-z0-9_-]*$/;
const NETWORK = { timeout: 90 * 1000 };
const GLOB = /[*?[\]{}!]/;

/** The one prefix every cloud result branch of this repository takes: git config `vibe.cloudBranchPrefix`, else `cloud/`. */
export function cloudBranchPrefix(worktree) {
  let configured = "";
  try { configured = git(worktree, ["config", "--get", PREFIX_KEY]); } catch { /* Not configured. */ }
  if (!configured) return DEFAULT_PREFIX;
  if (!PREFIX.test(configured)) {
    throw new Error(`git config ${PREFIX_KEY} is ${JSON.stringify(configured)}; use letters, digits, "-", "_" and "/", ending in "/" or "-"`);
  }
  return configured;
}

/** A branch name the dispatch can publish to: the prefix, then letters, digits and hyphens. */
export function isCloudBranch(branch, prefix) {
  const prefixes = prefix === DEFAULT_PREFIX ? [prefix, "codex-cloud/"] : [prefix];
  return typeof branch === "string" && prefixes.some(start => branch.startsWith(start) && new RegExp(`^${NAME}$`).test(branch.slice(start.length)));
}

/** A name safe to pass to Git as a result branch. It says nothing about who created the branch. */
export function isSafeResultBranch(branch) {
  return typeof branch === "string" && RESULT_BRANCH.test(branch);
}

/**
 * The exact commit this dispatch builds on, read from origin. The session's own base resolves to the worktree's HEAD
 * while that commit is on the branch, so the result applies here even when the branch has moved on; any other base
 * resolves to its tip. Refuses a result branch that is the default branch, the base, or one this run did not create.
 */
export function resolveDispatchBase(request, saved = null) {
  const { worktree, branch } = request;
  const read = (...args) => git(worktree, args);
  const own = defaultBranchName(read);
  const base = request.baseBranch === undefined ? own : branchName(request.baseBranch);
  const refs = new Map(git(worktree, ["ls-remote", "--refs", "origin", `refs/heads/${base}`, `refs/heads/${branch}`], NETWORK).split("\n").filter(Boolean)
    .map(line => line.split("\t").reverse()));
  if ([base, own, defaultBranchName(read, { useConfigured: false })].includes(branch)) {
    throw new Error(`the cloud result branch ${branch} is the default or base branch; name a branch of its own`);
  }
  if (refs.has(`refs/heads/${branch}`) && (!saved || (saved.resultBranch ?? branch) !== branch)) {
    throw new Error(`branch ${branch} already exists on origin and this run did not create it; name a new branch`);
  }
  if (!refs.has(`refs/heads/${base}`)) throw new Error(`base branch ${base} is not on origin; ${GONE_BASE}`);
  const tip = fetchBase(worktree, base);
  const head = read("rev-parse", "HEAD");
  if (base !== own) return { baseBranch: base, baseCommit: tip };
  if (isAncestor(worktree, head, tip)) return { baseBranch: base, baseCommit: head };
  policyAdvisory({ code: "CLOUD_BASE_LOCAL_COMMITS", worktree, found: `this session has commits that ${base} on origin does not, so the cloud starts without them`,
    suggest: "push them to a branch and name it as the request's baseBranch when the job needs them" });
  return { baseBranch: base, baseCommit: tip };
}

/** Fetch one base branch into its tracking ref and return its commit. */
export function fetchBase(worktree, base) {
  const ref = `refs/remotes/origin/${base}`;
  git(worktree, ["fetch", "--quiet", "origin", `+refs/heads/${base}:${ref}`], NETWORK);
  return git(worktree, ["rev-parse", "--verify", `${ref}^{commit}`]);
}

/** The declared files of one job: repo-relative paths, folders or globs, normalized. */
export function declaredFiles(files) {
  if (!Array.isArray(files) || !files.length || files.some(file => typeof file !== "string" || !file.trim()
    || path.posix.isAbsolute(file.trim()) || /[\r\n,]/.test(file) || file.split("/").includes(".."))) {
    throw new Error("files must list the repo-relative paths, folders or globs this job changes");
  }
  return [...new Set(files.map(file => path.posix.normalize(file.trim()).replace(/\/$/, "")))];
}

/** Every declared entry of `mine` that may name the same file as an entry of `theirs`. */
export function overlappingFiles(mine, theirs) {
  return mine.filter(file => theirs.some(other => entriesOverlap(file, other)));
}

function entriesOverlap(left, right) {
  const within = (folder, file) => folder === "." || file === folder || file.startsWith(`${folder}/`);
  const [leftGlob, rightGlob] = [left, right].map(entry => GLOB.test(entry));
  if (!leftGlob && !rightGlob) return within(left, right) || within(right, left);
  // Everything before a glob's first special character is fixed, so two entries can only meet inside both fixed parts.
  const [a, b] = [left, right].map(entry => entry.slice(0, GLOB.test(entry) ? entry.search(GLOB) : entry.length));
  if (leftGlob && rightGlob) return a.startsWith(b) || b.startsWith(a);
  const [glob, fixed, entry] = leftGlob ? [left, a, right] : [right, b, left];
  if (within(entry, fixed.replace(/\/$/, ""))) return true;
  if (!entry.startsWith(fixed)) return false;
  // Only a name with an extension is surely a file. Anything else may be a folder that holds a match.
  if (!/[^/]\.[A-Za-z]\w*$/.test(entry)) return true;
  const visible = text => text.replace(/(^|\/)\./g, "$1_"); // A glob does not match a leading dot by itself.
  return path.posix.matchesGlob?.(visible(entry), visible(glob)) ?? true;
}
