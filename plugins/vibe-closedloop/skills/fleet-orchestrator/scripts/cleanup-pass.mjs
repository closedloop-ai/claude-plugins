// The worktree and Docker cleanup the recurring worker-check loop runs on every configured host (operator
// ruling 2026-12-02: "we need something in vibe that pushes the orchestrator to handle this cleanup automatically so
// a user doesn't have to remind you"). Each pass runs `fleet.sh <orchDir> <host> cleanup`, the bounded owned sweep, on
// this host and, when REMOTE_HOST is set, on the second one, and writes what it removed and kept, each with its reason,
// to events/worktree-cleanup.md. The file changes only when that list does, so a kept tree is announced once, not
// every pass. A failed host is one line in the same file; it never fails the worker check.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { vibeCore } from "../../../shared/vibe-core.mjs";

const { readConfig, resolveWorkDir } = await vibeCore("lib/codex-fleet-monitor/scripts/work-dir.mjs");

export const CLEANUP_EVENT = path.join("events", "worktree-cleanup.md");
const STATE = "cleanup-pass.json";
const HOST_TIMEOUT_MS = 120_000;
const FLEET_SCRIPT = fileURLToPath(new URL("./fleet.sh", import.meta.url));

/** Runs `fleet.sh <orchDir> <host> cleanup` and returns `{ status, stdout, stderr }`. */
export function fleetCleanup(orchDir, host) {
  const result = spawnSync("bash", [FLEET_SCRIPT, orchDir, host, "cleanup"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: HOST_TIMEOUT_MS, maxBuffer: 1024 * 1024 });
  return { status: result.error ? null : result.status, stdout: result.stdout ?? "", stderr: result.error ? result.error.message : (result.stderr ?? "") };
}

/** One cleanup pass over every configured host of `orchDir`. Returns `{ removed, kept }`, each a list of lines. */
export function runCleanupPass(orchDir, { run = fleetCleanup } = {}) {
  const removed = [];
  const kept = [];
  if (!existsSync(path.join(orchDir, "board.json"))) return { removed, kept };
  let hosts = ["local"];
  try {
    const config = readConfig(resolveWorkDir(orchDir));
    if (config.REMOTE_HOST && config.REMOTE_STATE_DIR) hosts = ["local", "remote"];
  } catch (error) {
    kept.push(`remote: CLEANUP-FAILED config.env could not be read (${oneLine(error)})`);
  }
  for (const host of hosts) {
    let outcome;
    try { outcome = run(orchDir, host); } catch (error) { outcome = { status: null, stdout: "", stderr: oneLine(error) }; }
    const report = lastJson(outcome.stdout);
    if (outcome.status !== 0 || !report) {
      kept.push(`${host}: CLEANUP-FAILED ${oneLine(outcome.stderr) || `exit ${outcome.status}`}`);
      continue;
    }
    for (const worktree of report.removed ?? []) {
      const reason = report.removedReasons?.[worktree];
      removed.push(`${host}: REMOVED ${worktree}${reason ? `: ${reason}` : ""}`);
    }
    for (const line of report.leftover ?? []) kept.push(`${host}: ${line}`);
  }
  writeReport(orchDir, removed, kept);
  return { removed, kept };
}

/** The event file: this pass's removals (or the last ones announced) and every kept tree; unchanged text is not rewritten. */
function writeReport(orchDir, removed, kept) {
  const stateFile = path.join(orchDir, STATE);
  let announced = [];
  try { announced = JSON.parse(readFileSync(stateFile, "utf8")).removed ?? []; } catch { /* First pass. */ }
  const shown = removed.length ? removed : announced;
  if (removed.length) writeText(stateFile, `${JSON.stringify({ removed })}\n`);
  const event = path.join(orchDir, CLEANUP_EVENT);
  if (!shown.length && !kept.length) {
    rmSync(event, { force: true });
    return;
  }
  // Sorted, because each sweep starts its bounded visit where the last one stopped.
  const lines = [...[...shown].sort(), ...[...kept].sort()].map((line) => `- ${line}`);
  const text = ["# Worktree cleanup", "", "The recurring cleanup sweep removed and kept these; a kept tree stays until its reason clears.", "",
    ...lines, ""].join("\n");
  mkdirSync(path.dirname(event), { recursive: true });
  if (!existsSync(event) || readFileSync(event, "utf8") !== text) writeText(event, text);
}

function writeText(file, text) {
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}

/** The last line of `text` that parses as a JSON object, or null. */
function lastJson(text) {
  for (const line of String(text).trim().split("\n").reverse()) {
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    } catch { /* Not the report line. */ }
  }
  return null;
}

const oneLine = (value) => String(value instanceof Error ? value.message : value).replace(/\s+/g, " ").trim().slice(0, 300);
