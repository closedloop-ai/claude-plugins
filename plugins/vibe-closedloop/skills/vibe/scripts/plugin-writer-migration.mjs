import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { capturedJson, firstLine } from "../../../lib/vibe/scripts/captured-json.mjs";
import { isVibePlugin } from "../../../shared/plugin-roots.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";

const { Harness } = await vibeCore("lib/vibe/scripts/harness-identity.mjs");
const { compareVersions, readJson } = await vibeCore("lib/vibe/scripts/startup-record.mjs");

export const CLI_TIMEOUT_MS = 30_000;
export const StrandedMigration = Object.freeze({ Migrated: "migrated", OnResume: "on-resume", Failed: "failed" });
const VIBE_BRANCH = "vibe/";

/**
 * Vibe sessions in the remembered checkout whose persistent writer is bound to a vibe
 * release older than `latest`. An update removes that release from the plugin cache, which strands the
 * writer until it is migrated. Never throws: an unreadable checkout or record lists nothing.
 */
export function writersBoundBefore(latest, home = os.homedir()) {
  const repo = readJson(path.join(home, ".codex", "vibe", "config.json"))?.repo;
  if (typeof repo !== "string" || !existsSync(repo)) {
    return [];
  }
  const sessions = [];
  for (const entry of vibeWorktrees(repo)) {
    const ledger = readLedger(entry.worktree);
    const agentRoot = ledger?.binding?.agentRoot;
    if (typeof agentRoot !== "string" || !isVibePlugin(path.basename(path.dirname(agentRoot)))) {
      continue;
    }
    const recordedVersion = path.basename(agentRoot);
    if (compareVersions(recordedVersion, latest) !== -1) {
      continue;
    }
    sessions.push({
      slug: entry.branch.slice(VIBE_BRANCH.length), worktree: entry.worktree, runtime: ledger.runtime,
      workerId: ledger.workerId, digest: ledger.binding.digest, agentRoot, recordedVersion,
      running: Boolean(ledger.active?.lease), blocked: ledger.active?.status === "BLOCKED",
    });
  }
  return sessions.sort((a, b) => a.slug.localeCompare(b.slug));
}

/**
 * Migrates each stranded writer it can with the updated release's own `writer-state.mjs migrate`, found
 * beside the recorded release in the same plugin cache; the rest migrate when their session resumes
 * (vibe quality loop, "Recorded definition migration"). Never throws.
 */
export function migrateStrandedWriters(sessions, afterVersion) {
  return sessions.map((session) => {
    const named = { slug: session.slug, worktree: session.worktree, runtime: session.runtime,
      recordedVersion: session.recordedVersion, blocked: session.blocked };
    const onResume = (reason) => ({ ...named, migration: StrandedMigration.OnResume, reason });
    if (session.running) {
      return onResume("a writer turn is still running");
    }
    if (session.runtime !== Harness.Claude) {
      return onResume("a Codex writer needs the new held writer its session starts");
    }
    const agentRoot = path.join(path.dirname(session.agentRoot), afterVersion ?? "");
    const command = path.join(agentRoot, "skills", "vibe", "scripts", "dist", "writer-state.mjs");
    if (!afterVersion || !existsSync(command)) {
      return onResume(`vibe ${afterVersion ?? "(unknown)"} is not beside ${session.recordedVersion} in the plugin cache`);
    }
    try {
      const output = execFileSync(process.execPath, [command, "migrate"], {
        input: JSON.stringify({ worktree: session.worktree, runtime: session.runtime, agentRoot, agentName: "vibe-change-worker",
          previousWorkerId: session.workerId, previousDigest: session.digest }),
        encoding: "utf8", timeout: CLI_TIMEOUT_MS, stdio: ["pipe", "pipe", "pipe"],
      });
      return { ...named, migration: StrandedMigration.Migrated, workerId: capturedJson(output).workerId };
    } catch (error) {
      const reason = firstLine(error.stderr) || error.message;
      // The recorded release is still installed, so its writer still runs until it is removed.
      return reason.includes("present and matching") ? onResume(reason) : { ...named, migration: StrandedMigration.Failed, reason };
    }
  });
}

function vibeWorktrees(repo) {
  let porcelain;
  try {
    porcelain = execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], { encoding: "utf8", timeout: CLI_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return [];
  }
  const entries = [];
  let current = null;
  for (const line of porcelain.split("\n")) {
    if (line.startsWith("worktree ")) {
      current = { worktree: line.slice("worktree ".length), branch: null };
      entries.push(current);
    } else if (current && line.startsWith("branch refs/heads/")) {
      current.branch = line.slice("branch refs/heads/".length);
    }
  }
  return entries.filter((entry) => entry.branch?.startsWith(VIBE_BRANCH) && existsSync(entry.worktree));
}

function readLedger(worktree) {
  try {
    const gitDir = execFileSync("git", ["-C", worktree, "rev-parse", "--absolute-git-dir"], { encoding: "utf8", timeout: CLI_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return readJson(path.join(gitDir, "vibe-writer.json"));
  } catch {
    return null;
  }
}
