// Replay a cloud job's commits on the session branch, in order, with their messages, under the operator's identity.
// Every commit is built in a temporary index first, so a commit that does not apply leaves the worktree untouched.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { firstLine } from "./captured-json.mjs";
import { importAuthor, importedMessage } from "./cloud-identity.mjs";

const TIMEOUT_MS = 90 * 1000;

/** Commit `commits` (oldest first) onto the clean worktree's HEAD and return each pair of cloud and local commits. */
export function keepCommits(worktree, commits, operator) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "vibe-cloud-commits-"));
  const author = importAuthor(worktree, operator);
  const identity = { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_COMMITTER_NAME: author.name, GIT_COMMITTER_EMAIL: author.email };
  const index = { GIT_INDEX_FILE: path.join(directory, "index") };
  const run = (args, { input, variables = index } = {}) => {
    const result = spawnSync("git", ["-C", worktree, ...args], { input, env: Object.assign({}, process.env, identity, variables),
      timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
    if (result.status !== 0) throw new Error(firstLine(result.stderr?.toString() || result.error?.message) || `git ${args[0]} exited ${result.status}`);
    return result.stdout;
  };
  const read = (...args) => run(args).toString().trim();
  try {
    let tip = read("rev-parse", "HEAD");
    // commit-tree does not read this setting, and an unsigned commit would break a repository that requires signatures.
    const sign = read("config", "--type=bool", "--default=false", "--get", "commit.gpgsign") === "true" ? ["-S"] : [];
    read("read-tree", tip);
    const kept = [];
    for (const commit of commits) {
      const message = run(["show", "-s", "--no-show-signature", "--format=%B", commit]).toString();
      try {
        const patch = run(["diff-tree", "-p", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-commit-id", "--root", commit]);
        if (patch.length) run(["apply", "--cached", "--whitespace=nowarn", "-"], { input: patch });
      } catch (error) {
        throw new Error(`cloud commit ${commit.slice(0, 12)} (${firstLine(message)}) did not apply, so nothing was imported: ${error.message}`);
      }
      const date = read("show", "-s", "--no-show-signature", "--format=%ad", "--date=raw", commit);
      tip = run(["commit-tree", ...sign, read("write-tree"), "-p", tip, "-F", "-"],
        { input: `${importedMessage(message)}\n`, variables: { GIT_INDEX_FILE: index.GIT_INDEX_FILE, GIT_AUTHOR_DATE: `@${date}` } }).toString().trim();
      kept.push({ from: commit, to: tip });
    }
    // The real index and files move once, to the finished commits.
    run(["merge", "--quiet", "--ff-only", "--no-overwrite-ignore", "--no-verify-signatures", tip], { variables: {} });
    return kept;
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
