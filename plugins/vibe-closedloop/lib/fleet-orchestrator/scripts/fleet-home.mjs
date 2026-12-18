#!/usr/bin/env node
// One fleet home holds everything an orchestrator chat reuses, and keeps one
// program's state away from the next. A new chat once inherited only part of
// a program: the resume log and lessons ledger lived outside the work dir,
// Codex writers started without fleet.sh kept their state in other
// directories, and Claude pane workers and the watcher lock died or stayed
// with the old chat.
//
// Layout (codex-fleet-monitor/scripts/work-dir.mjs resolves it for every script):
//   <fleetHome>/config.env, standing-rulings.md, lessons.md               reused by every program
//   <fleetHome>/context-guard.json                                        compaction limits for vibe's context hooks
//   <fleetHome>/current                                                   the program of a chat with none bound
//   <fleetHome>/programs/<slug>/                                          that program's state
//
// Usage: fleet-home.mjs start <slug> --shape no-writer|one-writer|fleet [--questions-desk <address>] [--home <fleetHome>]
//        fleet-home.mjs shape no-writer|one-writer|fleet [--home <fleetHome>]
//        fleet-home.mjs questions-desk <address> [--home <fleetHome>]
//        fleet-home.mjs close [--home <fleetHome>]
//        fleet-home.mjs resume [<slug> [--takeover]] [--home <fleetHome>]
//        fleet-home.mjs check [--home <fleetHome or program dir>]
//        fleet-home.mjs migrate --from <flat work dir> --program <slug> [--home <fleetHome, default --from>] [--dry-run]
//        fleet-home.mjs handoff --successor <SendMessage name> --mesh <id> [--peer <name>]... [--cron <id>]... [--notes <file>]
//        fleet-home.mjs handoff --told <recipient> --via sendmessage|mesh | --cron-deleted <id> | --stop-watcher | --check
//        fleet-home.mjs launcher [--install] [--bin <dir, default ~/.local/bin>] [--home <fleetHome>]
//        fleet-home.mjs prune-bindings [<confirmed ended chat id> ...]
//
// Each orchestrator chat is bound to its own program (chat-binding.mjs):
// `start`, `resume` and `migrate` bind the chat that runs them, and
// every vibe hook and script in that chat resolves that program with no
// environment variable. --home defaults to FLEET_HOME (an explicit override),
// else the chat's bound home, else ~/fleet-orchestrator. `current` is the
// program of anything with no binding (a chat from before bindings, a
// terminal, a worker given the home path); a chat with no binding gets it only
// while no other chat holds it, so with one orchestrator nothing changes.
// `start` creates programs/<slug>/ and binds this chat to it; it refuses while
// this chat's own program is open (with no chat id, while another program is
// current), so a new program never reads an older one's state, and it makes
// the program current only when the home has none. `close` unbinds the chat
// and clears `current` when it named that program. `resume <slug>` binds this
// chat to that program; one another chat holds is refused (`HELD`, naming
// that chat and when it bound) unless --takeover, which prints `TAKEOVER <chat>`.
// Every program records its shape in
// program.json (SKILL.md, "Programs with one writer or none"): `no-writer`
// (the orchestrator researches or designs with nobody writing code),
// `one-writer` (one writer and one PR) or `fleet` (several writers). Two
// audited sessions ran the skill as one person with no workers and as one
// writer on one PR, with no guidance for either. `shape` changes it when the
// program grows; board.mjs refuses a writer the shape does not allow.
// `resume` prints what a new chat reads, in order: the reusable files, then
// `ACTIVE <slug>` and the program's files (or `UNBOUND` with how to bind when
// the home's current program belongs to another chat), `RELAUNCH <writer> <prompt>` for
// each Claude writer on the board (its newest prompts/<writer>-*.md) and
// `WATCHER-LIVE <pid>` while another chat's watcher holds the lock; or
// `NO-ACTIVE-PROGRAM`. After `ACTIVE` it prints `SHAPE <shape>: <what
// applies>` (or `SHAPE-UNSET`) and the program's plugin version line from
// plugin-version.json: `PLUGIN-VERSION-UNCHECKED` when the check never ran,
// `PLUGIN-VERSION-UNANSWERED` while an outdated plugin has no recorded
// choice, else the last result. Every new chat runs the check again.
// `resume` also writes the default context-guard.json when the home has none
// (vibe's compaction hooks; the operator's 2026-11-09 ruling).
// `start` and `resume`, run in a Claude Code or Codex chat, schedule the program's recurring worker check
// themselves (worker-check-schedule.mjs: a vibe-owned background loop, every 15 minutes by default) and print
// `WORKER-CHECK-SCHEDULED <pid>` or `WORKER-CHECK-LIVE <pid>`; the reading list prints
// `WORKER-CHECK-MISSING(<why>)` while its heartbeat is missing or older than two intervals,
// and `WORKER-CHECK-FAILING(<reason>)` while its last pass failed.
// `check` prints, and records a warning for, state outside the home or the program:
// `FLAT <name>` (program state at the home's top), `OUTSIDE <link> -> <target>`
// (a symlink in the home resolving outside it), `CONFIG <key>` (a per-program
// key in the home's config.env), `SHARED-REMOTE` (REMOTE_STATE_DIR without
// REMOTE_FLEET_HOME, shared by every program), `UNMANAGED <where> <name>` (a
// sessions.txt session with no state file fleet.sh wrote) and
// `UNMANAGED-STATE <file>` (Codex thread state outside sessions/), and
// `PENDING-REMOTE remote <name>` (prepared ownership needing recover-marker).
// Given a
// flat work dir it prints `FLAT-LAYOUT`. board.mjs status prints the same lines.
// `migrate` turns a flat work dir into a home (fleet-migrate.mjs); it refuses
// while a watcher holds the lock and, in the dry run and the real run, on any
// collision. rulings.md moves with the program: copy its standing rulings into
// standing-rulings.md.
// `launcher` prints, or installs as `fleet-claude`, the command that starts
// Claude Code with the compaction window context-guard.json sets, so nobody
// has to know CLAUDE_CODE_AUTO_COMPACT_WINDOW.

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { capturedJson } from "../../vibe/scripts/captured-json.mjs";
import { PER_PROGRAM_KEYS, parseConfig, resolveWorkDir } from "../../codex-fleet-monitor/scripts/work-dir.mjs";
import { bindChat, bindingInHome, canonicalHome, canonicalProgram, chatBinding, chatHome, commandChat, currentProgram, programChats, programFor, pruneChatBindings, refuseHeld, unbindChat, unboundLine } from "./chat-binding.mjs";
import { completeHandoff, HANDOVER_FILE, handoffProblems, recordCronDeleted, recordTold, startHandoff, stopRecordedWatcher, stopWatcher } from "./fleet-handoff.mjs";
import { migrate } from "./fleet-migrate.mjs";
import { skillFreshnessProblem } from "./skill-freshness.mjs";
import { scheduleWorkerCheck, workerCheckHeartbeat } from "./worker-check-schedule.mjs";
import { vibeScriptPath } from "../../../shared/vibe-install.mjs";
import { COMPACT_WINDOW_RANGE } from "../../../skills/vibe/scripts/session-context.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { regularJson, writeAtomic } from "../../vibe/scripts/owned-state.mjs";
import { policyAdvisory } from "../../vibe/scripts/policy-advisory.mjs";

import { missingRunFiles, RESEARCH_INDEX, RUN_LEDGER } from "./run-ledger.mjs";

export const REUSABLE = ["config.env", "standing-rulings.md", "lessons.md", "handover.md", "context-guard.json", "current", "programs"];
const PROGRAM_DIRS = ["sessions", "prompts", "requests", "findings", "evidence"];
const PROGRAM_FILES = ["resume-log.md", "rulings.md", "attention.md", RUN_LEDGER, RESEARCH_INDEX];
/** The program files a new chat's reading list rereads, in reading order. */
export const PROGRAM_READING = Object.freeze(["rulings.md", "attention.md", "resume-log.md", "board.md", RUN_LEDGER, RESEARCH_INDEX]);
export const Shape = Object.freeze({ NoWriter: "no-writer", OneWriter: "one-writer", Fleet: "fleet" });
const SHAPE_NOTES = Object.freeze({
  [Shape.NoWriter]: "nobody writes code; the resume log, rulings, research and evidence rules apply, the board, watcher, slots, QA and merge sections do not",
  [Shape.OneWriter]: "one writer, one PR; everything for that PR applies, the multi-writer board messaging, merge order, version-file and runtime-move rules do not",
  [Shape.Fleet]: "several writers; every section applies",
});
const PLUGIN_VERSION_SCRIPT = "skills/vibe/scripts/plugin-version.mjs";
export const FLEET_HOME_SCRIPT = "skills/fleet-orchestrator/scripts/fleet-home.mjs";

/** The fleet home of `chat` (default: the harness conversation running this command): FLEET_HOME, its bound home, else ~/fleet-orchestrator. */
export function defaultHome(env = process.env, chat = commandChat(env)) {
  return chatHome(chat, env);
}

/** `{ home, program, dir }` for the program `chat` resolves in `home`; throws the bind instruction when it has none. */
export function chatProgramDir(home, chat, env = process.env) {
  const resolved = programFor(home, chat, env);
  if (resolved.program) return { home: path.resolve(home), program: resolved.program, dir: path.join(path.resolve(home), "programs", resolved.program) };
  if (resolved.current) throw new Error(unboundLine(path.resolve(home), resolved, env));
  return resolveWorkDir(home, { env, chat });
}

/** Problems that put state outside the home or the program, as printable lines. */
export function homeProblems(dir) {
  const resolved = resolveWorkDir(dir);
  if (!resolved.home) return [`FLAT-LAYOUT ${resolved.dir}: migrate it into a fleet home with fleet-home.mjs migrate --from <dir> --program <slug>`];
  const problems = [];
  for (const name of readdirSync(resolved.home)) {
    if (!REUSABLE.includes(name) && !name.startsWith(".")) problems.push(`FLAT ${name}: program state belongs in programs/${resolved.program}/`);
  }
  problems.push(...outsideLinks(resolved.home, resolved.home));
  const homeConfig = readConfigFile(path.join(resolved.home, "config.env"));
  for (const key of PER_PROGRAM_KEYS) {
    if (homeConfig[key] !== undefined && !(key.startsWith("REMOTE_") && !homeConfig.REMOTE_FLEET_HOME)) {
      problems.push(`CONFIG ${key}: derived per program; remove it from config.env`);
    }
  }
  const config = { ...homeConfig, ...readConfigFile(path.join(resolved.dir, "config.env")) };
  if (config.REMOTE_STATE_DIR && !config.REMOTE_FLEET_HOME) {
    problems.push("SHARED-REMOTE REMOTE_STATE_DIR is shared by every program: set REMOTE_FLEET_HOME to the fleet home on REMOTE_HOST");
  }
  problems.push(...pendingRemoteMarkers(resolved.dir), ...unmanagedSessions(resolved.dir), ...unmanagedState(resolved.home), ...unmanagedState(resolved.dir));
  return problems;
}

function readConfigFile(file) {
  return existsSync(file) ? parseConfig(readFileSync(file, "utf8")) : {};
}

function outsideLinks(dir, home, depth = 0) {
  const problems = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      const target = path.resolve(dir, readlinkSync(file));
      if (target !== home && !target.startsWith(`${home}${path.sep}`)) problems.push(`OUTSIDE ${path.relative(home, file)} -> ${target}`);
    } else if (entry.isDirectory() && depth < 3 && !entry.name.startsWith(".")) {
      problems.push(...outsideLinks(file, home, depth + 1));
    }
  }
  return problems;
}

function unmanagedSessions(programDir) {
  const file = path.join(programDir, "sessions.txt");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").map((line) => line.trim().split(/\s+/)).filter((fields) => ["local", "remote"].includes(fields[0]) && fields[1])
    .filter(([where, name, threadId]) => threadId || (!existsSync(path.join(programDir, "sessions", where === "local" ? `${name}.json` : `${name}.remote.json`))
      && !(where === "remote" && (existsSync(path.join(programDir, "sessions", `${name}.remote.pending.json`))
        || existsSync(path.join(programDir, "sessions", `${name}.remote.pending`))))))
    .map(([where, name]) => `UNMANAGED ${where} ${name}: not started through fleet.sh; start its next turn with fleet.sh so its state lives in sessions/`);
}

/** Surface every prepared remote turn, even before sessions.txt names it, for exact recovery. */
function pendingRemoteMarkers(programDir) {
  const sessions = path.join(programDir, "sessions");
  if (!existsSync(sessions)) return [];
  return readdirSync(sessions).flatMap((name) => {
    if (name.endsWith(".remote.pending.json")) {
      const writer = name.slice(0, -".remote.pending.json".length);
      return [`PENDING-REMOTE remote ${writer}: recover with fleet.sh <orchDir> remote session recover-marker ${writer}`];
    }
    if (name.endsWith(".remote.pending")) {
      const writer = name.slice(0, -".remote.pending".length);
      return [`PENDING-REMOTE-LEGACY remote ${writer}: preserve and audit this older prepared owner before another turn`];
    }
    return [];
  });
}

function unmanagedState(dir) {
  return readdirSync(dir).filter((name) => name.endsWith(".json")).filter((name) => {
    try {
      return typeof JSON.parse(readFileSync(path.join(dir, name), "utf8")).threadId === "string";
    } catch {
      return false;
    }
  }).map((name) => `UNMANAGED-STATE ${path.join(dir, name)}: Codex thread state outside sessions/; start sessions with fleet.sh`);
}

/** The reading list a new chat follows; `chat` (default: this command's) picks its program in a home that runs several. */
export function resumeLines(home, { env = process.env, chat = commandChat(env), fleetops = false } = {}) {
  const lines = ["config.env", "standing-rulings.md", "lessons.md"].filter((name) => existsSync(path.join(home, name)))
    .map((name) => `READ ${path.join(home, name)}`);
  lines.push(...contextGuardLines(home));
  let resolved = { program: null };
  try {
    resolved = chatProgramDir(home, chat, env);
  } catch (error) {
    if (String(error?.message).startsWith("UNBOUND")) return [...lines, error.message, ...programLines(home, env)];
  }
  if (!resolved.program) return [...lines, `NO-ACTIVE-PROGRAM: start one with fleet-home.mjs start <slug>; it reads no earlier program's state`];
  lines.push(`ACTIVE ${resolved.program} ${resolved.dir}`, shapeLine(resolved.dir), ...deskLines(resolved.dir), pluginVersionLine(resolved.dir));
  const workerCheck = workerCheckHeartbeat(resolved.dir);
  if (!workerCheck.ok) lines.push(workerCheck.line);
  if (fleetops) lines.push(...fleetopsLines(resolved.dir, env, chat));
  // Each chat writes its own program's handover (fleet-handoff.mjs); the home's shared one is read only while a program has none.
  const handover = [path.join(resolved.dir, HANDOVER_FILE), path.join(home, HANDOVER_FILE)].find((file) => existsSync(file));
  if (handover) lines.push(`READ ${handover}`);
  if (existsSync(path.join(resolved.dir, "handoff.json"))) {
    const missing = handoffProblems(resolved.dir);
    if (missing.length > 0) lines.push(`HANDOFF-INCOMPLETE: the previous chat has not finished its handoff; fleet-home.mjs handoff --check lists ${missing.length} item(s)`);
  }
  for (const name of PROGRAM_READING) {
    if (existsSync(path.join(resolved.dir, name))) lines.push(`READ ${path.join(resolved.dir, name)}`);
  }
  lines.push(...missingRunFiles(resolved.dir, handover), ...relaunchLines(resolved.dir));
  const pid = Number(readOr(path.join(resolved.dir, "watch.lock", "pid"), "").trim());
  if (pid > 1 && alive(pid)) lines.push(`WATCHER-LIVE ${pid}: the previous chat still watches; stop its watcher there, then arm yours`);
  return lines;
}

/** `PROGRAM <slug> chat <id>|unbound` for each program in `home`, for a chat choosing one to bind. */
function programLines(home, env) {
  const programs = path.join(home, "programs");
  if (!existsSync(programs)) return [];
  return readdirSync(programs, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort().map((slug) => {
    const chats = programChats(home, slug, env);
    return `PROGRAM ${slug} ${chats.length > 0 ? `chat ${chats.join(",")}` : "unbound"}`;
  });
}

function relaunchLines(programDir) {
  const board = jsonOrNull(path.join(programDir, "board.json"));
  if (!board) return [];
  const prompts = existsSync(path.join(programDir, "prompts")) ? readdirSync(path.join(programDir, "prompts")).sort() : [];
  return Object.entries(board.writers ?? {}).filter(([, row]) => row.runtime === "claude").map(([name]) => {
    const prompt = prompts.filter((file) => file.startsWith(`${name}-`)).at(-1);
    return prompt ? `RELAUNCH ${name} ${path.join(programDir, "prompts", prompt)}` : `RELAUNCH ${name} (no saved prompt in prompts/)`;
  });
}

function readOr(file, fallback) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return fallback;
  }
}

/** Read optional program records without turning unreadable records into startup failures. */
function jsonOrNull(file) {
  try { return JSON.parse(readOr(file, "null")); } catch { return null; }
}

/** Find a recorded fleetops teammate in the program's ledger or its Claude team. */
function standingFleetops(dir, env, chat) {
  const named = (name) => typeof name === "string" && /(?:^|:)fleetops$/.test(name);
  const helpers = jsonOrNull(path.join(dir, "helpers.json"));
  if (Object.entries(helpers ?? {}).some(([name, row]) => row?.startedAt && !row.stoppedAt && (named(name) || named(row.kind)))) return true;
  const board = jsonOrNull(path.join(dir, "board.json"));
  if (Object.entries(board?.writers ?? {}).some(([name, row]) => named(name) && row && !row.retiredAt && String(row.status ?? "").trim().toUpperCase() !== "DONE")) return true;
  const assignment = readOr(path.join(dir, "fleetops", "assignment.md"), "");
  const team = /^- CLAUDE_CUTOFF:.*? \| ([\w-][\w.-]*) \|/m.exec(assignment)?.[1];
  const teams = path.join(env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), ".claude"), "teams");
  if (!team && !chat) return false;
  try {
    return (team ? [team] : readdirSync(teams)).some((name) => {
      const record = jsonOrNull(path.join(teams, name, "config.json"));
      return (name === team || record?.leadSessionId === chat) && Array.isArray(record?.members)
        && record.members.some((member) => named(member?.name) || named(member?.agentType));
    });
  } catch { return false; }
}

/** Print adoption commands on explicit start/resume. Loading the generated agents is the operator's step. */
function fleetopsLines(dir, env, chat) {
  const fleetops = path.join(dir, "fleetops");
  let installed = false;
  try { installed = statSync(fleetops).isDirectory(); } catch { /* Report missing or inaccessible fleetops. */ }
  const lastCycle = Date.parse(jsonOrNull(path.join(fleetops, "state", "heartbeat.json"))?.last_cycle_at);
  const missing = !installed ? "no fleetops directory" : !Number.isFinite(lastCycle) ? "no heartbeat"
    : Date.now() - lastCycle > 5 * 60_000 ? "stale heartbeat" : null;
  const launchDir = path.join(env.HOME || os.homedir(), "Library", "LaunchAgents");
  const setup = vibeScriptPath("skills/fleetops/scripts/fleetops-setup.py");
  let agents;
  if (existsSync(launchDir)) {
    try {
      agents = capturedJson(execFileSync("python3", [setup, "inspect-launchagents", fleetops, launchDir],
        { env, encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] }));
    } catch { /* Setup advice still works if LaunchAgents cannot be inspected. */ }
  }
  const lines = [];
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  const prefix = agents?.prefix ?? `com.vibe.fleetops.${path.basename(dir)}`;
  const command = `python3 ${quote(setup)} launchagents ${quote(fleetops)} --label-prefix ${quote(prefix)}`;
  const install = `${command} --out ${quote(launchDir)}`;
  if (missing) {
    const template = quote(vibeScriptPath("skills/fleetops/templates/assignment.md"));
    const monitor = quote(vibeScriptPath("skills/fleetops/scripts/fleetops-monitor.py"));
    const assignment = quote(path.join(fleetops, "assignment.md"));
    lines.push(`FLEETOPS-MISSING(${missing}): run mkdir -p ${quote(fleetops)} && cp -n ${template} ${assignment}; fill in ${assignment}, then run python3 ${monitor} ${quote(fleetops)} --dry-run --show, ${command}, and ${install}. Give the printed launchctl commands to the operator.`);
  }
  const legacy = agents?.legacy ?? [];
  if (standingFleetops(dir, env, chat)) legacy.push("standing fleetops teammate");
  if (legacy.length) lines.push(`FLEETOPS-LEGACY(${legacy.join(", ")}): write the program's agents with ${install}, have the operator reload them, then retire any standing teammate once the monitor is healthy.`);
  return lines;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** The shape a program dir recorded, or null for one started before shapes. */
export function programShape(programDir) {
  try {
    const shape = JSON.parse(readFileSync(path.join(programDir, "program.json"), "utf8")).shape;
    return Object.values(Shape).includes(shape) ? shape : null;
  } catch {
    return null;
  }
}

/** Records a program's shape. */
export function setShape(programDir, shape) {
  requireShape(shape);
  updateProgram(programDir, { shape });
}

function updateProgram(dir, update) {
  const file = path.join(dir, "program.json");
  const program = existsSync(file) ? regularJson(file) : {};
  writeAtomic(file, { ...program, ...update });
}

const DESK_ADDRESS = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/;

/** The address recorded by the program holder, independent of conversation history. */
export function questionsDesk(dir) {
  try {
    const desk = regularJson(path.join(dir, "program.json")).questionsDesk;
    return typeof desk === "string" && DESK_ADDRESS.test(desk) ? desk : null;
  } catch { return null; }
}

export function deskLines(dir) {
  const desk = questionsDesk(dir);
  return desk ? [`QUESTIONS-DESK ${desk}`] : [];
}

function requireShape(shape) {
  if (!Object.values(Shape).includes(shape)) throw new Error(`--shape must be one of ${Object.values(Shape).join(", ")}: decide whether anyone writes code, one writer, or several`);
}

function shapeLine(programDir) {
  const shape = programShape(programDir);
  return shape ? `SHAPE ${shape}: ${SHAPE_NOTES[shape]}` : `SHAPE-UNSET: record it with fleet-home.mjs shape ${Object.values(Shape).join("|")}`;
}

function pluginVersionLine(programDir) {
  const file = path.join(programDir, "plugin-version.json");
  const check = `node ${vibeScriptPath(PLUGIN_VERSION_SCRIPT)} check --state ${file}`;
  let record;
  try {
    record = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return `PLUGIN-VERSION-UNCHECKED: run \`${check}\` before starting any worker`;
  }
  if (record.status === "outdated" && !record.choice) {
    return `PLUGIN-VERSION-UNANSWERED ${record.versions}: ask the operator to update now or proceed knowing an outdated plugin could give worse results, and record it with plugin-version.mjs choose --state ${file}`;
  }
  const freshness = skillFreshnessProblem(record);
  if (freshness) return `PLUGIN-SKILL-STALE: ${freshness}`;
  return `PLUGIN-VERSION ${record.status}${record.choice ? ` ${record.choice.choice}` : ""} at ${record.checkedAt}: run \`${check}\` in every chat; in the same chat it keeps the recorded answer`;
}

/**
 * Creates programs/<slug>/ with its shape and binds `chat` to it: `{ dir, takenFrom }`. Refuses while the
 * program the chat resolves is open (its own, or `current` while no other chat holds it; with no chat,
 * `current`), as before bindings. The program becomes current only when the home has none.
 */
export function startProgram(home, slug, shape, { env = process.env, chat = commandChat(env), takeover = false, onTakeover } = {}) {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(slug)) throw new Error(`invalid program slug ${slug}`);
  requireShape(shape);
  slug = canonicalProgram(home, slug);
  const current = currentProgram(home);
  const open = chat ? programFor(home, chat, env).program : current;
  if (open && open !== slug) {
    const unbound = chat && !boundProgram(home, chat, env) ? `; if another chat runs ${open}, have it run fleet-home.mjs resume there so it is bound, then start ${slug} here` : "";
    throw new Error(`ACTIVE ${open}: close it with fleet-home.mjs close before starting ${slug}${unbound}`);
  }
  if (chat) refuseHeld(chat, home, slug, env, { takeover });
  const dir = path.join(home, "programs", slug);
  for (const sub of PROGRAM_DIRS) mkdirSync(path.join(dir, sub), { recursive: true });
  for (const name of PROGRAM_FILES) if (!existsSync(path.join(dir, name))) writeFileSync(path.join(dir, name), "");
  setShape(dir, shape);
  if (!current || current === slug) writeFileSync(path.join(home, "current"), `${slug}\n`);
  return { dir, takenFrom: bindChat(chat, home, slug, env, { takeover, onTakeover }) };
}

/** The program `chat` is bound to in `home` when its dir still exists, else null. */
function boundProgram(home, chat, env) {
  const binding = chatBinding(chat, env);
  return bindingInHome(binding, home) && existsSync(path.join(home, "programs", binding.program)) ? canonicalProgram(home, binding.program) : null;
}

/** Unbinds `chat` from its program in `home` and clears `current` when it named that program; returns a line. */
export function closeProgram(home, { env = process.env, chat = commandChat(env) } = {}) {
  const own = boundProgram(home, chat, env);
  const current = currentProgram(home);
  if (own) unbindChat(chat, env);
  const others = current ? programChats(home, current, env).filter((other) => other !== chat) : [];
  const clear = own ? current === own : current !== null && others.length === 0;
  if (clear) unlinkSync(path.join(home, "current"));
  if (!own && others.length > 0) return `this chat has no program in ${home}; ${current} belongs to another chat (${others.join(", ")}) and stays current`;
  if (own && current && !clear) return `closed ${own} for this chat; ${current} stays current in ${home}`;
  const closed = own ?? (clear ? current : null);
  return closed ? `closed ${closed} in ${home}` : `no active program in ${home}`;
}

/** Close a bounded program after its handoff or terminal PR has been independently reconciled. */
function closeSettledProgram(home, chat, env) {
  const { dir } = chatProgramDir(home, chat, env);
  if (![Shape.OneWriter, Shape.NoWriter].includes(programShape(dir))) throw new Error("Settled closure needs a one-writer or no-writer program");
  const handoff = completeHandoff(dir, new Date(), chat);
  const boardFile = path.join(dir, "board.json");
  const writers = existsSync(boardFile) ? Object.values(JSON.parse(readFileSync(boardFile, "utf8")).writers ?? {}) : [];
  if (!handoff && writers.some(row => !row.retiredAt && !(row.repo && row.pr))) throw new Error("A current writer has no PR or completed handoff");
  const prs = writers.filter((row) => !row.retiredAt && row.repo && row.pr).map((row) => [row.repo, String(row.pr)]);
  const files = ["prs.txt", "terminal-prs.txt"].map(name => path.join(dir, name)).filter(file => existsSync(file));
  for (const line of files.flatMap(file => readFileSync(file, "utf8").split(/\r?\n/))) {
    const [repo, number] = line.trim().split(/\s+/);
    if (/^[\w.-]+\/[\w.-]+$/.test(repo) && /^\d+$/.test(number) && !prs.some(([r, n]) => r === repo && n === number)) prs.push([repo, number]);
  }
  const states = [];
  for (const [repo, number] of prs) {
    const state = execFileSync("gh", ["pr", "view", number, "-R", repo, "--json", "state", "--jq", ".state"], { encoding: "utf8", timeout: 15_000 }).trim();
    if (!["MERGED", "CLOSED", ...(handoff ? ["OPEN"] : [])].includes(state)) throw new Error(`PR ${repo}#${number} is not reconciled for closure`);
    states.push(`${repo}#${number} ${state.toLowerCase()}`);
  }
  if (!handoff && !states.length) throw new Error("No completed handoff or terminal PR is recorded");
  // A completed handoff has already reconciled its outgoing watcher; any new watcher belongs to the successor.
  if (!handoff) stopRecordedWatcher(dir, new Date().toISOString());
  closeProgram(home, { env, chat });
  return `${states.join(", ") || "Handoff complete, no PR"}; this session can be closed`;
}

/** Binds `chat` to `slug` in `home` for `resume <slug>`; returns the TAKEOVER and BOUND lines. Another chat's program needs `takeover`. */
function resumeProgram(home, slug, chat, env, takeover, onTakeover) {
  if (!existsSync(path.join(home, "programs", slug))) throw new Error(`no program ${slug} in ${home}: start it with fleet-home.mjs start ${slug} --shape no-writer|one-writer|fleet`);
  slug = canonicalProgram(home, slug);
  const taken = chat ? bindChat(chat, home, slug, env, { takeover, onTakeover }) : [];
  if (!currentProgram(home)) writeFileSync(path.join(home, "current"), `${slug}\n`);
  if (!chat) return [`NO-CHAT: this command runs outside Claude Code and Codex, so no chat is bound; ${slug} resolves only as current or through its program dir`];
  return [...taken.map((other) => `TAKEOVER ${other}: that chat ran ${slug}; if it is still open, stop it there so only this chat writes the program`), `BOUND ${slug} ${chat}`];
}

/** The compaction limits file, read by vibe's PostToolUse and PreCompact hooks on every call. */
const CONTEXT_GUARD_FILE = "context-guard.json";
const CONTEXT_GUARD_DEFAULTS = Object.freeze({ enabled: true, compactWindowTokens: 300_000, flushAtPercent: 85 });

/** The limits: the defaults overlaid by `<home>/context-guard.json`; throws on a malformed file. */
export function contextGuardConfig(home) {
  const file = path.join(home, CONTEXT_GUARD_FILE);
  const raw = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("not a JSON object");
  const config = { ...CONTEXT_GUARD_DEFAULTS, ...raw };
  if (typeof config.enabled !== "boolean") throw new Error("enabled must be true or false");
  const [min, max] = COMPACT_WINDOW_RANGE;
  if (!Number.isInteger(config.compactWindowTokens) || config.compactWindowTokens < min || config.compactWindowTokens > max) {
    throw new Error(`compactWindowTokens must be a whole number from ${min} to ${max}`);
  }
  if (typeof config.flushAtPercent !== "number" || !(config.flushAtPercent > 0 && config.flushAtPercent < 100)) {
    throw new Error("flushAtPercent must be a number between 0 and 100");
  }
  return { ...config, file };
}

/** Writes the default context-guard.json into `home` when it has none, so the operator has a file to edit. */
function seedContextGuardConfig(home) {
  const file = path.join(home, CONTEXT_GUARD_FILE);
  if (existsSync(file)) return;
  const seed = {
    _comment: "Edit freely; vibe rereads this on every call. compactWindowTokens is the CLAUDE_CODE_AUTO_COMPACT_WINDOW a fleet-orchestrator chat should be launched with. At flushAtPercent of that window the chat is told to bring its program state files current before Claude Code compacts it.",
    ...CONTEXT_GUARD_DEFAULTS,
  };
  writeFileSync(file, `${JSON.stringify(seed, null, 2)}\n`, { flag: "wx" });
}

/** Seeds context-guard.json for `resume`; a failed write is reported, never a reason to drop the reading list. */
function seedLines(home) {
  if (!existsSync(home)) return [];
  try {
    seedContextGuardConfig(home);
    return [];
  } catch (error) {
    if (error?.code === "EEXIST") return [];
    const reason = error instanceof Error ? error.message : String(error);
    return [`CONTEXT-GUARD-UNSEEDED ${path.join(home, CONTEXT_GUARD_FILE)}: ${reason}; the guard runs on its defaults`];
  }
}

function contextGuardLines(home) {
  try {
    contextGuardConfig(home);
    return [];
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return [`CONTEXT-GUARD-INVALID ${path.join(home, CONTEXT_GUARD_FILE)}: ${reason}; the context guard stays silent until it is fixed`];
  }
}

const LAUNCHER_NAME = "fleet-claude";
const LAUNCHER_MARK = "# Written by vibe fleet-home.mjs launcher (ISS-14028).";

/** The machine-wide launcher uses the default home unless the launch explicitly sets FLEET_HOME. */
export function launcherScript() {
  const [min, max] = COMPACT_WINDOW_RANGE;
  const fallback = CONTEXT_GUARD_DEFAULTS.compactWindowTokens;
  const read = `try{const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).compactWindowTokens;process.stdout.write(String(Number.isInteger(v)&&v>=${min}&&v<=${max}?v:${fallback}))}catch{process.stdout.write("${fallback}")}`;
  return [
    "#!/bin/sh",
    LAUNCHER_MARK,
    "# Starts Claude Code for a fleet-orchestrator chat with CLAUDE_CODE_AUTO_COMPACT_WINDOW, which Claude Code",
    "# reads only at launch, set to compactWindowTokens in the fleet home's context-guard.json",
    "# (FLEET_HOME, else ~/fleet-orchestrator). A window already set in the environment wins.",
    "# Every argument goes to claude: fleet-claude, fleet-claude --resume <id>.",
    'home="${FLEET_HOME:-$HOME/fleet-orchestrator}"',
    `window=$(node -e '${read}' "$home/context-guard.json" 2>/dev/null) || window=${fallback}`,
    'CLAUDE_CODE_AUTO_COMPACT_WINDOW="${CLAUDE_CODE_AUTO_COMPACT_WINDOW:-${window:-' + fallback + '}}" exec claude "$@"',
    "",
  ].join("\n");
}

/** `launcher`: the launch command, or (--install) writes `fleet-claude` into `bin`; refuses a file it did not write. */
export function launcherLines(home, { install = false, bin, env = process.env } = {}) {
  const window = (() => {
    try {
      return contextGuardConfig(home).compactWindowTokens;
    } catch {
      return CONTEXT_GUARD_DEFAULTS.compactWindowTokens;
    }
  })();
  const dir = path.resolve(bin ?? path.join(env.HOME || os.homedir(), ".local", "bin"));
  const file = path.join(dir, LAUNCHER_NAME);
  if (!install) {
    return [
      `LAUNCH CLAUDE_CODE_AUTO_COMPACT_WINDOW=${window} claude`,
      `INSTALL node ${vibeScriptPath(FLEET_HOME_SCRIPT)} launcher --install puts it in ${file}; start every orchestrator chat with ${LAUNCHER_NAME} (any claude arguments pass through)`,
    ];
  }
  if (existsSync(file) && !readOr(file, "").includes(LAUNCHER_MARK)) throw new Error(`${file} exists and was not written by fleet-home.mjs launcher: move it aside or pass --bin <dir>`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, launcherScript(), { mode: 0o755 });
  chmodSync(file, 0o755);
  const onPath = String(env.PATH ?? "").split(path.delimiter).some((entry) => entry && path.resolve(entry) === dir);
  return [`INSTALLED ${file}: start every orchestrator chat with ${LAUNCHER_NAME} (any claude arguments pass through)`,
    ...(onPath ? [] : [`NOT-ON-PATH ${dir}: add it to PATH, or run ${file} by its full path`])];
}

/** The worker-check schedule line for the program `chat` runs in `home`; none outside a chat, which runs no orchestrator. */
function scheduleLines(home, chat, env, spawnLoop) {
  if (!chat) return [];
  let dir;
  try {
    ({ dir } = chatProgramDir(home, chat, env));
  } catch {
    return [];
  }
  return existsSync(dir) ? [scheduleWorkerCheck(dir, { env, ...(spawnLoop ? { spawnLoop } : {}) })] : [];
}

/** The command line; `spawnLoop` replaces the worker check's detached start (tests); `onTakeover` records an explicit takeover. */
export function main(argv, env = process.env, { spawnLoop, onTakeover = recordProgramTakeover } = {}) {
  const [command, ...rest] = argv;
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
    home: { type: "string" }, from: { type: "string" }, program: { type: "string" }, shape: { type: "string" }, "dry-run": { type: "boolean" }, settled: { type: "boolean" },
    install: { type: "boolean" }, bin: { type: "string" }, takeover: { type: "boolean" },
    successor: { type: "string" }, mesh: { type: "string" }, peer: { type: "string", multiple: true }, cron: { type: "string", multiple: true },
    notes: { type: "string" }, told: { type: "string" }, via: { type: "string" }, "cron-deleted": { type: "string" },
    "questions-desk": { type: "string" },
    "stop-watcher": { type: "boolean" }, check: { type: "boolean" },
  } });
  const chat = commandChat(env);
  const home = values.home ? path.resolve(values.home) : defaultHome(env, chat);
  const print = (lines) => process.stdout.write(lines.map((line) => `${line}\n`).join(""));
  if (command === "start") {
    if (!positionals[0]) throw new Error("Usage: fleet-home.mjs start <slug> --shape no-writer|one-writer|fleet [--home <fleetHome>]");
    const desk = values["questions-desk"];
    if (desk !== undefined && !DESK_ADDRESS.test(desk)) throw new Error("--questions-desk needs a teammate name or address");
    const { dir, takenFrom } = startProgram(home, positionals[0], values.shape, { env, chat, takeover: values.takeover, onTakeover });
    if (desk) updateProgram(dir, { questionsDesk: desk });
    print([`started ${dir}`, shapeLine(dir), ...deskLines(dir), ...takenFrom.map((other) => `TAKEOVER ${other}: that chat ran ${positionals[0]}; if it is still open, stop it there`),
      ...(chat ? [`BOUND ${positionals[0]} ${chat}`] : []), ...fleetopsLines(dir, env, chat), ...scheduleLines(home, chat, env, spawnLoop)]);
    return 0;
  }
  if (command === "shape") {
    const dir = chatProgramDir(home, chat, env).dir;
    setShape(dir, positionals[0]);
    print([shapeLine(dir)]);
    return 0;
  }
  if (command === "questions-desk") {
    const [address] = positionals;
    if (positionals.length !== 1 || !DESK_ADDRESS.test(address)) {
      throw new Error("Usage: fleet-home.mjs questions-desk <teammate address>");
    }
    const { dir, program } = chatProgramDir(home, chat, env);
    if (!chat || !program || chatBinding(chat, env)?.program !== program) {
      throw new Error("Bind this orchestrator chat to the program before setting its questions desk");
    }
    updateProgram(dir, { questionsDesk: address });
    print(deskLines(dir));
    return 0;
  }
  if (command === "close") {
    print([values.settled ? closeSettledProgram(home, chat, env) : closeProgram(home, { env, chat })]);
    return 0;
  }
  if (command === "resume") {
    const seeded = seedLines(home);
    const bound = positionals[0] ? resumeProgram(home, positionals[0], chat, env, values.takeover, onTakeover) : bindCurrent(home, chat, env);
    print([...seeded, ...bound, ...resumeLines(home, { env, chat, fleetops: true }), ...scheduleLines(home, chat, env, spawnLoop)]);
    return 0;
  }
  if (command === "check") {
    let dir = home;
    try {
      if (existsSync(path.join(home, "programs"))) dir = chatProgramDir(home, chat, env).dir;
    } catch (error) {
      if (String(error?.message).startsWith("UNBOUND")) {
        print([error.message]);
        return 1;
      }
    }
    const problems = homeProblems(dir);
    print(problems.length > 0 ? problems : [`fleet-home: ok ${resolveWorkDir(dir, { env, chat }).dir}`]);
    if (problems.length > 0) policyAdvisory({ code: "FLEET_HOME_PROBLEMS", directory: dir === home ? undefined : dir,
      found: `fleet-home check found ${problems.length} problem(s) in ${dir}`, suggest: "fix each printed line, then run fleet-home.mjs check again" });
    return 0;
  }
  if (command === "migrate") {
    if (!values.from || !values.program) throw new Error("Usage: fleet-home.mjs migrate --from <flat work dir> --program <slug> [--home <fleetHome>] [--dry-run]");
    const fromDir = path.resolve(values.from);
    const pid = Number(readOr(path.join(fromDir, "watch.lock", "pid"), "").trim());
    if (pid > 1 && alive(pid)) throw new Error(`WATCHER-LIVE ${pid}: stop the watcher for ${fromDir} first`);
    const { lines, refused } = migrate(fromDir, values.home ? home : fromDir, values.program, {
      dryRun: values["dry-run"], reusable: REUSABLE, skip: ["programs", "current"], programDirs: PROGRAM_DIRS, chat, takeover: values.takeover, onTakeover, env,
    });
    print(lines);
    return refused ? 1 : 0;
  }
  if (command === "handoff") return handoffCommand(chatProgramDir(home, chat, env).dir, values, print, chat);
  if (command === "launcher") {
    print(launcherLines(home, { install: values.install, bin: values.bin, env }));
    return 0;
  }
  if (command === "prune-bindings") {
    print([JSON.stringify(pruneChatBindings(positionals, env, { automatic: true }))]);
    return 0;
  }
  throw new Error("Usage: fleet-home.mjs start|shape|close|resume|check|migrate|handoff|launcher|prune-bindings ...");
}

/** `handoff`: start it (--successor), record one send, cron or watcher stop, or --check; prints what is still missing. */
function handoffCommand(dir, values, print, outgoingChat) {
  if (values.successor || values.mesh) {
    startHandoff(dir, { outgoingChat, successor: values.successor, mesh: values.mesh, peers: values.peer ?? [], crons: values.cron ?? [],
      notes: values.notes ? readFileSync(values.notes, "utf8") : "" });
    print([`WROTE ${path.join(dir, HANDOVER_FILE)}`]);
  }
  if (values.told) recordTold(dir, values.told, values.via);
  if (values["cron-deleted"]) recordCronDeleted(dir, values["cron-deleted"]);
  if (values["stop-watcher"]) print([stopWatcher(dir).line]);
  const problems = handoffProblems(dir);
  if (problems.length === 0) completeHandoff(dir);
  print(problems.length > 0 ? problems : ["HANDOFF-COMPLETE"]);
  if (values.check && problems.length > 0) policyAdvisory({ code: "HANDOFF_INCOMPLETE", directory: dir,
    found: `the handoff has ${problems.length} item(s) left`, suggest: "finish each printed item, then run fleet-home.mjs handoff --check again" });
  return 0;
}

/** For a plain `resume`: binds `chat` to the home's current program when no other chat holds it. */
function bindCurrent(home, chat, env) {
  if (!chat || !existsSync(path.join(home, "programs"))) return [];
  const resolved = programFor(home, chat, env);
  if (resolved.source !== "current") return [];
  bindChat(chat, home, resolved.program, env);
  return [`BOUND ${resolved.program} ${chat}`];
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}

/** Records an explicit program takeover in the fleet home (orchestrator ruling 2026-12-11: ownership check, recorded takeover). */
function recordProgramTakeover({ home, program, holders }) {
  policyAdvisory({ code: "PROGRAM_TAKEOVER", directory: home, found: `${program} was taken over from ${holders}`,
    suggest: "the earlier chat is told it has no program" });
}
