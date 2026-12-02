import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalHome } from "../../fleet-orchestrator/scripts/chat-binding.mjs";
import { git, readSessionRecord, sessionLiveTicket } from "./session-record.mjs";

function listDir(dir) {
  try { return readdirSync(dir); } catch { return []; }
}

/** Writer registrations from known fleet programs, with their program directory. */
export function fleetWriterRegistrations(env = process.env) {
  const programs = new Set();
  if (env.FLEET_HOME) {
    const dir = path.join(canonicalHome(env.FLEET_HOME), "programs");
    for (const name of listDir(dir)) programs.add(path.join(dir, name));
  }
  const bindings = path.join(env.HOME || os.homedir(), ".vibe-hook-scope", "fleet-binding");
  for (const name of listDir(bindings).filter((file) => file.endsWith(".json"))) {
    try {
      const binding = JSON.parse(readFileSync(path.join(bindings, name), "utf8"));
      if (typeof binding?.home === "string" && typeof binding.program === "string") {
        programs.add(path.join(canonicalHome(binding.home), "programs", binding.program));
      }
    } catch { /* A broken file is not a fleet binding. */ }
  }
  return [...programs].flatMap((program) => {
    try {
      const board = JSON.parse(readFileSync(path.join(program, "board.json"), "utf8"));
      return Object.values(board?.writers ?? {}).map((writer) => ({ program, writer }));
    } catch { return []; }
  });
}

/** Use a fleet's capture ledger only when exactly one program owns the checkout. */
export function fleetLedgerFor(worktree, env = process.env) {
  const programs = fleetProgramsFor(worktree, env);
  return programs.length === 1 ? path.join(programs[0], "captures") : null;
}

/** Every fleet program whose board registers the checkout. */
export function fleetProgramsFor(worktree, env = process.env) {
  let top;
  try { top = realpathSync(git(worktree, ["rev-parse", "--show-toplevel"])); } catch { return []; }
  const programs = new Set();
  for (const { program, writer } of fleetWriterRegistrations(env)) {
    try {
      if (realpathSync(writer.worktree) === top) programs.add(program);
    } catch { /* A missing or remote-only path does not own this checkout. */ }
  }
  return [...programs];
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

/** Return the ID and commit the capture guard recorded for the session ticket's completed main baseline. */
export function recordedMainBaseline(worktree) {
  if (!worktree) return null;
  const record = readSessionRecord(worktree);
  const ticket = record && sessionLiveTicket(record);
  if (!ticket) return null;
  const { captures } = mergedCaptureLedger([fleetLedgerFor(worktree), defaultLedgerDir(worktree)], ticket);
  const baseline = captures.find((entry) => entry.main === true && entry.status === "ok");
  return baseline ? { id: baseline.id, sha: baseline.sha } : null;
}
