import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { readGitInventory } from "./git-inventory.mjs";
import { knownProviderContracts, providerDataOr, sessionBinding } from "./provider.mjs";
import { git, readSessionRecord } from "./session-record.mjs";

const ARTIFACT_ROOT = /^\.[a-z0-9][a-z0-9._-]*\/$/;
const RESERVED_ROOTS = new Set([".git/", ".claude/", ".codex/", ".agents/"]);
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function validArtifactRoot(root) {
  return typeof root === "string" && ARTIFACT_ROOT.test(root) && !RESERVED_ROOTS.has(root);
}

/** Resolve the provider's in-worktree plan folder, or null for Git-private plans. */
export function localPlanPrefix(binding) {
  const root = providerDataOr(binding, "recipes", "artifactRoot", null);
  if (root === null) return null;
  if (!validArtifactRoot(root)) {
    throw new Error(`The provider's artifact root ${JSON.stringify(root)} is not one dot folder at the repository root.`);
  }
  return `${root}vibe-plans/`;
}

/** Old provider plan folders remain private even when the session no longer binds their provider. */
export function knownLocalPlanPrefixes(binding) {
  const prefixes = new Set();
  const bound = localPlanPrefix(binding);
  if (bound) prefixes.add(bound);
  let known = [];
  try { known = knownProviderContracts(); } catch { known = []; }
  for (const provider of known) {
    const root = provider.contract?.data?.recipes?.artifactRoot;
    if (validArtifactRoot(root)) prefixes.add(`${root}vibe-plans/`);
  }
  return [...prefixes];
}

/** The exact session's plan folder, optional request plan, and decision table. */
export function localPlanPaths(worktree, { requestId = null, binding = sessionBinding(worktree) } = {}) {
  if (requestId !== null && !REQUEST_ID.test(requestId)) throw new Error(`--request-id ${requestId} is not a request id.`);
  const slug = readSessionRecord(worktree)?.slug ?? path.basename(path.resolve(worktree));
  const prefix = localPlanPrefix(binding);
  const top = git(worktree, ["rev-parse", "--show-toplevel"]);
  const root = prefix ? path.join(top, path.dirname(prefix))
    : path.join(git(worktree, ["rev-parse", "--path-format=absolute", "--git-common-dir"]), "vibe", slug);
  const plans = prefix ? path.join(top, prefix) : path.join(root, "plans");
  return {
    root,
    plans,
    ...(requestId ? { plan: path.join(plans, `${requestId}.md`) } : {}),
    decisionTable: path.join(root, "decision-tables", `${slug}.md`),
    inWorktree: Boolean(prefix),
  };
}

/** Whether the index or HEAD holds `file` or a link above it; case is ignored, as a case-insensitive checkout does. */
function isTracked(top, file) {
  const wanted = file.toLowerCase();
  return readGitInventory(top, ["ls-files", "--with-tree=HEAD", "-z", "--", `:(icase,literal)${file.split("/")[0]}`])
    .split("\0").filter(Boolean).map((entry) => entry.toLowerCase())
    .some((entry) => wanted === entry || wanted.startsWith(`${entry}/`));
}

/**
 * The copy of `relative` in a provider's folder of the worktree, where a writer refused writes under the git directory
 * keeps it; null unless it is a regular file reached through no symlink that git does not track, since a pull request
 * could commit its own evidence.
 */
function worktreeCopy(worktree, relative, binding) {
  const top = realpathSync(git(worktree, ["rev-parse", "--show-toplevel"]));
  for (const prefix of knownLocalPlanPrefixes(binding)) {
    const name = path.posix.join(path.posix.dirname(prefix), relative);
    const file = path.join(top, name);
    try {
      if (lstatSync(file).isFile() && realpathSync(file) === file && !isTracked(top, name)) return file;
    } catch { /* A copy that is missing or cannot be checked does not count. */ }
  }
  return null;
}

/** The change log the gates read, and the git directory that holds the session's receipts whichever log that is. */
export function sessionChangeLog(worktree, binding = sessionBinding(worktree)) {
  const receiptDir = git(worktree, ["rev-parse", "--absolute-git-dir"]);
  return { file: worktreeCopy(worktree, "vibe-changes.md", binding) ?? path.join(receiptDir, "vibe-changes.md"), receiptDir };
}

/** The decision table the handoff gate reads. */
export function sessionDecisionTable(worktree, binding = sessionBinding(worktree)) {
  const { decisionTable, inWorktree } = localPlanPaths(worktree, { binding });
  if (inWorktree) return decisionTable;
  return worktreeCopy(worktree, `decision-tables/${path.basename(decisionTable)}`, binding) ?? decisionTable;
}

/**
 * Whether `relative` is a decision table vibe wrote in `worktree`: a regular file directly in the
 * `decision-tables/` of a known provider's folder, reached through no link, named after the session or a document its
 * record names, that holds a table. The worktree itself often binds no provider.
 */
export function isSessionDecisionTable(worktree, relative) {
  const [root, folder, name, ...deeper] = relative.split("/");
  if (deeper.length || folder !== "decision-tables" || !name?.endsWith(".md")) return false;
  const record = readSessionRecord(worktree);
  const names = [record?.slug ?? path.basename(path.resolve(worktree)), record?.ticket, record?.liveTicket, record?.livePlan,
    ...(record?.memberTickets ?? [])].filter(Boolean).map((own) => own.toLowerCase());
  if (!names.includes(name.slice(0, -3).toLowerCase())) return false;
  if (!knownLocalPlanPrefixes(sessionBinding(worktree)).some((prefix) => path.posix.dirname(prefix) === root)) return false;
  const file = path.join(realpathSync(worktree), relative);
  try { return lstatSync(file).isFile() && realpathSync(file) === file && decisionTableRows(readFileSync(file, "utf8")).length > 0; }
  catch { return false; }
}

/**
 * Each decision-table row includes its first cell, nearest heading, all enclosing headings and full line.
 * Callers filter: the copy rules keep DT, ROW and DEC ids, and an overflow
 * disposition never cites a Current Code row.
 */
export function decisionTableRows(text) {
  const headings = [];
  return String(text).split(/\r?\n/).flatMap((line) => {
    const heading = /^(#{1,6})[ \t]+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      while (headings.at(-1)?.level >= level) headings.pop();
      headings.push({ level, title: heading[2].trim() });
      return [];
    }
    const id = /^\|[ \t]*([^|\s]+)[ \t]*\|/.exec(line)?.[1];
    return id ? [{ id, section: headings.at(-1)?.title ?? "", sections: headings.map(({ title }) => title), text: line }] : [];
  });
}
