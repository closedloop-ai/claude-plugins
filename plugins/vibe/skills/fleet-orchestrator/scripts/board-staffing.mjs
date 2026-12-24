import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readConfig, resolveWorkDir } from "../../../lib/codex-fleet-monitor/scripts/work-dir.mjs";
import { read as readHelpers } from "../../../lib/fleet-orchestrator/scripts/helpers.mjs";
import { processStartStatus } from "../../../shared/process-identity.mjs";
import { abandonedWriter, remoteWriterRead } from "./writer-retirement.mjs";

const LIVENESS = "skills/codex-fleet-monitor/scripts/liveness.mjs";
const LOCAL_LIVENESS = fileURLToPath(new URL(`../../../${LIVENESS}`, import.meta.url));
const ACTIVE = new Set(["inProgress", "running", "in_progress"]);
const IDLE = new Set(["completed", "interrupted", "failed", "canceled", "cancelled", "none"]);
const writerName = name => /^[\w.-]+$/.test(name) && ![".", ".."].includes(name);

function sessionProbe(stateDir, script, name, checkout) {
  const fs = require("node:fs"), path = require("node:path"), cp = require("node:child_process");
  let state;
  try { state = JSON.parse(fs.readFileSync(path.join(stateDir, name + ".json"), "utf8")); }
  catch { return "unknown"; }
  if (state.cwd !== checkout || !state.threadId) return "unknown";
  if (state.ended) return "absent";
  const output = cp.execFileSync(process.execPath, [script, stateDir, name + "=" + state.threadId], { encoding: "utf8", timeout: 20_000 });
  return output.split("\n").find(line => line.startsWith(name + " ")) ?? "unknown";
}

function observeSession(dir, name, row, config, silentHosts) {
  if (row.retiredAt || row.status?.toUpperCase() === "DONE" || abandonedWriter(dir, name, row)) return "absent";
  if (!writerName(name) || !path.isAbsolute(row.worktree ?? "") || row.where === "cloud") return "unknown";
  let output;
  const source = `console.log((${sessionProbe})(...process.argv.slice(1)));`;
  try {
    if (row.where === "remote") {
      const stateDir = config.REMOTE_STATE_DIR;
      if (!stateDir || silentHosts.has(config.REMOTE_HOST)) return "unknown";
      const script = path.join(stateDir, ".fleet-orchestrator.current", "plugins/vibe", LIVENESS);
      output = remoteWriterRead(config.REMOTE_HOST, ["node", "-e", source, stateDir, script, name, row.worktree], 25_000);
    } else {
      output = execFileSync(process.execPath, ["-e", source, config.LOCAL_STATE_DIR ?? path.join(dir, "sessions"),
        LOCAL_LIVENESS, name, row.worktree], { encoding: "utf8", timeout: 25_000 });
    }
  } catch (error) {
    // ssh exits 255 when the host never answered; every other writer there would wait out the same limit.
    if (row.where === "remote" && (error.status === 255 || error.code === "ETIMEDOUT")) silentHosts.add(config.REMOTE_HOST);
    return "unknown";
  }
  const lines = output.trim().split("\n");
  if (lines.at(-1) === "absent") return "absent";
  const [, status, , flag] = (lines.find(line => line.startsWith(name + " ")) ?? "").split(" ");
  if (flag === "READFAIL" || !status) return "unknown";
  if (ACTIVE.has(status)) return "busy";
  return IDLE.has(status) ? "idle" : "unknown";
}

function folderNames(dir) {
  try { return readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
}

function queuedJobs(dir, row, name) {
  const base = path.join(dir, ".fleet-slot-runs");
  for (const id of folderNames(base)) {
    const run = path.join(base, id);
    let owner;
    try { owner = JSON.parse(readFileSync(path.join(run, "owner.json"), "utf8")); }
    catch (error) { if (error.code === "ENOENT") return "unknown"; throw error; }
    if (owner.label?.split(/\s+/)[0] !== name) continue;
    const state = processStartStatus(owner.pid, owner.identity);
    if (state !== "dead") return state === "live" ? "busy" : "unknown";
  }
  for (const entry of Object.values(readHelpers(dir))) {
    if (entry.worktree !== row.worktree || !entry.startedAt || entry.stoppedAt || entry.finalizedAt || entry.abandonedAt) continue;
    return "busy";
  }
  return "idle";
}

/** Observe staffing once per program, matching claims by exact repository and scoped ticket slug. */
export function observeStaffing(dir, board, tickets, { readSession = observeSession, holders = [], remoteHolders = [] } = {}) {
  const byTicket = new Map();
  const diagnostics = [];
  let idle = false;
  let siblingUnknown = false;
  const silentHosts = new Set();
  const { home } = resolveWorkDir(dir);
  function scan(program, data, localProgram) {
    const config = readConfig(resolveWorkDir(program));
    const claims = new Map();
    function claim(name, repo, slugs) {
      if (!name || !slugs?.length) return;
      for (const ticket of tickets) {
        if (!slugs.includes(ticket.slug) || (repo && ticket.repo !== repo.toLowerCase())) continue;
        const key = `${ticket.repo}#${ticket.id}`;
        const owners = claims.get(name) ?? [];
        owners.push({ key, exact: Boolean(repo) });
        claims.set(name, owners);
      }
    }
    for (const [name, row] of Object.entries(data.writers ?? {})) claim(name, row.repo, row.tickets);
    for (const unit of Object.values(data.units ?? {})) if (!unit.closed) claim(unit.writer, unit.repo ?? data.writers?.[unit.writer]?.repo, unit.tickets);
    const names = localProgram ? new Set([...Object.keys(data.writers ?? {}), ...claims.keys()]) : claims.keys();
    for (const name of names) {
      const row = data.writers?.[name];
      const state = row ? readSession(program, name, row, config, silentHosts) : "absent";
      if (state === "unknown") diagnostics.push(`WRITER-STAFFING-UNKNOWN ${name}`);
      if (localProgram && state === "idle") {
        const related = [...holders, ...remoteHolders].some(holder => holder.owner?.split(/\s+/)[0] === name || holder.cwd === row.worktree);
        let jobs = "unknown";
        // The remote slot export gives the current holders; an incomplete sample cannot establish idleness.
        if (row.where !== "remote" || remoteHolders.length) {
          try { jobs = queuedJobs(program, row, name); } catch { /* Unknown jobs cannot prove capacity. */ }
        }
        if (!related && jobs === "idle") idle = true;
        if (!related && jobs === "unknown") diagnostics.push(`WRITER-CAPACITY-UNKNOWN ${name}`);
      }
      for (const { key, exact } of claims.get(name) ?? []) {
        if (state === "absent") continue;
        const old = byTicket.get(key);
        if (old !== "staffed") byTicket.set(key, exact && state !== "unknown" ? "staffed" : "unknown");
      }
    }
  }
  scan(dir, board, true);
  if (home) {
    try {
      const programs = path.join(home, "programs");
      for (const sibling of folderNames(programs)) {
        const other = path.join(programs, sibling);
        if (other === dir) continue;
        try { scan(other, JSON.parse(readFileSync(path.join(other, "board.json"), "utf8")), false); }
        catch (error) {
          if (error.code === "ENOENT") continue;
          siblingUnknown = true;
        }
      }
    } catch { siblingUnknown = true; }
  }
  if (siblingUnknown) diagnostics.push("PROGRAM-STAFFING-UNKNOWN could not read sibling ownership");
  return { idle, diagnostics, ticket: ticket => byTicket.get(`${ticket.repo}#${ticket.id}`) ?? (siblingUnknown ? "unknown" : "unstaffed") };
}
