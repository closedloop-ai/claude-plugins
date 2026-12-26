/**
 * The Claude routines vibe creates, and their removal. Every cloud run used to
 * create a new RemoteTrigger routine and leave it on the account for the
 * person to delete by hand. RemoteTrigger has no delete action, so
 * vibe reuses standing routines instead (operator ruling, 2026-11-13, q1 and q3).
 * Dispatch and validation take a free account and environment slot, update it under a slot claim,
 * and keep the run bound to its routine and session ids.
 *
 * The ledger lives outside any worktree, in the home folder's .codex/vibe/cloud,
 * so it survives a crash and a worktree removal. An intent is written before
 * every create, so a routine is on record before it exists; a create whose answer
 * was lost is found again by its token on the next sweep, and one Claude Code
 * refused before running it is dropped at once and sent fresh one time. Routines vibe
 * recorded elsewhere (receipts of older runs, a retired standing routine, one
 * retired with `routines --retire`) are queued for removal; an entry leaves the queue only when RemoteTrigger `get`
 * answers HTTP 404 for it. The removal itself is a headless `claude -p --chrome`
 * (operator ruling q5, option B) given only the recorded ids, told to delete those
 * on their claude.ai routine pages and touch nothing else; its report is never
 * trusted. A removal that does not happen stays recorded and is retried at the
 * next cloud run; the pending line on stderr names any sweep error. Nothing here
 * asks the person to delete a routine.
 */
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { acquire, readHolder, release, tryAcquire } from "./e2e-lock.mjs";
import { claudeRunState, legacyRoutineName, RECEIPT_NAME, TERMINAL } from "./cloud-receipts.mjs";
import { regularJson, writeAtomic } from "./owned-state.mjs";
import { CLAUDE_ROUTINE_POOL_CONFIG_KEY, CLAUDE_ROUTINE_POOL_VAR, CloudSetupError } from "./cloud-environment.mjs";
import { checkEnvironmentPin, claudeIdentity, currentClaudeIdentity } from "./cloud-account-pin.mjs";
import { findRun, LAUNCH_WINDOW_MS, poolReservationRun, rememberPoolTerminal, recoverValidationReservation, routineRunActive, routineRuns, routineValidationReservations } from "./cloud-validation-admission.mjs";
import { capturedJson, firstLine } from "./captured-json.mjs";
import { recordHelperCall } from "./cloud-helper-cost.mjs";
import { ISOLATED_ARGS } from "./isolated-launch.mjs";
import { nothingSent, redactedLine, TOOL_NOT_EXECUTED } from "./cloud-trigger-stream.mjs";

import { NOT_CHECKED, poolInspection, ROUND_MS } from "./cloud-pool-inspection.mjs";
export { NOT_CHECKED, poolInspection };

export const ROUTINE_NAME = "vibe cloud worker";
const LEGACY_LEDGER_SCHEMA = "vibe.cloud-routines/1";
const LEDGER_SCHEMA = "vibe.cloud-routines/2";
/** A disabled yearly cron: create needs one schedule field, and a stored run_once_at would expire on a kept routine. */
const STANDING_CRON = "0 0 1 1 *";
/** The create prompt's only line; the run's own prompt replaces it through update before any run. */
const TOKEN_LINE = "VIBE_ROUTINE_TOKEN";
/** Run records kept; proved removals are all kept (ids and times only), so an old receipt is never re-queued. */
const KEEP_RUNS = 200;
/**
 * The documented cap on runs one routine may start in an hour (https://code.claude.com/docs/en/routines, "Usage and
 * limits"). Only Claude enforces it: this machine's ledger held 41 runs started on one routine in one hour
 * (2026-11-24), so nothing here counts runs before a launch; a run Claude refuses as rate-limited names this cap.
 */
export const ROUTINE_RUNS_PER_HOUR = 30;
const RATE_LIMITED = 429;
const LAUNCH_LIMIT = /temporarily limiting requests|rate[ _-]?limit(?:ed| exceeded)?|(?:concurren\w*|capacity) (?:limit|full|reached|exceeded)|too many (?:requests|(?:concurrent |active )?(?:runs|sessions|tasks))/i;

function isLaunchLimit(error) {
  return !error.launchUncertain && !["CLOUD_CALL_TIMEOUT", "CLOUD_RUN_NOT_CREATED"].includes(error.code)
    && (error.httpStatus === undefined || [400, 403, 409, 429, 503, 529].includes(error.httpStatus))
    && LAUNCH_LIMIT.test(error.providerMessage || error.message);
}

function noteLaunchRefusal(error) {
  if (error.httpStatus === RATE_LIMITED || isLaunchLimit(error)) error.validationLaunchRefusal = error.providerMessage || error.message;
  return error;
}
const ROUTINE_ID = /^[\w-]+$/;
const RECEIPT_BYTES = 1024 * 1024;
const LOCK_POLL_MS = 50;
/** Local ledger edits should finish quickly, even when the cloud run itself has an hours-long budget. */
const LOCK_WAIT_MS = 15_000;
/** An intent older than one RemoteTrigger command (90 s in cloud-worker.mjs), or whose process is gone, lost its create answer. */
const STALE_INTENT_MS = 90 * 1000;
/** Legacy intents have a bounded lookup count. A pooled slot needs a complete provider inventory before it can reopen. */
const INTENT_LOOKUPS = 5;
/**
 * An intent this old is past any create its own `claude -p` could still finish, even one whose parent process died
 * and so never stopped it at 90 s: when the account's whole routine list (a page answering `has_more: false`) does
 * not show its token, its create made nothing and it is dropped in that one sweep.
 */
const SETTLED_INTENT_MS = 10 * 60 * 1000;
/** Sends of one standing create: the first, and one fresh create when Claude Code refused the first before running it. */
const CREATE_ATTEMPTS = 2;
/** A run still marked started past this wall time ended without a mark (its poll gave up); the run limit is 100 minutes (cloud-worker.mjs MAX_WALL_MS). */
const RUN_WALL_MS = 100 * 60 * 1000;
/**
 * The removal run's confinement, from Claude Code 2.1.323 (`claude --help` and its bundle): `--chrome` wires the
 * Claude in Chrome server into the dynamic MCP config, which `--strict-mcp-config` keeps while dropping every
 * configured server; `--setting-sources ""` (both in ISOLATED_ARGS) loads no user, project or local settings (no allow rules, default mode
 * or hooks; flag and managed settings still apply); `--tools ""` removes every built-in tool; `--permission-mode
 * dontAsk` denies anything not allowed. `--restricted` and `--safe-mode` are not used: both skip the Chrome wiring.
 */
const CHROME = "mcp__claude-in-chrome__";
const CHROME_ALLOWED = ["tabs_context_mcp", "tabs_create_mcp", "tabs_close_mcp", "list_connected_browsers", "select_browser", "navigate", "read_page", "find", "computer"].map((name) => CHROME + name).join(",");
const CHROME_DENIED = ["javascript_tool", "browser_batch", "form_input", "file_upload", "upload_image", "gif_creator", "get_page_text", "read_console_messages", "read_network_requests", "resize_window", "switch_browser"].map((name) => CHROME + name).join(",");
const REMOVAL_MS = 10 * 60 * 1000;
/** After a failed removal the Chrome run waits 30 minutes, doubling per attempt up to a day; `get` still runs each sweep. */
const BACKOFF_BASE_MS = 30 * 60 * 1000;
const BACKOFF_MAX_MS = 24 * 60 * 60 * 1000;
const LOCK_ALERT_MS = 180_000;
/** How long a launch waits for a peer to finish checking a slot: one full provider round. */
const PEER_CHECK_MS = ROUND_MS;
const PEER_CHECK_POLL_MS = 100;

export function pendingLine(count) {
  return `CLOUD_ROUTINE_REMOVAL_PENDING: ${count} routine(s) vibe created are still recorded for removal; vibe retries on the next cloud run`;
}

function firstErrorLine(error) {
  return redactedLine(String(error?.message ?? error).split(/\r?\n/, 1)[0]);
}

/** Machine-local folders under one home: the ledger and its lock. */
export function ledgerPath(home = os.homedir()) { return path.join(home, ".codex", "vibe", "cloud", "routines.json"); }
export function routineLockDir(home = os.homedir()) { return path.join(home, ".codex", "vibe", "locks", "cloud-routine"); }

function emptyLedger() { return { schema: LEDGER_SCHEMA, standing: null, pool: [], launchClaims: [], intents: [], removal: [], removed: [], runs: [], connectorRefreshes: [], githubTokenMissingAt: null, environmentPin: null, environmentAccounts: {} }; }

/** Read older ledgers in memory. The first locked write fences launchers that ignore slot claims. */
export function readLedger(home = os.homedir()) {
  const file = ledgerPath(home);
  if (!existsSync(file)) return emptyLedger();
  let ledger;
  try { ledger = regularJson(file); } catch { ledger = null; }
  if (ledger?.schema !== LEDGER_SCHEMA && ledger?.schema !== LEGACY_LEDGER_SCHEMA) {
    throw new Error(`${file} is not a ${LEDGER_SCHEMA} ledger`);
  }
  return { ...emptyLedger(), ...ledger, schema: LEDGER_SCHEMA };
}

function writeLedger(home, ledger) {
  writeAtomic(ledgerPath(home), { ...ledger, schema: LEDGER_SCHEMA, runs: ledger.runs.slice(-KEEP_RUNS) });
}

/** Record an explicitly selected environment's authenticated account and organization under the routine lock. */
export async function recordEnvironmentPin({ home = os.homedir(), environmentId, accountUuid, organizationUuid, waitMs = 15_000 }) {
  const identity = { accountUuid, ...(organizationUuid === undefined ? {} : { organizationUuid }) };
  const invalid = checkEnvironmentPin({ id: environmentId }, null, identity);
  if (invalid) throw invalid;
  return withRoutineLock(home, waitMs, () => {
    let ledger = readLedger(home);
    const scopeKey = ({ accountUuid: account, organizationUuid: org }) => org ? `${account}/${org}` : account;
    const previous = scopeKey(ledger.environmentPin ?? ledger.pool[0] ?? ledger.intents.find(intent => intent.slot)?.slot ?? {});
    const current = scopeKey(identity);
    const active = ledger.launchClaims.find(claimActive);
    if (active && (previous !== current || ledger.environmentPin?.environmentId !== environmentId)) {
      throw routineBusy(active, "cloud routine launch in progress");
    }
    if (previous && previous !== current) {
      // Preserve the prior scope's routine for its owner. An unverified legacy scope cannot be adopted as a verified one.
      const { environmentAccounts, ...previousAccount } = ledger;
      const archived = { ...environmentAccounts, [previous]: previousAccount };
      ledger = { ...emptyLedger(), ...archived[current], environmentAccounts: archived };
      delete archived[current];
    }
    ledger.environmentPin = { environmentId, ...identity, pinnedAt: new Date().toISOString() };
    writeLedger(home, ledger);
    return { ok: true, environmentId, accountBound: true };
  });
}

/** Fence account-owned routine operations under the same lock as a pin change. */
function requireLedgerPin(ledger, environment, identity) {
  const pin = ledger.environmentPin;
  if (!pin) return;
  const problem = checkEnvironmentPin(environment ?? { id: pin.environmentId }, pin, identity);
  if (problem) throw problem;
}

/** True only when `token` is an intent this ledger recorded before its create was sent. */
export function hasIntent(home, token) {
  try { return typeof token === "string" && readLedger(home).intents.some((intent) => intent.token === token); }
  catch { return false; }
}

/** The routines vibe will retry removing: its queued removals. */
export function pendingCount(ledger) { return ledger.removal.length; }

/** Format the same holder and elapsed time for a refusal and for the watcher. */
function describeHolder(holder, now = Date.now()) {
  if (!holder) return "holder unavailable";
  const value = (key) => redactedLine(String(holder[key] ?? "unknown")).replace(/[^\w./-]/g, "_");
  const since = Date.parse(holder.acquiredAt);
  const held = Number.isFinite(since) ? `${Math.max(0, Math.floor((now - since) / 1000))}s` : "unknown";
  return `program=${value("program")} writer=${value("writer")} ticket=${value("ticket")} pid=${holder.pid} acquiredAt=${Number.isFinite(since) ? holder.acquiredAt : "unknown"} held=${held}`;
}

/** One alert per watcher pass while the shared lock is held above the threshold. */
export function cloudRoutineLockAlert({ home = os.homedir(), now = Date.now() } = {}) {
  const holder = readRoutineLockHolder(routineLockDir(home));
  if (!holder || processGone(holder.pid)) return null;
  return now - Date.parse(holder.acquiredAt) >= LOCK_ALERT_MS
    ? `CLOUD-LOCK-HELD ${describeHolder(holder, now)}`
    : null;
}

/** An older launcher recorded a pid but no time. Its owner file still records when it took the lock. */
function readRoutineLockHolder(lockDir) {
  const holder = readHolder(lockDir);
  if (!holder || holder.acquiredAt) return holder;
  try {
    const acquiredAt = statSync(path.join(lockDir, "owner.json")).mtime.toISOString();
    return readHolder(lockDir)?.token === holder.token ? { ...holder, acquiredAt } : null;
  } catch { return null; }
}

function routineBusy(holder, subject = "cloud routine ledger lock held") {
  return Object.assign(new Error(`CLOUD_ROUTINE_BUSY: ${subject} by ${describeHolder(holder)}`),
    { code: "CLOUD_ROUTINE_BUSY" });
}

function routineOwner({ program = null, writer = null, ticket = null } = {}) {
  return { program, writer, ticket, pid: process.pid, token: randomUUID() };
}

/** A waiting sweep gets the next short ledger turn. It registers only after gathering remote evidence. */
async function withRoutineLock(home, waitMs, fn, holder, { sweep = false } = {}) {
  const lockDir = routineLockDir(home);
  const priorityDir = `${lockDir}-sweep`;
  const owner = { ...routineOwner(holder), purpose: "cloud-routine" };
  const deadline = Date.now() + Math.max(0, Math.min(LOCK_WAIT_MS, waitMs));
  const sweepWaiting = () => !sweep && !processGone(readHolder(priorityDir)?.pid);
  if (sweep) {
    const priority = await acquire(priorityDir, owner, { waitSeconds: Math.max(0, deadline - Date.now()) / 1000, pollMs: LOCK_POLL_MS });
    if (!priority.acquired) throw routineBusy(priority.holder, "routine sweep in progress");
  }
  try {
    for (;;) {
      if (!sweepWaiting()) {
        owner.acquiredAt = new Date().toISOString();
        if (tryAcquire(lockDir, owner).acquired) {
          try { if (!sweepWaiting()) return fn(); } finally { release(lockDir, owner); }
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw routineBusy(readRoutineLockHolder(lockDir) ?? readRoutineLockHolder(priorityDir));
      await delay(Math.min(LOCK_POLL_MS, remaining));
    }
  } finally {
    if (sweep) release(priorityDir, owner);
  }
}

/** Apply read-only provider evidence only if the local snapshot it describes is still current. */
async function observeLedger(home, waitMs, holder, observe) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const ledger = readLedger(home);
    const before = JSON.stringify(ledger);
    const result = observe(ledger);
    const applied = await withRoutineLock(home, Math.max(0, deadline - Date.now()), () => {
      if (JSON.stringify(readLedger(home)) !== before) return false;
      if (!existsSync(ledgerPath(home)) || JSON.stringify(ledger) !== before) writeLedger(home, ledger);
      return true;
    }, holder);
    if (applied) return result;
    if (Date.now() >= deadline) throw new Error("Cloud routine ledger changed during reconciliation; retry the operation");
  }
}

function userEvent(content) {
  return { data: { uuid: randomUUID(), session_id: randomUUID(), type: "user", parent_tool_use_id: null, message: { role: "user", content } } };
}

function queueRemoval(ledger, entry) {
  if (!ROUTINE_ID.test(entry.id ?? "") || ledger.standing?.id === entry.id || ledger.pool.some(routine => routine.id === entry.id)) return false;
  if (ledger.removal.some((item) => item.id === entry.id) || ledger.removed.some((item) => item.id === entry.id)) return false;
  ledger.removal.push({ attempts: 0, lastAttemptAt: null, lastError: null, recordedAt: new Date().toISOString(), ...entry });
  return true;
}

function retireStanding(ledger) {
  const old = ledger.standing;
  ledger.standing = null;
  if (old) queueRemoval(ledger, { id: old.id, name: old.name ?? ROUTINE_NAME, reason: "retired-standing", source: "ledger" });
}

/**
 * Create the standing routine with its intent on record first. A refused (4xx) create drops the intent. A create
 * Claude Code refused before running (TOOL_NOT_EXECUTED) made nothing either: its intent is dropped and one fresh
 * create, with a new intent, is sent; a second such refusal is thrown. One refused for approval is thrown at once.
 */
async function createStanding({ home, remote, ccr, environment, refusal, mutate }, slot) {
  let created;
  let token;
  const name = slot ? pooledName(slot) : ROUTINE_NAME;
  for (let attempt = 1; ; attempt += 1) {
    token = randomUUID();
    await mutate(ledger => ledger.intents.push({ token, name, ...(slot ? { slot } : {}), requestedAt: new Date().toISOString(), pid: process.pid }));
    try {
      created = remote("create", { body: {
        name, enabled: false, cron_expression: STANDING_CRON,
        job_config: { ccr: { ...ccr, events: [userEvent(`${TOKEN_LINE} ${token}`)] } },
      } }, { intent: token, home });
      break;
    } catch (error) {
      if (nothingSent(error) || (error?.httpStatus >= 400 && error.httpStatus < 500)) {
        await mutate(ledger => {
          ledger.intents = ledger.intents.filter((intent) => intent.token !== token);
          if (error?.code === CloudSetupError.GitHubTokenMissing) ledger.githubTokenMissingAt = new Date().toISOString();
        });
      }
      if (error?.code === TOOL_NOT_EXECUTED && attempt < CREATE_ATTEMPTS) continue;
      if (error.httpStatus === RATE_LIMITED) throw noteLaunchRefusal(error);
      throw refusal ? refusal(error) : error;
    }
  }
  const id = created?.trigger?.id;
  if (!id) throw new Error("RemoteTrigger create returned no routine id");
  const routine = {
    id, name, environmentId: environment.id, ...(slot ?? {}), createdAt: new Date().toISOString(),
    // Connector descriptors exist only in a create answer; an allow-listed run attaches them by update.
    connectors: Array.isArray(created.trigger.mcp_connections) ? created.trigger.mcp_connections : null,
  };
  await mutate(ledger => {
    ledger.intents = ledger.intents.filter(intent => intent.token !== token);
    ledger.githubTokenMissingAt = null;
    if (slot) ledger.pool.push(routine);
    else ledger.standing = routine;
  });
  return routine;
}

function pooledName({ email, environmentId, slot }) {
  return `${ROUTINE_NAME} · ${email} · ${environmentId} · ${slot}`;
}

/** Pool entries belong to the verified account and selected environment. */
function poolScope(ledger, pool, environment, identity) {
  if ((pool.size !== Infinity && !Number.isSafeInteger(pool.size)) || pool.size < 1 || !/^[^\s@·]+@[^\s@·]+$/.test(pool.email ?? "")) {
    throw new Error("Claude routine pool needs a positive size and a verified account email");
  }
  const { accountUuid, organizationUuid } = claudeIdentity(identity) ?? {};
  const problem = checkEnvironmentPin(environment, ledger.environmentPin, identity);
  if (problem) throw problem;
  if (pool.accountUuid !== accountUuid || pool.organizationUuid !== organizationUuid ||
      ledger.pool.some(row => row.accountUuid !== accountUuid || row.organizationUuid !== organizationUuid)) {
    throw new Error("the Claude routine pool belongs to another account");
  }
  return { accountUuid, ...(organizationUuid ? { organizationUuid } : {}), email: pool.email, environmentId: environment.id };
}

function sameSlot(left, right) {
  return left.accountUuid === right.accountUuid && left.environmentId === right.environmentId && left.slot === right.slot;
}

function providerRoutineStatus(remote, id) {
  try {
    let unresolved = false;
    for (const run of routineRuns(remote, id, { complete: true })) {
      const { status } = claudeRunState(run);
      if (routineRunActive(status)) return { status: "occupied", runId: run.id ?? run.run_id ?? run.session_id };
      if (!TERMINAL.has(status)) unresolved = true;
    }
    return { status: unresolved ? "unresolved" : "available" };
  } catch (error) {
    return { status: error?.httpStatus === 404 ? "available" : "unresolved" };
  }
}

/** A routine is reusable only after its exact run ends or an unacknowledged launch is safe to reclaim. */
function routineStatus(ledger, id, { home, remote }) {
  const pending = ledger.pool.find(row => row.id === id)?.unacknowledgedAt;
  if (pending) {
    if (Date.now() - pending < LAUNCH_WINDOW_MS) return { status: "unresolved" };
    const result = providerRoutineStatus(remote, id);
    if (result.status !== "available") return result;
  }
  let unresolved = null;
  for (const { entry, alive, recorded } of routineValidationReservations(home, id)) {
    if (recorded) continue;
    const runId = entry.launch.runId ?? entry.launch.sessionId ?? entry.launch.launchToken;
    if (alive) return { status: "occupied", runId };
    const disposition = recoverValidationReservation(entry, { ledger, remote });
    const reclaimable = !entry.launch.runId && !existsSync(entry.receipt) && disposition === "unknown"
      && Date.now() - Date.parse(entry.launch.startedAt) >= LAUNCH_WINDOW_MS;
    if (disposition === "active") return { status: "occupied", runId };
    if (!reclaimable && disposition !== "terminal") unresolved = { status: "unresolved", runId };
  }
  const ended = [];
  for (const run of ledger.runs.filter(row => row.routineId === id && row.status === "started")) {
    let observed;
    try { observed = findRun(remote, id, run.runId); } catch { /* The exact run's status is unresolved. */ }
    const { status } = claudeRunState(observed);
    if (TERMINAL.has(status)) ended.push({ ...run, status });
    else if (routineRunActive(status)) return { status: "occupied", runId: run.runId, ended };
    else unresolved = { status: "unresolved", runId: run.runId };
  }
  return { ...(unresolved ?? { status: "available" }), ended };
}

/** Check local evidence first; only the second pass may use the bounded provider inventory. */
async function poolSlotStatus(ledger, routine, home, inspect) {
  let observed = { status: "available" };
  const ended = [];
  const mark = (status, runId) => {
    const priority = { available: 0, deferred: 1, [NOT_CHECKED]: 2, unresolved: 3, occupied: 4 };
    if (priority[status] > priority[observed.status]) observed = { status, ...(runId ? { runId } : {}) };
  };
  const started = ledger.runs.filter(row => row.routineId === routine.id && row.status === "started");
  const reservations = routineValidationReservations(home, routine.id).map(reservation => ({
    ...reservation, proof: reservation.alive ? {} : reservation.recorded ?? poolReservationRun(reservation.entry, ledger.runs),
  }));
  const wanted = [...started.map(run => run.runId), ...reservations.filter(r => !r.proof.status && r.proof.runId).map(r => r.proof.runId)];
  const tokens = reservations.flatMap(r => r.proof.inspectToken ? [r.proof.inspectToken] : []);
  const history = Boolean(tokens.length || routine.unacknowledgedAt);
  let inventory;
  const unread = () => inventory?.unfinished ? NOT_CHECKED : "unresolved";
  const read = () => {
    if (!inventory && inspect) {
      const binding = JSON.stringify([routine.unacknowledgedAt, started.map(r => [r.runId, r.launchToken]),
        reservations.map(({ entry, alive }) => [entry.key, entry.token, entry.receipt, entry.launch, alive])]);
      inventory = inspect(routine, binding, wanted, history, tokens, ledger.runs);
    }
    return inventory;
  };
  const runStatus = runId => {
    if (!inspect) { mark("deferred", runId); return; }
    const run = read()?.runs.get(runId);
    const { status } = claudeRunState(run);
    if (routineRunActive(status)) mark("occupied", runId);
    else if (!TERMINAL.has(status)) mark(run ? "unresolved" : unread(), runId);
    return status;
  };
  if (routine.unacknowledgedAt) {
    if (Date.now() - routine.unacknowledgedAt < LAUNCH_WINDOW_MS) mark("unresolved");
    else if (!inspect) mark("deferred");
    else {
      const result = read();
      if (!result?.complete) mark(unread());
      for (const run of result?.runs.values() ?? []) runStatus(run.id);
    }
  }
  const confirmed = new Map();
  for (const reservation of reservations) {
    const { entry, alive, recorded, proof } = reservation;
    if (alive) { mark("occupied", entry.launch.runId ?? entry.launch.launchToken); continue; }
    let runId = proof.runId;
    if (proof.inspectToken) {
      if (!inspect) { mark("deferred", proof.inspectToken); continue; }
      const result = read();
      runId = result?.tokens.get(proof.inspectToken)?.id;
      if (runId && !poolReservationRun({ ...entry, launch: { ...entry.launch, runId } }, ledger.runs).runId) {
        mark("unresolved", runId);
        continue;
      }
      if (!runId && result?.complete && [...result.runs.values()].every(run => TERMINAL.has(claudeRunState(run).status)) &&
          await rememberPoolTerminal(reservation, null, "absent")) continue;
      if (!runId) { mark(unread(), proof.inspectToken); continue; }
    }
    if (!runId) { mark("unresolved", entry.launch.runId ?? entry.launch.launchToken); continue; }
    const status = proof.status ?? runStatus(runId);
    if (TERMINAL.has(status) || status === "imported") {
      if (recorded || await rememberPoolTerminal(reservation, runId, status)) confirmed.set(runId, { status, launchToken: entry.launch.launchToken });
      else mark("unresolved", runId);
    }
  }
  for (const run of started) {
    const proof = confirmed.get(run.runId);
    const status = proof && proof.launchToken === run.launchToken ? proof.status : runStatus(run.runId);
    if (TERMINAL.has(status) || status === "imported") ended.push({ ...run, status });
  }
  return { ...observed, ended, history };
}

function claimActive(claim) {
  return !processGone(claim.pid) || Date.now() - Date.parse(claim.acquiredAt) < LAUNCH_WINDOW_MS;
}

function slotClaim(ledger, slot) {
  return ledger.launchClaims.find(claim => claimActive(claim) &&
    (slot ? sameSlot(claim.slot ?? {}, slot) : !claim.slot));
}

/** `launching` is false while the claimant only checks whether the slot's routine is free. */
function claimSlot(ledger, owner, slot, launching) {
  ledger.launchClaims = ledger.launchClaims.filter(claimActive);
  ledger.launchClaims.push({ ...owner, slot, launching, acquiredAt: new Date().toISOString() });
}

/** Statuses that prove a run holds the slot. Without a pool size, any other status stops vibe from adding a routine. */
const IN_USE = new Set(["occupied", "launching"]);
const NO_CONNECTOR = "without the approved connector";

/** A dead claimant proves nothing about its launch, and a claimant still checking may launch nothing. */
function claimStatus(claim) {
  if (processGone(claim.pid)) return "unresolved";
  return claim.launching ? "launching" : "being checked by another launch";
}

/**
 * Reuse comes first: a free routine, then one the provider still has to check, then a new one. An explicit `size`
 * lets a new routine take any vacant slot. Without one (Infinity) a new routine needs proof that every existing
 * routine is in use, because no API can delete a routine vibe did not need.
 * `deferred` maps each slot that needs the provider to whether it needs the routine's whole history. The slots checked
 * least often go first, and of those the ones that need one read, so one long history cannot hold back a finished run.
 * Without a size, a launch that needs connectors takes only a routine whose create answer held them. One is added for
 * it by the same rule, unless the newest routine recently proved that the account lacks a connector.
 */
function firstFreeSlot(ledger, scope, size, blocked, deferred, checks, allowlist = []) {
  const capped = size !== Infinity;
  const suited = row => capped || allowlist.length === 0 || allowedConnectors(row, allowlist) !== null;
  const rows = ledger.pool.filter(row => row.environmentId === scope.environmentId && row.slot <= size);
  const order = slot => [checks(slot), Number(deferred.get(slot)), slot];
  const before = (left, right) => { const at = left.findIndex((value, index) => value !== right[index]); return at >= 0 && left[at] < right[at]; };
  let fallback;
  let checking = false;
  const claimed = slot => {
    const holder = slotClaim(ledger, slot);
    if (!holder) return false;
    const status = capped ? "launching" : claimStatus(holder);
    if (!capped && status !== "unresolved" && !holder.launching) checking = true;
    blocked.set(slot.slot, { status, holder });
    return true;
  };
  for (const row of rows) {
    if (blocked.has(row.slot)) continue;
    const slot = { ...scope, slot: row.slot };
    if (!suited(row)) {
      blocked.set(row.slot, { status: NO_CONNECTOR });
      continue;
    }
    if (claimed(slot)) continue;
    if (row.retryAfter > Date.now()) blocked.set(row.slot, { status: "cooling-down", retryAt: new Date(row.retryAfter).toISOString() });
    else if (deferred.has(row.slot)) {
      if (!fallback || before(order(row.slot), order(fallback.slot.slot))) fallback = { routine: row, slot };
    }
    else return { routine: row, slot };
  }
  if (fallback) return fallback;
  const newest = rows.filter(row => Array.isArray(row.connectors)).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  const absent = newest && !suited(newest) && connectorAbsent(ledger, newest, allowlist);
  if (absent) {
    if (!rows.some(suited)) refuseAbsentConnector(ledger, newest, allowlist);
    return checking ? { checking } : null;
  }
  const vacant = vacantSlot(ledger, scope, size);
  if (capped && vacant) return { routine: null, slot: vacant };
  for (const index of takenSlots(ledger, scope)) {
    if (index > size || blocked.has(index)) continue;
    const slot = { ...scope, slot: index };
    if (claimed(slot)) continue;
    const removal = ledger.removal.find(row => sameSlot(row.slot ?? {}, slot) || row.name === pooledName(slot));
    const retryAt = removal && inFlightUntil(ledger, removal.id, Date.now());
    if (retryAt) blocked.set(index, { status: "removal waiting for a run in flight", retryAt,
      runId: ledger.runs.find(run => run.routineId === removal.id && run.status === "started")?.runId });
    else if (removal) blocked.set(index, { status: "removal pending", attempts: removal.attempts ?? 0,
      lastError: removal.lastError ? firstErrorLine(removal.lastError) : null });
    else blocked.set(index, { status: "unresolved" });
  }
  if (!capped && [...blocked.values()].every(({ status }) => IN_USE.has(status) || status === NO_CONNECTOR)) return { routine: null, slot: vacant };
  return checking ? { checking } : null;
}

/** Every slot of this scope that a routine, a create, a removal or a launch holds. */
function takenSlots(ledger, scope) {
  const taken = new Set(ledger.pool.filter(row => row.environmentId === scope.environmentId).map(row => row.slot));
  for (const { slot } of [...ledger.intents, ...ledger.removal, ...ledger.launchClaims.filter(claimActive)]) {
    if (slot?.accountUuid === scope.accountUuid && slot.environmentId === scope.environmentId) taken.add(slot.slot);
  }
  const prefix = pooledName({ ...scope, slot: "" });
  for (const { name } of ledger.removal) if (name?.startsWith(prefix)) taken.add(Number(name.slice(prefix.length)));
  return taken;
}

function vacantSlot(ledger, scope, size) {
  const taken = takenSlots(ledger, scope);
  let slot = 1;
  while (taken.has(slot)) slot += 1;
  return slot <= size ? { ...scope, slot } : null;
}

/**
 * Without a pool size, a retired routine that is still on the account goes back to its slot, so it is reused instead
 * of replaced. `unacknowledgedAt` holds it until the provider's whole run list proves its last run ended.
 */
function restoreRetired(ledger, scope) {
  const reusable = ({ slot, reason, handedAt }) => slot && slot.accountUuid === scope.accountUuid && slot.environmentId === scope.environmentId
    && (reason === "abandoned-run" || reason === "retired-standing")
    && !beingRemoved(handedAt, Date.now()) && !ledger.pool.some(row => sameSlot(row, slot));
  for (const entry of ledger.removal.filter(reusable)) {
    ledger.removal = ledger.removal.filter(row => row !== entry);
    ledger.pool.push({ ...scope, slot: entry.slot.slot, id: entry.id, name: entry.name, createdAt: entry.createdAt ?? entry.recordedAt,
      connectors: entry.connectors ?? null, unacknowledgedAt: 1 });
  }
}

function dropRoutine(ledger, routine, slot) {
  if (slot) ledger.pool = ledger.pool.filter(row => row.id !== routine.id);
  else ledger.standing = null;
}

/** Keep the slot reserved until recorded cleanup proves the old routine gone. */
function retirePoolRoutine(ledger, routine, reason, source = "ledger") {
  const { id, name, accountUuid, environmentId, slot, connectors, createdAt } = routine;
  dropRoutine(ledger, routine, routine);
  ledger.removal = ledger.removal.filter(entry => entry.id !== id);
  queueRemoval(ledger, { id, name, reason, source, connectors, createdAt, slot: { accountUuid, environmentId, slot } });
}

export function poolBusy(slots = [], capped = true) {
  slots = slots.map(({ holder, ...slot }) => {
    if (!holder) return slot;
    const { program, writer, ticket, pid, acquiredAt } = holder;
    return { ...slot, holder: { program, writer, ticket, pid, acquiredAt } };
  });
  const states = slots.map(({ slot, status, retryAt, attempts, lastError, holder, runId }) =>
    `slot ${slot} ${status}${retryAt ? (status === NOT_CHECKED ? ", next retry " : " until ") + retryAt : ""}${runId ? ` (run ${runId})` : ""}${holder ? ` (${describeHolder(holder)})` : ""}${attempts === undefined ? "" : ` after ${attempts} attempt(s)${lastError ? `: ${lastError}` : ""}`}`).join(", ");
  const setting = `${CLAUDE_ROUTINE_POOL_CONFIG_KEY} in fleet config or set ${CLAUDE_ROUTINE_POOL_VAR} for this launch`;
  const detail = capped
    ? `Claude routine pool full: no available routine slot${states ? ` (${states})` : ""}. Increase ${setting} if more slots are needed.`
    : `No Claude routine is free${states ? ` (${states})` : ""}. Vibe adds one only when every existing routine is proved in use, because it cannot delete routines. Repeat the same request to check again, and abandon a named run that will never finish. To add routines without that proof, set ${setting} to the most routines you want.`;
  return Object.assign(new Error(`CLOUD_ROUTINE_POOL_BUSY: ${detail}`), {
    code: "CLOUD_ROUTINE_POOL_BUSY", validationLaunchRefusal: detail, slots, capped,
  });
}

/** The descriptors an allow list names, or null when the recorded ones do not hold every name. */
function allowedConnectors(standing, allowlist) {
  if (!Array.isArray(standing?.connectors)) return null;
  const allowed = allowlist.map((name) => standing.connectors.find((entry) => entry?.name?.toLowerCase() === name));
  return allowed.some((entry) => !entry) ? null : allowed;
}

const connectorsKey = allowlist => JSON.stringify([...allowlist].sort());

/**
 * Only a create answer shows the account's connectors, so a recorded absence holds for this long after that create.
 * Then one more create looks again, because the person may have connected it since. Nothing deletes the routine each
 * look adds, so after a second look that found nothing the next one waits a day.
 */
const CONNECTOR_RECHECK_MS = [60 * 60_000, 24 * 60 * 60_000];
const connectorLooks = (ledger, allowlist) => ledger.connectorRefreshes.filter(key => key === connectorsKey(allowlist)).length;
const connectorRecheckAt = (ledger, routine, allowlist) =>
  Date.parse(routine?.createdAt) + CONNECTOR_RECHECK_MS[connectorLooks(ledger, allowlist) > 1 ? 1 : 0];

/** A sized pool looks once: its retired routine keeps the slot until a person deletes it, so looking again would empty the pool. */
function connectorAbsent(ledger, routine, allowlist, once = false) {
  return connectorLooks(ledger, allowlist) > 0 && (once || connectorRecheckAt(ledger, routine, allowlist) > Date.now());
}

function refuseAbsentConnector(ledger, routine, allowlist, once = false) {
  const missing = allowlist.filter((name) => !routine?.connectors?.some((entry) => entry?.name?.toLowerCase() === name));
  const recheckAt = connectorRecheckAt(ledger, routine, allowlist);
  const next = once ? `then remove ${CLAUDE_ROUTINE_POOL_CONFIG_KEY} from fleet config, or unset ${CLAUDE_ROUTINE_POOL_VAR}, so vibe can add a routine that holds it`
    : `then launch again${recheckAt > Date.now() ? ` after ${new Date(recheckAt).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "long" })}, when vibe looks for it again` : ""}`;
  throw new Error(`approved connector ${missing.join(", ")} was not attached to the account; run refused. Connect it in Claude's connector settings, ${next}`);
}

/** The update body: this run's job_config plus its connector state. */
function updateBody(ccr, brief, connectors) {
  const body = { job_config: { ccr: { ...ccr, events: [userEvent(brief)] } } };
  return connectors.length === 0 ? { ...body, clear_mcp_connections: true } : { ...body, mcp_connections: connectors };
}

function confirmConnectors(updated, allowlist) {
  const names = updated?.trigger?.mcp_connections;
  if (allowlist.length === 0) {
    if (!Array.isArray(names) || names.length !== 0) throw new Error("Claude routine connector clearing was not confirmed; run refused");
    return;
  }
  if (JSON.stringify(names?.map((entry) => entry.name?.toLowerCase())) !== JSON.stringify(allowlist)) throw new Error("Claude routine connector state did not match the explicit allow list; run refused");
}

/**
 * Claim one slot locally, then observe and launch through that slot outside the ledger lock.
 * A peer can claim another slot while provider calls or receipt callbacks are in progress.
 */
export async function runOnStanding({ remote, home = os.homedir(), environment, waitMs, account = currentClaudeIdentity,
  pool, onRetry, holder, inspection = poolInspection(), report = line => process.stderr.write(line + "\n"), ...options }) {
  const identity = pool || readLedger(home).environmentPin ? account({ home }) : null;
  const owner = routineOwner(holder);
  const blocked = new Map();
  const deferred = new Map();
  const skipped = (slot, reason) => inspection.skipped(slot, reason, report);
  const round = inspection.round();
  const capped = pool?.size !== Infinity;
  let checkingUntil;
  const inspect = (routine, binding, wanted, complete, tokens, runs) => round.read(routine, owner.token, binding, wanted, complete, tokens, remote, runs);
  if (pool) inspection.start(report);
  const deadline = Date.now() + Math.max(0, waitMs);
  const mutate = (update) => withRoutineLock(home, waitMs, () => {
    const ledger = readLedger(home);
    if (!ledger.launchClaims.some(claim => claim.token === owner.token)) throw new Error("Cloud routine launch claim was lost");
    const result = update(ledger);
    writeLedger(home, ledger);
    return result;
  }, holder);
  const input = { ...options, home, remote, environment, waitMs, mutate, capped };
  for (;;) {
    const { ledger, selection, standingClaim } = await withRoutineLock(home, pool ? waitMs : Math.max(0, deadline - Date.now()), () => {
      const ledger = readLedger(home);
      requireLedgerPin(ledger, environment, identity);
      const standingClaim = pool ? null : slotClaim(ledger);
      if (standingClaim) return { standingClaim };
      let selection;
      if (pool) {
        const scope = poolScope(ledger, pool, environment, identity);
        if (!capped) restoreRetired(ledger, scope);
        selection = firstFreeSlot(ledger, scope, pool.size, blocked, deferred, inspection.checks, options.allowlist);
        if (selection?.routine && selection.routine.lastSelector !== inspection.selector) {
          inspection.forget(selection.routine.id);
          selection.routine.lastSelector = inspection.selector;
        }
      } else {
        selection = { routine: ledger.standing };
      }
      if (selection && !selection.checking) {
        claimSlot(ledger, owner, selection.slot, !selection.routine);
        writeLedger(home, ledger);
      }
      return { ledger, selection };
    }, holder);
    if (standingClaim) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw routineBusy(standingClaim, "standing routine launch in progress");
      await delay(Math.min(LOCK_POLL_MS, remaining));
      continue;
    }
    if (selection?.checking) {
      checkingUntil ??= Math.min(deadline, Date.now() + PEER_CHECK_MS);
      if (Date.now() < checkingUntil) {
        for (const [slot, detail] of blocked) if (detail.holder) blocked.delete(slot);
        await delay(PEER_CHECK_POLL_MS);
        continue;
      }
    }
    for (const [slot, detail] of blocked) skipped(slot, detail.status);
    if (!selection || selection.checking) {
      const slots = [...blocked].sort(([a], [b]) => a - b).map(([slot, detail]) => ({ slot, ...detail }));
      throw poolBusy(slots, capped);
    }
    const { routine, slot } = selection;
    let failure;
    try {
      if (pool && routine) {
        const { ended, history, ...observed } = await poolSlotStatus(ledger, routine, home, deferred.has(slot.slot) ? inspect : null);
        if (ended?.length) await mutate(current => {
          for (const run of ended) {
            const saved = current.runs.find(row => row.routineId === run.routineId && row.runId === run.runId && row.launchToken === run.launchToken && row.status === "started");
            if (saved) saved.status = run.status;
          }
        });
        if (observed.status === "deferred") {
          deferred.set(slot.slot, history);
          continue;
        }
        if (observed.status !== "available") {
          blocked.set(slot.slot, observed);
          // Growth needs proof for every slot, so a slot proved in use gives the next check a full time budget.
          if (!capped && IN_USE.has(observed.status)) round.extend();
          continue;
        }
        await mutate(current => { current.launchClaims.find(claim => claim.token === owner.token).launching = true; });
      }
      for (const pending of deferred.keys()) {
        if (pending !== slot?.slot) skipped(pending, `slot ${slot?.slot} is free`);
      }
      return await runOnRoutine(ledger, routine, input, slot);
    } catch (error) {
      if (!slot || error.code !== "CLOUD_ROUTINE_HOURLY_LIMIT" || !error.routineId) {
        failure = error;
        throw error;
      }
      const retryAfter = routineRetryAfter(error.cause);
      await mutate(ledger => {
        const saved = ledger.pool.find(row => row.id === error.routineId);
        if (saved) saved.retryAfter = retryAfter;
      });
      blocked.set(slot.slot, { status: "cooling-down", retryAt: new Date(retryAfter).toISOString() });
    } finally {
      try {
        await mutate(ledger => { ledger.launchClaims = ledger.launchClaims.filter(claim => claim.token !== owner.token); });
      } catch (error) {
        // A failed ledger write can also prevent claim cleanup. Keep the original error's recovery metadata.
        if (!failure) {
          error.launchUncertain = true;
          throw error;
        }
      }
    }
    await onRetry?.();
  }
}

async function runOnRoutine(ledger, standing, options, slot) {
  const { remote, mutate, environment, ccr, brief: originalBrief, allowlist = [], label, waitMs, requestKey, beforeRun, afterRun } = options;
  let brief = originalBrief;
  const wanted = connectorsKey(allowlist);
  // A launch that starts with one look on record adds the second.
  const looks = Math.min(2, connectorLooks(ledger, allowlist) + 1);
  const recordRefresh = current => { while (connectorLooks(current, allowlist) < looks) current.connectorRefreshes.push(wanted); };
  const noDetails = standing && allowlist.length > 0 && !Array.isArray(standing.connectors);
  const lookOnce = Boolean(slot && options.capped);
  const staleDetails = standing && allowlist.length > 0 && !noDetails && !allowedConnectors(standing, allowlist) && !connectorAbsent(ledger, standing, allowlist, lookOnce);
  if (noDetails || staleDetails) {
    // Only a create answer carries the account's connector details: make one replacement with them attached and
    // queue the old routine. Recorded details that lack a connector are refreshed as `connectorAbsent` allows.
    const retired = await mutate(current => {
      if (staleDetails && connectorAbsent(current, standing, allowlist, lookOnce)) return false;
      if (staleDetails) recordRefresh(current);
      if (slot) retirePoolRoutine(current, standing, "retired-standing");
      else retireStanding(current);
      return true;
    });
    if (retired) {
      if (slot) throw poolBusy([{ slot: slot.slot, status: "unresolved" }], options.capped);
      standing = null;
    }
  }
  const create = async () => {
    const created = await createStanding(options, slot);
    // Without a pool size this answer is the proof that keeps the next launch from adding another routine for nothing.
    if (!lookOnce && allowlist.length > 0 && !allowedConnectors(created, allowlist)) await mutate(recordRefresh);
    return created;
  };
  standing ??= await create();
  const changeRoutine = (change) => mutate(current => change(slot ? current.pool.find(row => row.id === standing.id) : current.standing));
  // An allow-listed connector is set on the same routine through update; one a fresh create did not attach is refused.
  const connectorsFor = (routine) => {
    if (allowlist.length === 0) return [];
    const allowed = allowedConnectors(routine, allowlist);
    if (!allowed) refuseAbsentConnector(ledger, routine, allowlist, lookOnce);
    return allowed;
  };
  const owner = slot ?? ledger.environmentPin;
  const binding = owner ? { accountUuid: owner.accountUuid, environmentId: environment.id,
    ...(owner.organizationUuid ? { organizationUuid: owner.organizationUuid } : {}) } : {};
  const launch = beforeRun ? {launchToken:randomUUID(), startedAt:new Date().toISOString(), program: holder?.program ?? null, ...binding} : null;
  if (launch) brief = brief.replace(/^[^\n]*/, opening =>
    opening + "\nRecord this exact line at the start of the run log:\nVIBE_VALIDATION_LAUNCH " + launch.launchToken);
  const updateStanding = () => {
    const body = { ...updateBody(ccr, brief, connectorsFor(standing)), ...(slot ? { name: pooledName(slot) } : {}) };
    try { return remote("update", { trigger_id: standing.id, body }); }
    catch (error) { throw noteLaunchRefusal(error); }
  };
  let updated;
  try { updated = updateStanding(); }
  catch (error) {
    if (error?.httpStatus !== 404) throw error;
    // The standing routine is gone from the account: that is its proof of removal; make a new one.
    await mutate(current => {
      current.removed.push({ id: standing.id, provedAt: new Date().toISOString() });
      dropRoutine(current, standing, slot);
    });
    standing = await create();
    updated = updateStanding();
  }
  confirmConnectors(updated, allowlist);
  await beforeRun?.({...launch,routineId:standing.id});
  // Validation has a launch reservation. A pooled dispatch uses this marker
  // to hold the slot if the provider accepts the run but its reply is lost.
  const trackDispatch = slot && !beforeRun;
  if (trackDispatch) {
    await changeRoutine(row => { row.unacknowledgedAt = Date.now(); });
  }
  let started;
  try { started = remote("run", { trigger_id: standing.id }); }
  catch (error) {
    if (trackDispatch && (nothingSent(error) || [400,401,403,404,429].includes(error.httpStatus) || isLaunchLimit(error))) {
      await changeRoutine(row => { delete row.unacknowledgedAt; });
    }
    if (error.httpStatus === RATE_LIMITED && (!slot || isRoutineLimit(error))) throw hourlyLimit(error, standing.id);
    if (slot && error.httpStatus === undefined && isLaunchLimit(error) && isRoutineLimit(error)) throw hourlyLimit(error, standing.id);
    if (error.httpStatus === RATE_LIMITED) throw noteLaunchRefusal(error);
    // A recognizable provider refusal proves no run was accepted. An ambiguous transport failure still needs recovery.
    if (isLaunchLimit(error)) throw noteLaunchRefusal(error);
    if (!nothingSent(error) && ![400,401,403,404].includes(error.httpStatus)) error.launchUncertain = true;
    throw error;
  }
  const runId = started?.run_id ?? started?.run?.id ?? started?.session_id;
  if (!runId) throw Object.assign(new Error("RemoteTrigger run returned no run or session id"),{code:"CLOUD_RUN_NOT_CREATED"});
  const sessionId = started?.session_id ?? null;
  // The acknowledged run goes on the caller's reservation first; a failure there still leaves the ledger row.
  let unrecorded;
  try { await afterRun?.({ ...launch, routineId: standing.id, runId, sessionId }); } catch (error) { unrecorded = error; }
  try {
    await mutate(current => {
      const row = slot ? current.pool.find(row => row.id === standing.id) : current.standing;
      delete row.unacknowledgedAt;
      delete row.adopting;
      current.runs.push({ runId, sessionId, routineId: standing.id, ...(slot ? { poolSlot: slot.slot } : {}),
        ...binding, ...(launch ? {launchToken:launch.launchToken} : {}), label: label ?? null, program: holder?.program ?? null,
        startedAt: new Date().toISOString(), status: "started", maxWallMs: waitMs, ...(requestKey ? { requestKey } : {}) });
    });
  } catch (error) { error.launchUncertain = true; throw error; }
  if (unrecorded) { unrecorded.launchUncertain = true; throw unrecorded; }
  return { routineId: standing.id, runId, sessionId, slot: slot?.slot };
}

/** Restore the nonce-proven launch to the same account ledger before a recovered report is imported. */
export async function restoreValidationRun(home,entry,run,waitMs) {
  const launch = entry.launch;
  if (!launch?.launchToken || run.launchToken !== launch.launchToken || run.routineId !== launch.routineId) return;
  await withRoutineLock(home,waitMs,() => {
    const ledger = readLedger(home);
    const owner = ledger.pool.find(row => row.id === launch.routineId) ?? ledger.environmentPin;
    if (launch.accountUuid !== owner?.accountUuid || launch.environmentId !== owner?.environmentId ||
        launch.organizationUuid !== owner?.organizationUuid) return;
    if (ledger.runs.some(row => row.runId === run.runId && row.routineId === run.routineId)) return;
    ledger.runs.push({...launch,runId:run.runId,sessionId:run.sessionId,requestKey:entry.key,status:"started",maxWallMs:waitMs});
    writeLedger(home,ledger);
  });
}

/** Mark a recorded run imported, abandoned or finished; an unknown run id changes nothing. */
export async function markRun(home, runId, status, waitMs, routineId, holder) {
  return withRoutineLock(home, waitMs, () => {
    const ledger = readLedger(home);
    const matches = ledger.runs.filter(entry => entry.runId === runId && (!routineId || entry.routineId === routineId));
    if (matches.length !== 1) return false;
    const [run] = matches;
    const claim = abandonmentConflict(ledger, run, status);
    if (claim) throw routineBusy(claim, "cloud routine launch in progress");
    finishRun(ledger, run, status, new Date().toISOString());
    writeLedger(home, ledger);
    return true;
  }, holder);
}

/** An old receipt cannot retire the routine of a newer run or one being submitted. */
function abandonedPoolRoutine(ledger, run, status) {
  if (status !== "abandoned" || ledger.runs.findLast(row => row.routineId === run.routineId) !== run) return null;
  return ledger.pool.find(row => row.id === run.routineId);
}

function abandonmentConflict(ledger, run, status) {
  const routine = abandonedPoolRoutine(ledger, run, status);
  return routine ? slotClaim(ledger, routine) : null;
}

function finishRun(ledger, run, status, updatedAt) {
  Object.assign(run, { status, updatedAt });
  const pooled = abandonedPoolRoutine(ledger, run, status);
  // Abandon ends our ownership while the provider may still be running.
  if (pooled) retirePoolRoutine(ledger, pooled, "abandoned-run");
}

/** Every Git metadata folder of the repository holding `worktree`: the common one and each linked worktree's. */
function gitDirs(worktree) {
  const result = spawnSync("git", ["-C", worktree, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8", timeout: 30_000 });
  if (result.status !== 0) return [];
  const common = result.stdout.trim();
  const linked = path.join(common, "worktrees");
  let names = [];
  try { names = readdirSync(linked); } catch { /* no linked worktrees */ }
  return [common, ...names.map((name) => path.join(linked, name))];
}

function archivedRoutineIds(ledger) {
  return new Set(Object.values(ledger.environmentAccounts).flatMap(({ standing, pool = [], removal, removed, runs }) =>
    [standing?.id, ...pool.map(({ id }) => id), ...removal.map(({ id }) => id), ...removed.map(({ id }) => id), ...runs.map(({ routineId }) => routineId)]));
}

/** Terminal Claude receipts in this repository, including its linked worktrees. */
function terminalReceipts(worktree) {
  if (typeof worktree !== "string" || !worktree) return [];
  const found = [];
  for (const dir of gitDirs(worktree)) {
    let files = [];
    try { files = readdirSync(dir).filter((name) => RECEIPT_NAME.test(name)); } catch { continue; }
    for (const name of files) {
      try {
        const file = path.join(dir, name);
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.size > RECEIPT_BYTES) continue;
        const receipt = JSON.parse(readFileSync(file, "utf8"));
        // A run still in flight keeps its routine until it ends; poll reads that routine's runs.
        if (receipt?.provider === "claude" && ROUTINE_ID.test(receipt.routineId ?? "")
            && (TERMINAL.has(receipt.status) || receipt.status === "imported")) {
          found.push({ receipt, name });
        }
      } catch { /* an unreadable receipt names nothing */ }
    }
  }
  return found;
}

/** A terminal receipt can outlive the poller that would have marked its exact run. */
function reconcileTerminalReceipts(ledger, receipts, at) {
  for (const { receipt } of receipts) {
    const id = receipt.runId ?? receipt.taskId ?? receipt.sessionId;
    if (!id) continue;
    const matches = ledger.runs.filter(run => run.routineId === receipt.routineId && run.runId === id
      && (!run.sessionId || !receipt.sessionId || run.sessionId === receipt.sessionId));
    if (matches.length === 1 && matches[0].status === "started" && !abandonmentConflict(ledger, matches[0], receipt.status)) {
      finishRun(ledger, matches[0], receipt.status, at);
    }
  }
}

function notFound(remote, id) {
  try { remote("get", { trigger_id: id }); return { gone: false, error: null }; }
  catch (error) { return error?.httpStatus === 404 ? { gone: true, error: null } : { gone: false, error: String(error?.message ?? error).split("\n")[0] }; }
}

/** Provider reads use the observed IDs. Fresh ledger state decides where the answers still apply. */
function inspectRemovals(ledger, remote) {
  return new Map(ledger.removal.map(({ id }) => [id, notFound(remote, id)]));
}

/**
 * Drop every queued routine `get` proves gone. A Chrome removal attempt (`attempts`, `lastAttemptAt`, which the
 * backoff reads) is counted only on an entry `counted` names, after the Chrome run had it; a check with no
 * Chrome run (`routines --confirm`) records only `lastCheckedAt`.
 */
function prove(ledger, observations, { counted = () => false, at = new Date() } = {}) {
  const proved = [];
  const now = at.toISOString();
  ledger.removal = ledger.removal.filter((entry) => {
    const observation = observations.get(entry.id);
    if (!observation) return true;
    const { gone, error } = observation;
    if (gone) {
      proved.push(entry.id);
      ledger.removed.push({ id: entry.id, provedAt: now });
      return false;
    }
    entry.lastCheckedAt = now;
    if (counted(entry)) delete entry.handedAt;
    if (counted(entry)) Object.assign(entry, { attempts: (entry.attempts ?? 0) + 1, lastAttemptAt: now, lastError: error ?? "the routine still answers get" });
    return true;
  });
  return proved;
}

/** True while a failed removal's backoff window is open: 30 minutes, doubling per attempt, at most a day. */
function inBackoff(entry, now) {
  const last = Date.parse(entry.lastAttemptAt ?? "");
  if (!(entry.attempts > 0) || !Number.isFinite(last)) return false;
  return now - last < Math.min(BACKOFF_BASE_MS * 2 ** (entry.attempts - 1), BACKOFF_MAX_MS);
}

/**
 * A run on that routine that has not ended: the routine is kept until it does, like a legacy receipt in flight. A
 * run still marked started past its wall time ended unmarked (its poll gave up), so it no longer holds the routine.
 */
function inFlightUntil(ledger, id, now) {
  let deadline = now;
  for (const run of ledger.runs) {
    if (run.routineId !== id || run.status !== "started") continue;
    const end = Date.parse(run.startedAt ?? "") + (Number.isFinite(run.maxWallMs) ? run.maxWallMs : RUN_WALL_MS);
    if (end > deadline) deadline = end;
  }
  return deadline > now ? new Date(deadline).toISOString() : null;
}

/** True while a Chrome removal run may still be deleting the routine. A run that never reported back expires. */
function beingRemoved(handedAt, now) {
  return now - Date.parse(handedAt ?? "") < 2 * REMOVAL_MS;
}

/** The first prompt a listed routine carries, in either body form the API returns. */
function firstPrompt(routine) {
  const text = (content) => typeof content === "string" ? content : Array.isArray(content) ? content.map((item) => item?.text ?? "").join("") : "";
  return [
    text(routine?.job_config?.ccr?.events?.[0]?.data?.message?.content),
    text(routine?.session_request?.events?.[0]?.payload?.message?.content),
    typeof routine?.derived_state?.prompt === "string" ? routine.derived_state.prompt : "",
  ];
}

function processGone(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return true;
  try { process.kill(pid, 0); return false; } catch (error) { return error?.code !== "EPERM"; }
}

function staleIntents(ledger, now) {
  return ledger.intents.filter(intent => !slotClaim(ledger, intent.slot) &&
    (processGone(intent.pid) || now - Date.parse(intent.requestedAt ?? "") > STALE_INTENT_MS));
}

/** Recover only the still-stale intents covered by the provider inventory. An incomplete list cannot clear a pooled intent. */
function resolveIntents(ledger, { listed, tokens }, now) {
  if (!listed) return;
  const stale = staleIntents(ledger, now).filter(intent => tokens.has(intent.token));
  const routines = listed?.data ?? [];
  const complete = Array.isArray(listed?.data) && listed.has_more === false;
  for (const intent of stale) {
    const line = `${TOKEN_LINE} ${intent.token}`;
    const routine = routines.find((item) => firstPrompt(item).some((prompt) => prompt.trim() === line));
    if (!ROUTINE_ID.test(routine?.id ?? "")) {
      intent.lookups = (intent.lookups ?? 0) + 1;
      if ((!intent.slot && intent.lookups >= INTENT_LOOKUPS) || (complete && now - Date.parse(intent.requestedAt ?? "") > SETTLED_INTENT_MS)) {
        ledger.intents = ledger.intents.filter((entry) => entry.token !== intent.token);
      }
      continue;
    }
    ledger.intents = ledger.intents.filter((entry) => entry.token !== intent.token);
    if (ledger.standing?.id === routine.id || ledger.pool.some(row => row.id === routine.id)) continue;
    if (intent.slot) {
      if (!ledger.pool.some(row => sameSlot(row, intent.slot))) {
        ledger.pool.push({ ...intent.slot, id: routine.id, name: intent.name, createdAt: intent.requestedAt,
          connectors: Array.isArray(routine.mcp_connections) ? routine.mcp_connections : null });
        ledger.removal = ledger.removal.filter(entry => entry.id !== routine.id);
      } else queueRemoval(ledger, { id: routine.id, name: intent.name, reason: "lost-create", source: "ledger intent", slot: intent.slot });
      continue;
    }
    if (!ledger.standing) {
      ledger.standing = {
        id: routine.id, name: ROUTINE_NAME, environmentId: routine.job_config?.ccr?.environment_id ?? null, createdAt: intent.requestedAt,
        connectors: Array.isArray(routine.mcp_connections) ? routine.mcp_connections : null,
      };
      ledger.removal = ledger.removal.filter((entry) => entry.id !== routine.id);
    } else queueRemoval(ledger, { id: routine.id, name: ROUTINE_NAME, reason: "lost-create", source: "ledger intent" });
  }
}

/** The removal brief: only the given recorded ids, each on its own routine page, nothing else touched. */
function removalBrief(entries) {
  // The name comes from the account (a routine's own name): quoted as JSON, so it stays one quoted value.
  const lines = entries.map(({ id, name }) => `- ${id}: open https://claude.ai/code/routines/${id}; its name should be ${JSON.stringify(name ?? ROUTINE_NAME)}`);
  return [
    "Delete these Claude Code routines, which vibe created and recorded, in the Chrome browser that is already signed in to claude.ai. Use only the Chrome tools.",
    lines.join("\n"),
    "For each one: open its page; if the page does not show a routine with that id, or shows another name, leave it and go to the next. Otherwise use the page's Delete for that routine and confirm it. Do nothing else: do not open, change, run or delete any other routine, page or setting, and never sign in, create an account or type a credential.",
    "End with one line per id: REMOVED <id>, or LEFT <id> <why>.",
  ].join("\n\n") + "\n";
}

/** What Claude said in its JSON output, or the output itself. */
function reportedText(stdout) {
  try {
    const { result, errors } = capturedJson(stdout);
    return String(result ?? errors?.join("; ") ?? stdout);
  } catch { return stdout; }
}

/**
 * The removal executor (operator ruling q5, option B): one headless `claude -p --chrome` confined to the Claude in
 * Chrome tools removal needs (see CHROME above), run from the system temp folder, given only the recorded ids on
 * stdin and bounded by its own timeout. A run that cannot start, fails or times out (no Chrome connection
 * included) is a removal failure; the sweep trusts only `get` afterwards either way.
 */
export function chromeRemoval({ claude = "claude", cwd = os.tmpdir(), run = spawnSync, timeoutMs = REMOVAL_MS } = {}) {
  return async (entries) => {
    const recorded = entries.filter((entry) => ROUTINE_ID.test(entry?.id ?? ""));
    if (recorded.length === 0) return;
    const args = ["-p", "--no-session-persistence", "--chrome", ...ISOLATED_ARGS, "--tools", "",
      "--permission-mode", "dontAsk", "--allowedTools", CHROME_ALLOWED, "--disallowedTools", CHROME_DENIED, "--output-format", "json"];
    const result = run(claude, args, { cwd, input: removalBrief(recorded), encoding: "utf8", timeout: timeoutMs, killSignal: "SIGTERM", maxBuffer: 8 * 1024 * 1024, stdio: ["pipe", "pipe", "pipe"] });
    recordHelperCall({ action: "routine removal", result });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`claude --chrome exited ${result.status ?? result.signal}: ${firstLine(result.stderr || reportedText(result.stdout))}`);
  };
}

/** No executor: queued routines are only proved by `get` (`routines --confirm`). */
export const NO_EXECUTOR = null;

/** Retire a standing routine only if no new launch or run has changed the provider evidence. */
function standingWitness(ledger) {
  if (!ledger.standing || slotClaim(ledger)) return null;
  return JSON.stringify([ledger.standing, ledger.runs.filter(row => row.routineId === ledger.standing.id)]);
}

/**
 * Resolve lost creates, queue legacy routines, drop the ones `get` proves gone, hand the rest to the executor
 * (except one still serving a run, or inside its backoff window), prove again, and record each failure for the
 * next run. Never throws: a removal problem never stops a cloud run.
 */
export async function sweepRemovals({ home = os.homedir(), remote, worktree, executor = chromeRemoval(), waitMs = 60_000,
  now = Date.now, stderr = (line) => process.stderr.write(`${line}\n`), account = currentClaudeIdentity, pool, environment, holder } = {}) {
  const outcome = { proved: [], pending: 0 };
  let failure = null;
  try {
    const snapshot = readLedger(home);
    const identity = pool || snapshot.environmentPin ? account({ home }) : null;
    requireLedgerPin(snapshot, null, identity);
    const receipts = terminalReceipts(worktree);
    const checkedAt = now();
    const intents = { tokens: new Set(staleIntents(snapshot, checkedAt).map(intent => intent.token)), listed: null };
    if (intents.tokens.size > 0) {
      try { intents.listed = remote("list", {}); } catch { /* No inventory means the intents stay recorded. */ }
    }
    const prepare = ledger => {
      requireLedgerPin(ledger, null, identity);
      if (pool && environment) poolScope(ledger, pool, environment, identity);
      resolveIntents(ledger, intents, checkedAt);
      // An older installed launcher may have interpreted a pooled receipt as
      // a disposable legacy routine. Active pool ownership wins that claim.
      const pooled = new Set(ledger.pool.map(row => row.id));
      ledger.removal = ledger.removal.filter(entry => !pooled.has(entry.id));
      reconcileTerminalReceipts(ledger, receipts, new Date(checkedAt).toISOString());
      const archived = archivedRoutineIds(ledger);
      for (const { receipt, name } of receipts) {
        if (!archived.has(receipt.routineId)) queueRemoval(ledger, {
          id: receipt.routineId, name: legacyRoutineName(name), reason: "legacy-receipt", source: name,
        });
      }
    };
    prepare(snapshot);
    // A pooled caller can retire the legacy standing routine, but cannot retire another caller's pool slots.
    const standing = pool && environment ? standingWitness(snapshot) : null;
    const retire = standing && routineStatus(snapshot, snapshot.standing.id, { home, remote }).status === "available"
      && providerRoutineStatus(remote, snapshot.standing.id).status === "available";
    if (retire) retireStanding(snapshot);
    const observations = inspectRemovals(snapshot, remote);
    const initial = await withRoutineLock(home, waitMs, () => {
      const ledger = readLedger(home);
      prepare(ledger);
      if (retire && standingWitness(ledger) === standing) retireStanding(ledger);
      const proved = prove(ledger, observations, { at: new Date(checkedAt) });
      const due = ledger.removal.filter(entry => observations.has(entry.id) && !beingRemoved(entry.handedAt, checkedAt) &&
        !inFlightUntil(ledger, entry.id, checkedAt) && !inBackoff(entry, checkedAt));
      if (executor) for (const entry of due) entry.handedAt = new Date(checkedAt).toISOString();
      const queued = due.map(({ id, name }) => ({ id, name, url: `https://claude.ai/code/routines/${id}` }));
      writeLedger(home, ledger);
      return { queued, proved, pending: pendingCount(ledger) };
    }, holder, { sweep: true });
    const { queued } = initial;
    outcome.proved.push(...initial.proved);
    outcome.pending = initial.pending;
    if (queued.length > 0 && executor) {
      try { await executor(queued); } catch (error) { failure = firstErrorLine(error); }
      const handed = new Set(queued.map(({ id }) => id));
      const afterRemoval = readLedger(home);
      requireLedgerPin(afterRemoval, null, identity);
      const confirmed = inspectRemovals(afterRemoval, remote);
      const checked = await withRoutineLock(home, waitMs, () => {
        const ledger = readLedger(home);
        requireLedgerPin(ledger, null, identity);
        const proved = prove(ledger, confirmed, { counted: entry => handed.has(entry.id), at: new Date(now()) });
        if (failure) for (const entry of ledger.removal) if (handed.has(entry.id)) entry.lastError = failure;
        writeLedger(home, ledger);
        return { proved, pending: pendingCount(ledger) };
      }, holder, { sweep: true });
      outcome.proved.push(...checked.proved);
      outcome.pending = checked.pending;
    }
  } catch (error) {
    failure = firstErrorLine(error);
    try { outcome.pending = pendingCount(readLedger(home)); } catch { /* the line below still reports what is known */ }
  }
  if (outcome.pending > 0 || failure) stderr(pendingLine(outcome.pending) + (failure ? `; ${failure}` : ""));
  return outcome;
}

/**
 * Queue routine `id` for removal after one `get` shows a name starting "vibe cloud worker" (a routine made for
 * vibe outside a cloud run, such as a probe); its name goes into the removal brief like every entry. It is never
 * made standing, and a retired standing routine stops being one. A routine `get` answers 404 for is already gone:
 * nothing is recorded and `{ gone: true }` is returned.
 */
export async function retireRoutine({ home = os.homedir(), remote, id, waitMs = 60_000 }) {
  if (!ROUTINE_ID.test(id ?? "")) throw new Error("a routine id is required");
  let trigger;
  try {
    const answer = remote("get", { trigger_id: id });
    trigger = answer?.trigger ?? answer;
  } catch (error) {
    if (error?.httpStatus === 404) return { id, gone: true };
    throw error;
  }
  if (typeof trigger?.name !== "string" || !trigger.name.startsWith(ROUTINE_NAME)) throw new Error(`routine ${id} is not named ${ROUTINE_NAME}`);
  return withRoutineLock(home, waitMs, () => {
    const ledger = readLedger(home);
    const target = ledger.pool.find(row => row.id === id);
    const claim = target || ledger.standing?.id === id ? slotClaim(ledger, target) : null;
    if (claim) throw routineBusy(claim, "cloud routine launch in progress");
    if (ledger.standing?.id === id) retireStanding(ledger);
    else {
      const pooled = ledger.pool.find(row => row.id === id);
      if (pooled) retirePoolRoutine(ledger, pooled, "retired", "routines --retire");
      else queueRemoval(ledger, { id, name: trigger.name, reason: "retired", source: "routines --retire" });
    }
    writeLedger(home, ledger);
    return { id, gone: false, name: trigger.name };
  });
}

/** Record routine `id` as this machine's standing routine after `get` shows it is named "vibe cloud worker". */
export async function adoptStanding({ home = os.homedir(), remote, id, waitMs = 60_000, pool, account = currentClaudeIdentity }) {
  if (!ROUTINE_ID.test(id ?? "")) throw new Error("a routine id is required");
  const answer = remote("get", { trigger_id: id });
  const trigger = answer?.trigger ?? answer;
  if (!pool) return withRoutineLock(home, waitMs, () => {
    const ledger = readLedger(home);
    if (trigger?.name !== ROUTINE_NAME) throw new Error(`routine ${id} is not named ${ROUTINE_NAME}`);
    const active = slotClaim(ledger, ledger.pool.find(row => row.id === id));
    if (active) throw routineBusy(active, "cloud routine launch in progress");
    if (ledger.pool.some(row => row.id === id)) throw new Error("Adopt this routine using the Claude routine pool.");
    if (ledger.standing?.id !== id) retireStanding(ledger);
    ledger.standing = { id, name: ROUTINE_NAME, environmentId: trigger.job_config?.ccr?.environment_id ?? null, createdAt: trigger.created_at ?? new Date().toISOString(), connectors: null };
    ledger.removal = ledger.removal.filter((entry) => entry.id !== id);
    writeLedger(home, ledger);
    return ledger;
  });

  const identity = account({ home });
  const owner = routineOwner();
  const { ledger, rename } = await observeLedger(home, waitMs, owner, ledger => {
    const environmentId = trigger?.job_config?.ccr?.environment_id;
    const scope = poolScope(ledger, pool, { id: environmentId }, identity);
    if (!/^env_[A-Za-z0-9]+$/.test(environmentId ?? "") || archivedRoutineIds(ledger).has(id)) {
      throw new Error("cannot adopt a routine with an unverified environment or another account's ownership");
    }
    const recorded = ledger.pool.find(row => row.id === id);
    const slot = recorded ?? vacantSlot(ledger, scope, pool.size);
    if (!slot || slotClaim(ledger, slot) || (ledger.standing?.id === id && slotClaim(ledger))) throw poolBusy([], pool.size !== Infinity);
    const name = pooledName(slot);
    if (trigger.name !== ROUTINE_NAME && trigger.name !== name) throw new Error("routine name does not match this account, environment and slot");
    if ((!recorded || trigger.name !== name) &&
        (routineStatus(ledger, id, { home, remote }).status !== "available" || providerRoutineStatus(remote, id).status !== "available")) throw poolBusy([], pool.size !== Infinity);
    if (ledger.standing?.id === id) ledger.standing = null;
    const owned = recorded ?? { ...slot, id, name, createdAt: trigger.created_at ?? new Date().toISOString(), connectors: null };
    if (!recorded) ledger.pool.push(owned);
    ledger.removal = ledger.removal.filter(entry => entry.id !== id);
    if (trigger.name === name) {
      delete owned.adopting;
      return { ledger, rename: null };
    }
    owned.adopting = true;
    delete owned.lastSelector;
    claimSlot(ledger, owner, slot, false);
    return { ledger, rename: name };
  });
  if (!rename) return ledger;

  let renamed = false;
  let current;
  try {
    const updated = remote("update", { trigger_id: id, body: { name: rename } });
    if ((updated?.trigger ?? updated)?.name !== rename) throw new Error("Claude routine rename could not be verified");
    renamed = true;
  } finally {
    current = await withRoutineLock(home, waitMs, () => {
      const ledger = readLedger(home);
      if (renamed) delete ledger.pool.find(row => row.id === id).adopting;
      ledger.launchClaims = ledger.launchClaims.filter(claim => claim.token !== owner.token);
      writeLedger(home, ledger);
      return ledger;
    }, owner);
  }
  return current;
}

/** Claude refused the run as rate-limited, so no run started: name the documented cap and when to retry. */
function hourlyLimit(cause, routineId) {
  return Object.assign(new Error(`CLOUD_ROUTINE_HOURLY_LIMIT: Claude refused the run as rate-limited (HTTP ${RATE_LIMITED}). A routine may start ${ROUTINE_RUNS_PER_HOUR} runs an hour (https://code.claude.com/docs/en/routines, "Usage and limits"); no run started. Retry the same request after the hour's oldest run ages out`), { code: "CLOUD_ROUTINE_HOURLY_LIMIT", routineId, validationLaunchRefusal: cause.providerMessage || cause.message, cause });
}

function isRoutineLimit(error) {
  const detail = error.providerMessage || error.message;
  if (/(?:account|organi[sz]ation)[ -](?:wide|level|api|hourly)|(?:account|organi[sz]ation).*?\b100\b/i.test(detail)) return false;
  return error.code === "CLOUD_ROUTINE_HOURLY_LIMIT"
    || /(?:scheduled task|routine).*?(?:too many|hourly|per hour)|(?:too many|hourly|per hour).*?(?:scheduled task|routine)/i.test(detail);
}

function routineRetryAfter(error) {
  const delay = /try again in\s+(?:(\d+)m\s*)?(?:(\d+)s)?/i.exec(error.providerMessage || error.message);
  const seconds = delay ? Number(delay[1] ?? 0) * 60 + Number(delay[2] ?? 0) : 3600;
  return Date.now() + (seconds || 3600) * 1000;
}
