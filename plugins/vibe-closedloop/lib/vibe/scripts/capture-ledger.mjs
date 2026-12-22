import { evidenceFingerprint, readEvidence } from "../../handoff/scripts/handoff-evidence.mjs";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { fleetWriterRegistrations, worktreePrograms } from "../../fleet-orchestrator/scripts/chat-binding.mjs";
import { git, readSessionRecord, sessionLiveTicket } from "./session-record.mjs";

export { fleetWriterRegistrations, worktreePrograms as fleetProgramsFor };

/** Use a fleet's capture ledger only when exactly one program owns the checkout. */
export function fleetLedgerFor(worktree, env = process.env) {
  const programs = worktreePrograms(worktree, env);
  return programs.length === 1 ? path.join(programs[0], "captures") : null;
}

/** Fallback for captures made directly in this clone. */
export function defaultLedgerDir(worktree) {
  return path.resolve(worktree, git(worktree, ["rev-parse", "--git-common-dir"]), "vibe-captures");
}

/** Read an existing capture-guard ledger. Missing files represent an empty history. */
export function readCaptureLedger(dir, ticket) {
  if (typeof ticket !== "string" || !ticket || /[/\\\0]/.test(ticket) || ticket === "." || ticket === "..") {
    throw new Error("invalid capture ledger ticket");
  }
  const file = path.join(dir, `${ticket}.json`);
  let stat;
  try { stat = lstatSync(file); }
  catch (error) {
    if (error.code === "ENOENT") return { version: 1, ticket, captures: [] };
    throw error;
  }
  if (!stat.isFile()) throw new Error("invalid capture ledger");
  const ledger = JSON.parse(readFileSync(file, "utf8"));
  if (ledger?.version !== 1 || ledger.ticket !== ticket || !Array.isArray(ledger.captures)) throw new Error("invalid capture ledger");
  return ledger;
}

/** Read ledger copies in priority order, keeping the first entry for each capture ID. */
export function mergedCaptureLedger(dirs, ticket) {
  const entries = new Map();
  for (const dir of new Set(dirs.filter(Boolean))) {
    for (const entry of readCaptureLedger(dir, ticket).captures) {
      if (!entries.has(entry.id)) entries.set(entry.id, entry);
    }
  }
  return { version: 1, ticket, captures: [...entries.values()] };
}

/** Successful main captures in ledger priority order, including entries predating runtime labels. */
export function completedMainCaptures(ledger) {
  return ledger.captures.filter((entry) => entry.main === true && entry.status === "ok");
}

/** Read every completed main capture belonging to this worktree's session ticket. */
export function recordedMainBaselines(worktree) {
  if (!worktree) return [];
  const record = readSessionRecord(worktree);
  const ticket = record && sessionLiveTicket(record);
  if (!ticket) return [];
  return completedMainCaptures(mergedCaptureLedger([fleetLedgerFor(worktree), defaultLedgerDir(worktree)], ticket));
}

/** Preserve the original first-baseline projection for callers expecting one ID and SHA. */
export function recordedMainBaseline(worktree) {
  const [first] = recordedMainBaselines(worktree);
  return first ? { id: first.id, sha: first.sha } : null;
}

/** Runtime names shared by capture specs, screenshot evidence and findings rounds. */
export function isCaptureRuntime(value) {
  return ["web", "electron", "storybook"].includes(value);
}

/** Resolve runtime from the capture producer's evidence, paired with the screenshot bytes. */
export function capturedRuntime(png, target) {
  try {
    const { runtime, sha256 } = JSON.parse(readEvidence(png + ".runtime.json", undefined, 64 * 1024).text);
    if (!isCaptureRuntime(runtime)
        || evidenceFingerprint(png, 64 * 1024 * 1024).sha256 !== sha256) {
      throw new Error("runtime record does not identify this screenshot");
    }
    return { runtime, witnessed: true };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  // Some repository capture tools keep a named capture.json instead of the viewport probe's sidecar.
  const file = path.join(path.dirname(png), "capture.json");
  let text;
  try { ({ text } = readEvidence(file, undefined, 64 * 1024)); }
  catch (error) {
    if (error.code === "ENOENT") return { runtime: target.startsWith("/") ? "web" : "storybook", witnessed: false };
    throw error;
  }
  const record = JSON.parse(text);
  const runtime = record.surface === "desktop" ? "electron" : record.surface === "web" ? "web" : null;
  if (!runtime || !Number.isFinite(Date.parse(record.capturedAt))
      || typeof record.screenshot !== "string" || path.resolve(path.dirname(file), record.screenshot) !== path.resolve(png)) {
    throw new Error("runtime record does not identify this screenshot");
  }
  return { runtime, witnessed: true };
}
