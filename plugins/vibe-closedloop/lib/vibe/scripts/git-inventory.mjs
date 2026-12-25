import { execFileSync, spawnSync } from "node:child_process";
import { gitOwner } from "./git-owner.mjs";

const INVENTORY_COMMANDS = new Set(["ls-tree", "ls-files"]);
const MAX_INVENTORY_BYTES = 128 * 1024 * 1024;
const DEFAULT_INVENTORY_TIMEOUT_MS = 30_000;

function executeInventory(command, args, { encoding, timeoutMs, maxBuffer }) {
  return execFileSync(command, args, {
    encoding, timeout: timeoutMs, maxBuffer, stdio: ["ignore", "pipe", "pipe"], ...gitOwner(),
  });
}

/**
 * Read a Git tree or index inventory without the default child-process buffer limit.
 * Keep the original record framing. Status-aware callers can adapt their existing runner.
 */
export function readGitInventory(worktree, args, {
  encoding = "utf8",
  timeout = DEFAULT_INVENTORY_TIMEOUT_MS,
  maxBuffer = MAX_INVENTORY_BYTES,
  run = executeInventory,
} = {}) {
  if (typeof worktree !== "string" || worktree.length === 0 || !Array.isArray(args)
    || !INVENTORY_COMMANDS.has(args[0]) || args.some((arg) => typeof arg !== "string")) {
    throw new Error("a worktree and Git inventory command are required");
  }
  return run("git", ["-C", worktree, ...args], { encoding, timeoutMs: timeout, maxBuffer: Math.max(maxBuffer, MAX_INVENTORY_BYTES) });
}

/** `{ path, oldPath }` entries from `git diff --name-status -z` fields; a rename or copy names both paths. */
export function parseNameStatus(fields) {
  const entries = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    if (status.startsWith("R") || status.startsWith("C")) {
      entries.push({ oldPath: fields[index], path: fields[index + 1] });
      index += 2;
    } else {
      entries.push({ path: fields[index++], oldPath: null });
    }
  }
  return entries;
}

const COMMIT = /^[a-f0-9]{40}$/i;

/** Whether commit `ancestor` is an ancestor of `descendant` in `cwd`'s repository; a commit this clone lacks is not. */
export function isAncestor(cwd, ancestor, descendant, { timeoutMs = 20_000 } = {}) {
  if (!COMMIT.test(ancestor ?? "") || !COMMIT.test(descendant ?? "")) return false;
  const result = spawnSync("git", ["-C", cwd, "merge-base", "--is-ancestor", ancestor, descendant], { stdio: "ignore", timeout: timeoutMs });
  if (result.error) throw result.error;
  return result.status === 0;
}
