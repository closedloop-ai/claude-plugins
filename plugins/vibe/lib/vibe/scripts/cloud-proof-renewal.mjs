// Renew an expired tooling proof by running the capability probe again at the same tooling commit.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { githubRepository } from "./github-remote.mjs";
import { CLOUD_CAPABILITIES_LANE } from "./cloud-check-command.mjs";
import { TOOL_REPO } from "./cloud-validation-host.mjs";
import { acquire, release } from "./e2e-lock.mjs";

const BRANCH = "refs/heads/";
const LOCK_POLL_MS = 250;

/** The probe checks out a branch, so only a proof recorded for one can be renewed. */
export const renewableTool = tool => tool.ref.startsWith(BRANCH);

/** A checkout per tooling commit, so an interrupted renewal finds its receipt again. It holds Git objects and no files. */
export function toolCheckout(home, tool, git, timeout) {
  const directory = path.join(home, ".codex", "vibe", "cloud", "tool-checkouts", tool.commit);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const run = (...args) => git(directory, args, { timeout });
  run("init", "--quiet");
  try { if (run("rev-parse", "--verify", "HEAD") === tool.commit) return directory; } catch { /* A new or interrupted checkout has no HEAD. */ }
  run("config", "remote.origin.url", TOOL_REPO);
  run("fetch", "--no-tags", "--quiet", "origin", tool.ref);
  run("merge-base", "--is-ancestor", tool.commit, "FETCH_HEAD");
  run("update-ref", "--no-deref", "HEAD", tool.commit);
  return directory;
}

/**
 * One caller probes while the others wait for its result, so each rereads the proof under the lock. `validate` runs
 * the probe as an ordinary request: it takes a slot, and its launch and poll both end at `deadline`.
 */
export async function renewToolProof({ lock, tool, environmentId, model, deadline, now, signal, expired, checkout, validate }) {
  const owner = { pid: process.pid, token: randomUUID(), purpose: "cloud-proof-renewal" };
  const locked = await acquire(lock, owner, { waitSeconds: Math.max(0, deadline - now()) / 1000, pollMs: LOCK_POLL_MS, signal });
  if (!locked.acquired) {
    throw new Error(`CLOUD_PROOF_RENEWAL_BUSY: process ${locked.holder?.pid ?? "(unknown)"} was still renewing the capability proof when this request's time ran out. Retry the same request`);
  }
  try {
    if (!expired()) return;
    await validate({ provider: "claude", repository: githubRepository(TOOL_REPO), branch: tool.ref.slice(BRANCH.length), commit: tool.commit,
      model, worktree: checkout(), claudeEnvironment: environmentId, lanes: [{ name: CLOUD_CAPABILITIES_LANE }] }, deadline);
  } finally { release(lock, owner); }
}
