// Which fleet program an orchestrator chat runs. A fleet home once
// had one `current` program, and every vibe hook and script resolved that home
// from FLEET_HOME at launch, so a second orchestrator chat on the same machine
// read and wrote the first chat's program unless it was launched with the
// variable (operator, 2026-11-11: "I know you're not expecting people to have
// to know to add those env variables before launching claude").
//
// `fleet-home.mjs start` and `resume` bind the chat that runs them: one file
// per chat under ~/.vibe-hook-scope/fleet-binding/, naming the home and the
// program, so a hook or script in that chat finds its program with no
// environment variable, even in a second home. A program has at most one
// chat. Binding a program another chat holds is refused, naming that chat and
// when it bound, unless the caller passes takeover (the hand-over to a new
// chat after the old one finished; orchestrator, 2026-11-11: an accidental
// resume must not steal a live chat's program). Each program has one claim
// file under fleet-binding/claims/, and a bind runs its check and writes
// (claim, binding, the claim it leaves, the chats it takes over) under that
// program's lock file, created exclusively, so of two chats claiming one
// program at the same moment exactly one wins and the other gets HELD. A lock
// whose owning process has exited is reclaimed. A claim whose holder has since
// bound another program is stale and is replaced. A resumable chat keeps its binding
// after its holders exit, but yields the claim to a new chat. A chat taken over keeps a
// note under fleet-binding/taken/, so its scripts given the home path are
// refused (TAKEN-OVER) instead of resolving `current`. The chat is the harness
// conversation (harness-identity.mjs for a command; a hook passes its event's
// session_id, the same id). Only that one id is recorded: when both harness
// ids are set, the other one was inherited from another conversation.
//
// Resolution (programFor): FLEET_HOME names the home when set; else the
// chat's binding; else ~/fleet-orchestrator. In that home the chat's own
// program wins; else `current` when no other chat holds it, the
// single-orchestrator behavior from before bindings; else no program.

import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { processStartStatus, readProcessStart } from "../../../shared/process-identity.mjs";
import { harnessActor } from "../../vibe/scripts/harness-identity.mjs";

const CHAT = /^[A-Za-z0-9_.:-]{1,128}$/;
const BINDING_DIR = path.join(".vibe-hook-scope", "fleet-binding");
const HOME_ID_FILE = ".fleet-binding-id";
const HOME_ID = /^(?:[a-f\d]{16}|[a-f\d]{32})$/;
const MAX_BINDING_BYTES = 4096;
const STALE_TRANSCRIPT_MS = 60 * 60 * 1000;
const LOCK_WAIT_MS = 5000;
const LOCK_RETRY_MS = 10;
// A bind holds its lock for a few file writes; an unreadable lock this old was left by a process that died mid-write.
const LOCK_STALE_MS = 30_000;
// Each reclaimer that dies holding a tombstone adds one link to the chain; past this many the lock stays BUSY.
const MAX_RECLAIM_CHAIN = 16;

/** The chat a command runs in (CLAUDE_CODE_SESSION_ID or CODEX_THREAD_ID), or null outside a harness. */
export function commandChat(env = process.env) {
  return harnessActor(env)?.id ?? null;
}

/** A usable chat id, or null. */
export function validChat(chat) {
  return typeof chat === "string" && CHAT.test(chat) ? chat : null;
}

function bindingDir(env) {
  return path.join(env.HOME || os.homedir(), BINDING_DIR);
}

function bindingFile(chat, env) {
  return validChat(chat) ? path.join(bindingDir(env), `${chat}.json`) : null;
}

function readBindingFile(file) {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_BINDING_BYTES) return null;
    const record = JSON.parse(readFileSync(file, "utf8"));
    return typeof record?.home === "string" && typeof record.program === "string" && validChat(record.chat)
      && (!Object.hasOwn(record, "homeId") || HOME_ID.test(record.homeId)) ? record : null;
  } catch {
    return null;
  }
}

/** `{ chat, home, program, boundAt }` for `chat`, or null when it has none. */
export function chatBinding(chat, env = process.env) {
  if (!validChat(chat)) return null;
  const record = readBindingFile(bindingFile(chat, env));
  return record && record.chat === chat ? record : null;
}

/** The writer worktrees on the board of the program `chat` is bound to. */
export function programWorktrees(chat, env = process.env) {
  const binding = chatBinding(chat, env);
  const home = binding && bindingHome(binding);
  if (!home) return [];
  try {
    const board = JSON.parse(readFileSync(path.join(home, "programs", binding.program, "board.json"), "utf8"));
    return Object.values(board.writers ?? {}).map((writer) => writer?.worktree).filter((worktree) => typeof worktree === "string");
  } catch {
    return [];
  }
}

function listDir(dir) {
  try { return readdirSync(dir); } catch { return []; }
}

/** Program directories known through configured homes or recorded chat bindings. */
function knownFleetPrograms(env) {
  const programs = new Set();
  // One home, however it is spelled (a symlink or a relative FLEET_HOME), is one set of programs.
  if (env.FLEET_HOME) {
    const dir = path.join(canonicalHome(env.FLEET_HOME), "programs");
    for (const name of listDir(dir)) programs.add(path.join(dir, name));
  }
  for (const name of listDir(bindingDir(env)).filter((file) => file.endsWith(".json"))) {
    try {
      const binding = JSON.parse(readFileSync(path.join(bindingDir(env), name), "utf8"));
      if (typeof binding?.home === "string" && typeof binding.program === "string") {
        const home = bindingHome(binding);
        if (home) programs.add(path.join(canonicalHome(home), "programs", binding.program));
      }
    } catch { /* A broken file is not a fleet binding. */ }
  }
  return programs;
}

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);

/** Read the board object, rejecting a damaged board before treating it as empty. */
export function readFleetBoard(file) {
  const board = JSON.parse(readFileSync(file, "utf8"));
  if (!isRecord(board) || ["writers", "units"].some(key => Object.hasOwn(board, key) &&
    (!isRecord(board[key]) || Object.values(board[key]).some(value => !isRecord(value))))) {
    throw new Error("invalid fleet board");
  }
  return board;
}

/** An unreadable or ambiguous writer-owned board cannot use the unbound fallback. */
export class OwningFleetBoardError extends Error {}

/** Writer registrations from known fleet programs (under FLEET_HOME or bound to a chat), with their program directory. */
export function fleetWriterRegistrations(env = process.env, { onUnreadable = () => {} } = {}) {
  return [...knownFleetPrograms(env)].flatMap((program) => {
    try {
      const board = readFleetBoard(path.join(program, "board.json"));
      return Object.entries(board.writers ?? {}).map(([name, writer]) => ({ program, name, writer }));
    } catch {
      onUnreadable(program);
      return [];
    }
  });
}

/** Read a local writer state only when it still owns the exact checkout. */
function registeredWriterActor(program, name, checkout) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return null;
  try {
    const stateFile = path.join(program, "sessions", `${name}.json`);
    if (realpathSync(stateFile) !== stateFile || !lstatSync(stateFile).isFile()) return null;
    const state = JSON.parse(readFileSync(stateFile, "utf8"));
    const actor = state.threadId ?? state.sessionId;
    return !state.ended && validChat(actor) && realpathSync(state.cwd ?? state.worktree) === checkout ? actor : null;
  } catch { return null; }
}

/** The unique bound program shared by this checkout's writer and the program holder. This grants no writes. */
export function boundWriterProgram(worktree, chat, env = process.env, { requireBoard = false } = {}) {
  if (!worktree || !validChat(chat) || takenOver(chat, env)) return null;
  let checkout;
  try { checkout = realpathSync(worktree); } catch { return null; }
  const holderFor = program => claimHolder(path.dirname(path.dirname(program)), path.basename(program), env);
  const onUnreadable = program => {
    if (!requireBoard) return;
    const holder = holderFor(program);
    if (holder && listDir(path.join(program, "sessions")).some(file => {
      const actor = file.endsWith(".json") && registeredWriterActor(program, file.slice(0, -5), checkout);
      return actor && (actor === chat || holder.chat === chat);
    })) throw new OwningFleetBoardError("the owning fleet board could not be read");
  };
  const matches = new Map();
  let hasOwner = false;
  for (const { program, name, writer } of fleetWriterRegistrations(env, { onUnreadable })) {
    if (!writer?.worktree || writer.retiredAt || writer.where === "remote") continue;
    try {
      if (realpathSync(writer.worktree) !== checkout) continue;
      const actor = registeredWriterActor(program, name, checkout);
      if (!actor) continue;
      const holder = holderFor(program);
      if (!holder) continue;
      hasOwner = true;
      if (actor === chat || holder.chat === chat) matches.set(`${program}\0${actor}`, { dir: program, chat: holder.chat, writer: actor });
    } catch { /* An absent, invalid or moved writer cannot use a program's binding. */ }
  }
  if (requireBoard && matches.size > 1) throw new OwningFleetBoardError("more than one fleet board registers this checkout and actor");
  if (requireBoard && hasOwner && matches.size === 0) throw new OwningFleetBoardError("this chat cannot read the owning fleet board");
  return matches.size === 1 ? matches.values().next().value : null;
}

/** Every fleet program whose board registers the checkout, or only those where that writer is not retired. */
export function worktreePrograms(worktree, env = process.env, { active = false } = {}) {
  let top;
  try {
    top = realpathSync(execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: worktree, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
  } catch {
    return [];
  }
  const programs = new Set();
  for (const { program, writer } of fleetWriterRegistrations(env)) {
    if (active && writer.retiredAt) continue;
    try {
      if (realpathSync(writer.worktree) === top) programs.add(program);
    } catch { /* A missing or remote-only path does not own this checkout. */ }
  }
  return [...programs];
}

function takenFile(chat, env) {
  return path.join(bindingDir(env), "taken", `${chat}.json`);
}

/**
 * A takeover record while the taker owns the claim. An automatically displaced chat keeps
 * the record until it binds again, even if the taker later leaves the program.
 */
export function takenOver(chat, env = process.env) {
  if (!validChat(chat)) return null;
  let record;
  try {
    record = JSON.parse(readFileSync(takenFile(chat, env), "utf8"));
  } catch {
    return null;
  }
  if (record?.chat !== chat || typeof record.home !== "string" || typeof record.program !== "string"
    || (Object.hasOwn(record, "homeId") && !HOME_ID.test(record.homeId))) return null;
  if (record.replacedEnded === true) return chatBinding(chat, env) ? null : record;
  return claimedBinding(record, env)?.chat === record.takenBy ? record : null;
}

function claimsDir(env) {
  return path.join(bindingDir(env), "claims");
}

/**
 * A home's one spelling: its real path when it exists, so a symlinked, relative or (on a case-insensitive volume)
 * differently cased spelling of the same home gets the same claims and lock rather than a second set. The native
 * realpath returns the case on disk; the JavaScript one keeps the case it was given.
 */
export function canonicalHome(home) {
  const resolved = path.resolve(home);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

/**
 * A program's one spelling: the name of the dir `program` opens, matched exactly first and then ignoring case, so
 * `P` and `p` on a case-insensitive volume get the same claim and lock. With no such dir the name stays as given:
 * on a case-sensitive volume `P` and `p` are two programs.
 */
export function canonicalProgram(home, program) {
  const programs = path.join(home, "programs");
  if (!isDir(path.join(programs, program))) return program;
  try {
    const names = readdirSync(programs);
    return names.find((name) => name === program) ?? names.find((name) => name.toLowerCase() === program.toLowerCase()) ?? program;
  } catch {
    return program;
  }
}

function legacyHomeKey(home) {
  return createHash("sha256").update(canonicalHome(home)).digest("hex").slice(0, 16);
}

function readHomeKey(home) {
  try {
    const file = path.join(home, HOME_ID_FILE);
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 40) return null;
    const key = readFileSync(file, "utf8").trim();
    return HOME_ID.test(key) ? key : null;
  } catch { return null; }
}

/** Legacy claim files can still identify a home reached through its original alias after a move. */
function recordedLegacyKey(home, env, entries = listDir(claimsDir(env))) {
  const resolved = canonicalHome(home);
  const moved = entries.find((name) => {
    if (!/^[a-f\d]{16}\..+\.json$/.test(name)) return false;
    const claim = readBindingFile(path.join(claimsDir(env), name));
    return claim && !claim.homeId && canonicalHome(claim.home) === resolved;
  });
  return moved?.slice(0, 16) ?? null;
}

/** Establish an identity in the physical home before any program lock uses it. Publication is exclusive. */
function ensureHomeKey(home, env) {
  const resolved = canonicalHome(home);
  const existing = readHomeKey(resolved);
  if (existing) return existing;
  mkdirSync(claimsDir(env), { recursive: true, mode: 0o700 });
  // Reuse the original namespace for an upgraded home with legacy claims or locks, including a moved
  // home that is still reachable from the old binding's path through a symlink.
  const legacy = legacyHomeKey(resolved);
  const entries = listDir(claimsDir(env));
  const key = recordedLegacyKey(resolved, env, entries) ?? (entries.some((name) => name.startsWith(`${legacy}.`) && /\.json\.lock$/.test(name))
    ? legacy : randomUUID().replaceAll("-", ""));
  const file = path.join(resolved, HOME_ID_FILE);
  const temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${key}\n`, { flag: "wx", mode: 0o600 });
  try {
    linkSync(temp, file);
    return key;
  } catch (error) {
    const winner = error.code === "EEXIST" && readHomeKey(resolved);
    if (winner) return winner;
    throw error;
  } finally { unlinkSync(temp); }
}

function claimFile(home, program, env, homeId = readHomeKey(home) ?? recordedLegacyKey(home, env) ?? legacyHomeKey(home)) {
  return path.join(claimsDir(env), `${homeId}.${canonicalProgram(home, program)}.json`);
}

/** Resolve the address of a recorded home without following a retargeted alias into an unrelated fleet. */
export function bindingHome(record) {
  if (!record.homeId) return record.home;
  return [record.home, record.realHome].find((home) => home && readHomeKey(home) === record.homeId) ?? null;
}

/** Whether this home is the one the chat selected, regardless of its current path spelling. */
export function bindingInHome(record, home) {
  return Boolean(record) && (record.homeId ? readHomeKey(home) === record.homeId : canonicalHome(record.home) === canonicalHome(home));
}

function recordedClaim(record, env) {
  const home = bindingHome(record);
  return home ? claimFile(home, record.program, env, record.homeId)
    : path.join(claimsDir(env), `${record.homeId}.${record.program}.json`);
}

/** Whether two `{ home, program }` records name one program: they share its claim file, whatever their spelling. */
function sameProgram(a, b, env) {
  return Boolean(a && b) && recordedClaim(a, env) === recordedClaim(b, env);
}

/**
 * The chat holding `program` in `home`, with its binding, or null when none does. A claim whose chat is bound
 * elsewhere or not at all is stale: a bind writes the claim and the binding under the program's lock, and every
 * bind checks again under that lock, so a reader outside it never needs the moment between the two writes.
 */
function claimHolder(home, program, env) {
  return claimForRecord({ home, program }, env);
}

function claimForRecord(record, env) {
  const holder = claimedBinding(record, env);
  return holder && bindingHolderStatus(holder.binding) !== "gone" ? holder : null;
}

function claimedBinding(record, env) {
  const claim = readBindingFile(recordedClaim(record, env));
  if (!claim) return null;
  const binding = readBindingFile(bindingFile(claim.chat, env));
  if (!sameProgram(binding, claim, env)) return null;
  return { chat: claim.chat, binding };
}

/** The chats bound to `program` in `home` (at most one). */
export function programChats(home, program, env = process.env) {
  const holder = claimHolder(home, program, env);
  return holder ? [holder.chat] : [];
}

/** The chats other than `chat` bound to `program` in `home`. */
function programHolders(home, program, chat, env) {
  const holder = claimHolder(home, program, env);
  return !holder || holder.chat === chat ? [] : [holder.chat];
}

/** The programs of `home` that some chat holds. */
export function boundPrograms(home, env = process.env) {
  const prefix = `${readHomeKey(home) ?? recordedLegacyKey(home, env) ?? legacyHomeKey(home)}.`;
  let names = [];
  try { names = readdirSync(claimsDir(env)); } catch {}
  return names.filter((name) => name.startsWith(prefix) && name.endsWith(".json")).map((name) => name.slice(prefix.length, -".json".length))
    .filter((program) => claimHolder(home, program, env)).sort();
}

/** Removes the claim on `program` in `home` when `chat` holds it. */
function releaseClaim(file, chat) {
  if (readBindingFile(file)?.chat === chat) unlinkSync(file);
}

/** Collect readable native receipts. An incomplete snapshot can prove life, but cannot prove exit. */
function claudeHolderSnapshot(directory) {
  const byChat = new Map();
  let names;
  try { names = readdirSync(directory); }
  catch { return { byChat, complete: false }; }
  let complete = true;
  for (const name of names.filter(name => /^\d+\.json$/.test(name))) {
    const file = path.join(directory, name);
    let holder;
    try {
      if (lstatSync(file).isFile()) holder = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") continue; // The native registry removes receipts during exit.
    }
    if (!validChat(holder?.sessionId)) {
      complete = false;
      continue;
    }
    if (!byChat.has(holder.sessionId)) byChat.set(holder.sessionId, []);
    const valid = holder.pidDomain === process.platform && `${holder.pid}.json` === name &&
      Number.isSafeInteger(holder.pid) && holder.pid > 1 && typeof holder.procStart === "string" &&
      /^[A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(holder.procStart);
    byChat.get(holder.sessionId).push(valid ? { pid: holder.pid, start: holder.procStart.replace(/ +/g, " ") } : {});
  }
  return { byChat, complete };
}

function claudeRegistry(env) {
  return path.resolve(env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), ".claude"), "sessions");
}

/** Compare with Claude's UTC birth times even when the invoking shell uses a different timezone. */
function claudeProcessStatus(holder) {
  return processStartStatus(holder?.pid, holder?.start, {
    startOf: pid => readProcessStart(pid, { env: { ...process.env, TZ: "UTC" } })?.replace(/ +/g, " "),
  });
}

function claudeBindingEvidence(chat, directory, snapshot = claudeHolderSnapshot(directory)) {
  const holders = snapshot.byChat.get(chat)?.filter(holder => claudeProcessStatus(holder) === "live");
  return holders?.length ? { directory, holders } : undefined;
}

/** Classify the binding independently of whether the chat's transcript can still be resumed. */
function bindingHolderStatus(binding) {
  return observeBindingHolders(binding).status;
}

/** The live observation wins over unreadable or dead holders. A sweep also collects newly live identities. */
function observeBindingHolders(binding, { refresh = false, snapshot } = {}) {
  const evidence = binding.claude;
  if (!evidence) return { status: "held" };
  if (typeof evidence.directory !== "string") return { status: "ambiguous" };

  const recorded = (Array.isArray(evidence.holders) ? evidence.holders : [])
    .map(holder => ({ holder, status: claudeProcessStatus(holder) }));
  const recordedLive = recorded.some(({ status }) => status === "live");
  if (recordedLive && !refresh) return { status: "held" };

  const observed = snapshot ?? claudeHolderSnapshot(evidence.directory);
  const current = (observed.byChat.get(binding.chat) ?? [])
    .map(holder => ({ holder, status: claudeProcessStatus(holder) }));
  const live = current.filter(({ status }) => status === "live").map(({ holder }) => holder);
  if (!recordedLive && !live.length) {
    const gone = observed.complete && recorded.length > 0 && [...recorded, ...current].every(({ status }) => status === "dead");
    return { status: gone ? "gone" : "ambiguous" };
  }

  if (!refresh) return { status: "held" };
  const retained = recorded.filter(({ status }) => status !== "dead").map(({ holder }) => holder);
  const added = live.filter(holder => !retained.some(existing => existing?.pid === holder.pid && existing?.start === holder.start));
  return {
    status: "held",
    ...(added.length ? { refreshed: { directory: evidence.directory, holders: [...retained, ...added] } } : {}),
  };
}

/**
 * Binds `chat` to `program` in `home`; returns the other chats it was taken from. A null chat binds nothing.
 * Throws `HELD ...` when another chat holds the program, unless `takeover`. The check and every write run under
 * the program's lock, so two chats binding one program at once cannot both pass the check.
 */
export function bindChat(chat, home, program, env = process.env, { now = new Date(), takeover = false, onTakeover } = {}) {
  const file = bindingFile(chat, env);
  if (!file) return [];
  const resolved = path.resolve(home);
  const realHome = canonicalHome(resolved);
  program = canonicalProgram(realHome, program);
  const homeId = ensureHomeKey(realHome, env);
  const location = { home: resolved, realHome, program, homeId };
  const bound = withProgramLock(location, env, () => {
    const { others, replacedEnded } = heldAgainst(chat, location, env, { now, takeover, onTakeover });
    // A displaced chat loses its binding before the claim changes hands. Write the note first
    // so a crash after removing an ended chat's binding cannot make it fall through to current.
    for (const other of others) {
      const record = chatBinding(other, env);
      if (!sameProgram(record, location, env)) continue;
      const note = `${JSON.stringify({ chat: other, ...location, takenBy: chat, at: now.toISOString(),
        ...(replacedEnded ? { replacedEnded: true } : {}) })}\n`;
      if (replacedEnded) writeAtomic(takenFile(other, env), note);
      unlinkSync(bindingFile(other, env));
      if (!replacedEnded) writeAtomic(takenFile(other, env), note);
    }
    const claude = env.CLAUDE_CODE_SESSION_ID === chat && commandChat(env) === chat ? claudeBindingEvidence(chat, claudeRegistry(env)) : undefined;
    const record = `${JSON.stringify({ chat, ...location, boundAt: now.toISOString(), claude })}\n`;
    writeAtomic(recordedClaim(location, env), record);
    writeAtomic(file, record);
    try { unlinkSync(takenFile(chat, env)); } catch {}
    return { others };
  });
  // Released after this lock is let go, so two chats swapping programs never wait on each other's lock. Best effort, after the bind committed, each under its own program's lock: the claims this chat held
  // elsewhere, and any the chats it took over still hold. One left behind on a busy lock is released by the
  // chat's next bind or unbind, and reads as stale meanwhile, since that chat is bound elsewhere or not at all.
  releaseLeftoverClaims(chat, env, location);
  for (const other of bound.others) releaseLeftoverClaims(other, env, null);
  return bound.others;
}

/**
 * Runs `fn` holding `program`'s lock in `home`. The lock is a file linked into place already holding
 * `<pid> <token>`, so no process ever reads it half written. A live owner is waited on, then refused (BUSY).
 * A lock whose owner has exited, or one older than LOCK_STALE_MS that cannot be read, is reclaimed (reclaimStaleLock),
 * after which every waiter goes back through the exclusive link, which one wins. The lock is removed at the end
 * only while it still holds this call's token.
 */
function withProgramLock(location, env, fn) {
  const { program } = location;
  const lock = `${recordedClaim(location, env)}.lock`;
  mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
  const token = `${process.pid} ${randomUUID()}`;
  const temp = `${lock}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${token}\n`, { mode: 0o600 });
  const deadline = Date.now() + LOCK_WAIT_MS;
  try {
    for (;;) {
      try {
        linkSync(temp, lock);
        break;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
      const seen = readOr(lock);
      const owner = Number(seen.trim().split(/\s+/)[0]);
      if (staleLock(lock, seen, owner) && reclaimStaleLock(lock, seen)) continue;
      if (Date.now() > deadline) throw new Error(`BUSY ${program}: another fleet-home.mjs (pid ${owner || "unknown"}) is binding it; run the command again`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_RETRY_MS);
    }
  } finally {
    try { unlinkSync(temp); } catch {}
  }
  try {
    return fn();
  } finally {
    if (readOr(lock).trim() === token) {
      try { unlinkSync(lock); } catch {}
    }
  }
}

/** Whether the lock holding `seen` is abandoned: its owner exited, or it cannot be read and is older than LOCK_STALE_MS. */
function staleLock(lock, seen, owner) {
  if (/^\d+ \S+$/.test(seen.trim())) return !processAlive(owner);
  try {
    return Date.now() - lstatSync(lock).mtimeMs > LOCK_STALE_MS;
  } catch {
    return false;
  }
}

/**
 * Removes the abandoned lock holding `seen` and returns whether it did (the caller then retries at once; otherwise it
 * waits like any contender). Only the holder of a tombstone tied to that exact lock may remove it: a file linked
 * into place exclusively, holding the holder's pid and token, named `<lock>.reclaim.<key>` with key a hash of
 * `seen`. The holder re-reads the lock and unlinks it only if it still holds `seen`: while that lock exists nobody
 * can link a new one, and its dead owner never removes it, so the file unlinked is the one read, and lock contents
 * carry a unique token, so that lock never comes back. A tombstone is never moved or cleared by age. A live holder,
 * however slow, is waited on. When a holder died, the next reclaimer links a new tombstone whose key also hashes
 * the dead holder's, so exactly one process moves on from each dead holder; their tombstones are removed with a token lock and left
 * in place for an unreadable one. A tombstone whose pid was reused by a live process keeps the lock BUSY. `hooks.beforeRemove` runs just before the re-read, for the tests.
 */
export function reclaimStaleLock(lock, seen, hooks = {}) {
  const token = `${process.pid} ${randomUUID()}`;
  let key = createHash("sha256").update(seen).digest("hex").slice(0, 32);
  const passed = [];
  for (let depth = 0; depth < MAX_RECLAIM_CHAIN; depth += 1) {
    const tomb = `${lock}.reclaim.${key}`;
    if (!linkFilled(tomb, `${token}\n`)) {
      const holder = readOr(tomb).trim();
      // A tombstone is linked into place already filled, so one that is empty or unreadable was never a live holder's
      // (cut short by a crash, or unlinked just now by its holder after the removal): it is passed like a dead one.
      if (/^\d+ \S+$/.test(holder) && processAlive(Number(holder.split(/\s+/)[0]))) return false;
      passed.push(tomb);
      key = createHash("sha256").update(`${key}\n${holder}`).digest("hex").slice(0, 32);
      continue;
    }
    let removed = false;
    try {
      hooks.beforeRemove?.();
      if ((hooks.read ? hooks.read(lock) : readFileSync(lock, "utf8")) === seen) {
        if (hooks.remove) hooks.remove(lock);
        else unlinkSync(lock);
        removed = true;
      }
    } catch {}
    // This call's own tombstone goes: a reclaimer that links it again re-reads a different lock. The dead holders'
    // tombstones go too once a lock with a unique token was removed, since no lock can hold `seen` again. For an
    // unreadable lock, whose contents can repeat, they stay, so every later taker passes the same chain links.
    // Each tombstone left behind is one reclaimer that died holding it, so they are bounded by crashes.
    const unique = /^\d+ \S+$/.test(seen.trim());
    for (const file of [tomb, ...(removed && unique ? passed : [])]) {
      try { unlinkSync(file); } catch {}
    }
    return removed;
  }
  return false;
}

/** Links a file holding `text` into place at `file` exclusively; returns false when one is already there. */
function linkFilled(file, text) {
  const temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, text, { mode: 0o600 });
  try {
    linkSync(temp, file);
    return true;
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    return false;
  } finally {
    try { unlinkSync(temp); } catch {}
  }
}

function readOr(file) {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function writeAtomic(file, text) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, text, { mode: 0o600 });
  renameSync(temp, file);
}

/** Removes `chat`'s binding and its claim; returns the binding it had, or null. */
export function unbindChat(chat, env = process.env, record = chatBinding(chat, env), confirm = () => true) {
  if (!record) return null;
  const removed = withProgramLock(record, env, () => {
    // Read again under the lock, since a takeover may have removed the binding. The binding goes before the claim,
    // so a crash between them leaves a stale claim, never an unclaimed binding.
    const current = chatBinding(chat, env);
    if (!sameProgram(current, record, env) || current.boundAt !== record.boundAt) return null;
    if (!confirm(current)) return null;
    const confirmed = chatBinding(chat, env);
    if (!sameProgram(confirmed, current, env) || confirmed.boundAt !== current.boundAt) return null;
    unlinkSync(bindingFile(chat, env));
    releaseClaim(recordedClaim(record, env), chat);
    return record;
  });
  releaseLeftoverClaims(chat, env, null);
  return removed;
}

/** Remove confirmed-ended chats and orphaned claims across homes. Idle transcripts can still belong to live chats. */
export function pruneChatBindings(endedChats, env = process.env, { automatic = false } = {}) {
  const ended = new Set(endedChats);
  if ([...ended].some((chat) => !validChat(chat))) throw new Error("Expected confirmed-ended chat IDs");
  const removed = [];
  for (const chat of ended) {
    if (unbindChat(chat, env)) removed.push(chat);
  }
  const ambiguous = [];
  if (automatic) {
    const directory = claudeRegistry(env);
    const observed = claudeHolderSnapshot(directory);
    const snapshots = new Map([[directory, observed]]);
    for (const name of listDir(bindingDir(env))) {
      if (!name.endsWith(".json")) continue;
      const chat = name.slice(0, -5);
      const record = chatBinding(chat, env);
      if (ended.has(chat) || !record) continue;
      if (!record.claude) {
        // Older bindings gain evidence when the monitor observes their chat running.
        const claude = claudeBindingEvidence(chat, directory, observed);
        if (claude) withProgramLock(record, env, () => {
          const current = chatBinding(chat, env);
          if (sameProgram(current, record, env) && current.boundAt === record.boundAt && !current.claude) {
            writeAtomic(bindingFile(chat, env), `${JSON.stringify({ ...current, claude })}\n`);
          }
        });
        continue;
      }
      const registry = record.claude.directory;
      if (typeof registry === "string" && !snapshots.has(registry)) snapshots.set(registry, claudeHolderSnapshot(registry));
      const observation = observeBindingHolders(record, { refresh: true, snapshot: snapshots.get(registry) });
      if (observation.refreshed) withProgramLock(record, env, () => {
        const current = chatBinding(chat, env);
        if (!sameProgram(current, record, env) || current.boundAt !== record.boundAt) return;
        const { refreshed } = observeBindingHolders(current, { refresh: true });
        if (refreshed) writeAtomic(bindingFile(chat, env), `${JSON.stringify({ ...current, claude: refreshed })}\n`);
      });
      if (observation.status === "held") continue;
      const confirmed = unbindChat(chat, env, record, current => {
        const status = bindingHolderStatus(current);
        if (status === "ambiguous") ambiguous.push(chat);
        if (status !== "gone") return false;
        const transcript = claudeTranscriptTime(chat, path.join(path.dirname(current.claude.directory), "projects"));
        if (transcript !== null) {
          if (transcript === undefined) ambiguous.push(chat);
          return false;
        }
        const latest = bindingHolderStatus(current);
        if (latest === "ambiguous") ambiguous.push(chat);
        return latest === "gone";
      });
      if (confirmed) removed.push(chat);
    }
  }
  let claims = 0;
  for (const name of listDir(claimsDir(env))) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(claimsDir(env), name);
    const claim = readBindingFile(file);
    if (!claim || recordedClaim(claim, env) !== file) continue;
    if (sameProgram(chatBinding(claim.chat, env), claim, env)) continue;
    withProgramLock(claim, env, () => {
      const current = readBindingFile(file);
      if (!current || current.chat !== claim.chat || sameProgram(chatBinding(current.chat, env), current, env)) return;
      unlinkSync(file);
      claims++;
    });
  }
  return { bindings: removed, orphanedClaims: claims, ...(automatic ? { ambiguous } : {}) };
}

/**
 * Releases, best effort and each under its program's lock, every claim naming `chat` except the one at `keep` and
 * the one `chat` is bound to when the lock is taken: a chat taken over may have bound another program meanwhile.
 * Exported for the tests.
 */
export function releaseLeftoverClaims(chat, env, keep) {
  let names = [];
  try { names = readdirSync(claimsDir(env)); } catch {}
  for (const name of names.filter((entry) => entry.endsWith(".json"))) {
    const claim = readBindingFile(path.join(claimsDir(env), name));
    if (claim?.chat !== chat || sameProgram(claim, keep, env)) continue;
    try {
      withProgramLock(claim, env, () => {
        const bound = chatBinding(chat, env);
        if (sameProgram(bound, claim, env)) return;
        releaseClaim(recordedClaim(claim, env), chat);
      });
    } catch {}
  }
}

/**
 * What a bind of `chat` to `program` in `home` may change, for restoreBinding: the chat's binding and takeover note,
 * the program's claim, and the chat's previous program and its claim. Contents are null when absent.
 */
export function captureBinding(chat, home, program, env = process.env) {
  const read = (file) => (existsSync(file) ? readFileSync(file, "utf8") : null);
  const resolved = path.resolve(home);
  const previous = chatBinding(chat, env);
  const location = { home: resolved, program: canonicalProgram(resolved, program), homeId: ensureHomeKey(resolved, env) };
  return { chat, ...location, binding: read(bindingFile(chat, env)), taken: read(takenFile(chat, env)),
    claim: read(recordedClaim(location, env)), previous: previous && { ...previous, claim: read(recordedClaim(previous, env)) } };
}

/**
 * Undoes a bind captureBinding recorded, under the program's lock and then the previous program's, re-reading every
 * file inside the lock. It never gives a program to a chat that does not hold it already, so the worst it leaves is
 * a chat with no program, never a program with two holders:
 * - it removes the chat's claim and binding on the program while they are still the chat's;
 * - it puts the program's earlier claim back only for a chat whose binding still names the program (a bind that
 *   failed before it took that chat's binding over);
 * - a chat this bind did take over stays taken over and can resume the program, which nobody then holds;
 * - it gives the chat its previous program back only when the captured claim and binding were the chat's own and
 *   nobody claims that program now.
 * A bind to the program the chat already held is left as it is.
 */
export function restoreBinding(snapshot, env = process.env) {
  const { chat, home, program, homeId, previous } = snapshot;
  if (!validChat(chat)) return;
  const location = { home, program, homeId };
  const claim = recordedClaim(location, env);
  const samePlace = (record, at) => sameProgram(record, at, env);
  if (samePlace(previous, location)) return;
  // A bind that failed before writing anything left nothing to undo.
  const now = (file) => (existsSync(file) ? readFileSync(file, "utf8") : null);
  if (now(claim) === snapshot.claim && now(bindingFile(chat, env)) === snapshot.binding
    && (!previous || now(recordedClaim(previous, env)) === previous.claim)) return;
  const parse = (text) => {
    try { return text === null ? null : JSON.parse(text); } catch { return null; }
  };
  withProgramLock(location, env, () => {
    // The binding goes before the claim, so a crash between them leaves a stale claim, never an unclaimed binding.
    if (samePlace(chatBinding(chat, env), location)) unlinkSync(bindingFile(chat, env));
    releaseClaim(claim, chat);
    const earlier = parse(snapshot.claim);
    if (!existsSync(claim) && validChat(earlier?.chat) && earlier.chat !== chat
      && samePlace(chatBinding(earlier.chat, env), location)) {
      writeAtomic(claim, snapshot.claim);
    }
    if (snapshot.taken !== null && !existsSync(takenFile(chat, env))) writeAtomic(takenFile(chat, env), snapshot.taken);
  });
  if (!previous || parse(previous.claim)?.chat !== chat || !samePlace(parse(snapshot.binding), previous)) return;
  const previousClaim = recordedClaim(previous, env);
  withProgramLock(previous, env, () => {
    const holder = readBindingFile(previousClaim);
    if (holder && holder.chat !== chat) return;
    if (existsSync(bindingFile(chat, env))) return;
    writeAtomic(previousClaim, previous.claim);
    writeAtomic(bindingFile(chat, env), snapshot.binding);
  });
}

/** The fleet home `dir` belongs to: the home around a program folder, else `dir` itself. */
export function fleetHomeOf(dir) {
  const resolved = path.resolve(dir);
  const parent = path.dirname(resolved);
  return path.basename(parent) === "programs" ? path.dirname(parent) : resolved;
}

/** A chat's fleet home comes from FLEET_HOME, its binding or takeover record, then the default home. */
export function chatHome(chat, env = process.env) {
  if (env.FLEET_HOME) return path.resolve(env.FLEET_HOME);
  const location = chatBinding(chat, env) ?? takenOver(chat, env);
  const home = location && bindingHome(location);
  if (home && isDir(path.join(home, "programs"))) return path.resolve(home);
  return path.join(env.HOME || os.homedir(), "fleet-orchestrator");
}

/**
 * The program `chat` resolves in `home`:
 * `{ program, source: "bound" | "current" }`, `{ program: null, current, owners }` when `current`
 * belongs to another chat, or `{ program: null, current: null }` when the home has none.
 */
export function programFor(home, chat, env = process.env) {
  const resolved = path.resolve(home);
  const binding = chatBinding(chat, env);
  if (bindingInHome(binding, resolved) && isDir(path.join(resolved, "programs", binding.program))) {
    return { program: canonicalProgram(resolved, binding.program), source: "bound" };
  }
  const taken = takenOver(chat, env);
  if (bindingInHome(taken, resolved)) {
    return { program: null, current: taken.program, owners: programHolders(resolved, taken.program, chat, env) };
  }
  const current = currentProgram(resolved);
  if (!current) return { program: null, current: null };
  const owners = programHolders(resolved, current, chat, env);
  return owners.length === 0 ? { program: current, source: "current" } : { program: null, current, owners };
}

/** The program `<home>/current` names, spelled as its dir is, when that dir exists, else null. */
export function currentProgram(home) {
  const file = path.join(home, "current");
  const slug = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  return slug && isDir(path.join(home, "programs", slug)) ? canonicalProgram(home, slug) : null;
}

/** The other chats holding `program` in `home`; throws `HELD ...` when there are any and `takeover` is not set. */
export function refuseHeld(chat, home, program, env = process.env, { now = new Date(), takeover = false, onTakeover } = {}) {
  const { others, replacedEnded } = heldAgainst(chat, { home, program }, env, { now, takeover, onTakeover });
  return replacedEnded ? [] : others;
}

function heldAgainst(chat, location, env, { now, takeover, onTakeover }) {
  const holder = claimedBinding(location, env);
  const others = holder && holder.chat !== chat ? [holder.chat] : [];
  if (!others.length) return { others, replacedEnded: false };
  if (bindingHolderStatus(holder.binding) === "gone") return { others, replacedEnded: true };
  const { program } = location;
  const holders = describeHolders(others, env, now);
  // Ownership check (orchestrator ruling 2026-12-11): name the holder and offer one explicit takeover, which is recorded.
  if (takeover) onTakeover?.({ home: location.home, program, holders });
  else throw new Error(`HELD ${program} is bound to ${holders}. Pass --takeover only if that chat has finished; it is then told it has no program, and its scripts given the home path are refused`);
  return { others, replacedEnded: false };
}

/** Each holder chat, when it bound and, for a Claude Code chat, when its transcript was last written and whether it looks finished. */
function describeHolders(others, env, now = new Date()) {
  return others.map((other) => {
    const binding = chatBinding(other, env);
    const boundAt = binding?.boundAt ?? "an unknown time";
    const projects = path.join(path.dirname(binding?.claude?.directory ?? claudeRegistry(env)), "projects");
    const written = claudeTranscriptTime(other, projects);
    if (!written) return `chat ${other} (bound ${boundAt})`;
    const stale = now.getTime() - written.getTime() > STALE_TRANSCRIPT_MS ? "; it looks stale" : "";
    return `chat ${other} (bound ${boundAt}; its transcript was last written ${written.toISOString()}${stale})`;
  }).join(" and ");
}

/** Transcript mtime, null if absent, or undefined if the native project directory cannot be read. */
function claudeTranscriptTime(chat, projects) {
  let entries;
  try { entries = readdirSync(projects, { withFileTypes: true }); }
  catch (error) { return error.code === "ENOENT" ? null : undefined; }
  const name = `${chat}.jsonl`;
  try {
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const project = path.join(projects, entry.name);
      if (readdirSync(project).includes(name)) return statSync(path.join(project, name)).mtime;
    }
  } catch { return undefined; }
  return null;
}

/** The line telling a chat with no program of its own how to bind one. */
export function unboundLine(home, resolved, env = process.env) {
  if (!resolved.owners.length) return `UNBOUND: this chat no longer holds ${resolved.current}. Run fleet-home.mjs resume ${resolved.current} or start a new program`;
  return `UNBOUND: this chat has no fleet program in ${home}; its current program ${resolved.current} is bound to ${describeHolders(resolved.owners, env)}. If that chat has finished, take the program over with fleet-home.mjs resume ${resolved.current} --takeover; otherwise start your own with fleet-home.mjs start <slug>. Write no program state before either`;
}

/**
 * Why `home` is ambiguous for a caller with no program of its own (null when it is not): a program other
 * than `current` is bound to a chat, so `current` may be another chat's program.
 */
export function ambiguousHome(home, env = process.env) {
  const current = currentProgram(home);
  const others = boundPrograms(home, env).filter((program) => canonicalProgram(home, program) !== current);
  if (others.length === 0) return null;
  return `AMBIGUOUS-HOME ${path.resolve(home)} runs several chats' programs (${[...(current ? [`${current} current`] : []), ...others].join(", ")}): pass the program dir (${path.join(path.resolve(home), "programs", "<slug>")}) instead of the home, or run this from the chat bound to the program`;
}

function isDir(file) {
  try {
    return statSync(file).isDirectory();
  } catch {
    return false;
  }
}
