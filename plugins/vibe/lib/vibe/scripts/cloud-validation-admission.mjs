import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { processIdentityStatus, readProcessIdentity } from "../../../shared/process-identity.mjs";
import { acquire, release } from "./e2e-lock.mjs";
import { regularJson, writeAtomic } from "./owned-state.mjs";
import { claudeRunState } from "./cloud-receipts.mjs";

// An accepted run logs its launch marker within minutes. Past this window a launch whose launcher is gone, that no
// provider run acknowledged and that every provider read proved absent is reclaimed, so the same request can launch again.
export const LAUNCH_WINDOW_MS = 10 * 60 * 1000;
const BUSY = "CLOUD_VALIDATION_QUEUE_TIMEOUT";
// The lock wait every queue change gets at least, so a request past its deadline still leaves the queue.
const LOCK_WAIT_FLOOR_MS = 5_000;
const TERMINAL = new Set(["completed", "failed", "canceled", "cancelled", "archived"]);
// Recovery's answers when the provider proves nothing: every read succeeded, or a read threw.
const UNPROVEN = new Set(["unknown", "unreadable"]);

function queuesDir(home) { return path.join(home, ".codex", "vibe", "cloud", "validation-queues"); }

/** Find stored reservations from releases that assigned distinct requests to shared account slots. */
function reservationFiles(home) {
  const queues = queuesDir(home);
  return (existsSync(queues) ? readdirSync(queues) : []).map((name) => path.join(queues, name, "queue.json"));
}

function reservationFile(home, key, receipt) {
  const digest = createHash("sha256").update(key).update("\0").update(receipt).digest("hex");
  const current = path.join(queuesDir(home), `request-${digest}`, "queue.json");
  if (existsSync(current)) return current;
  return reservationFiles(home).find((file) => {
    if (path.basename(path.dirname(file)).startsWith("request-")) return false;
    try {
      const { active } = readQueue(file);
      return active?.key === key && active.receipt === receipt;
    } catch { return false; }
  }) ?? current;
}

function readQueue(file) {
  if (!existsSync(file)) return { version: 1, active: null, queued: [], abandoned: [] };
  const state = regularJson(file);
  if (state?.version !== 1 || !Array.isArray(state.queued) || !Array.isArray(state.abandoned)) throw new Error("cloud validation queue has an unsupported record");
  return state;
}

/**
 * Change one account's queue under its lock, waiting for the lock up to `waitMs`. A queued request passes the time
 * left before its own deadline: a fixed 5-second wait failed queued requests under contention while their deadlines
 * had minutes left (two queued requests failed after 591 s and 32 s).
 */
async function updateQueue(file, change, waitMs = LOCK_WAIT_FLOOR_MS, { nonblocking = false } = {}) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = path.join(path.dirname(file), "queue.lock");
  const holder = { pid: process.pid, token: randomUUID(), purpose: "cloud-validation-queue" };
  const locked = await acquire(lock, holder, { waitSeconds: nonblocking ? 0 : Math.max(LOCK_WAIT_FLOOR_MS, waitMs) / 1000, pollMs: 10 });
  if (!locked.acquired && nonblocking) return false;
  if (!locked.acquired) throw new Error("cloud validation queue state is busy; retry the exact request");
  try {
    const current = readQueue(file);
    const answer = change(current);
    writeAtomic(file, current);
    return answer;
  } finally { release(lock, holder); }
}

/** A queue entry's launcher is alive unless it has no pid or its pid and recorded start time prove it gone. */
function launcherAlive(entry, identityOf) {
  return Boolean(entry?.pid) && processIdentityStatus(entry.pid, entry.identity, { identityOf }) !== "dead";
}

function terminalPoolEvidence(status) {
  return TERMINAL.has(status) || status === "imported" || status === "denied";
}

/** Atomic snapshots of launches that reserved a particular provider routine. */
export function routineValidationReservations(home, routineId, identityOf = readProcessIdentity) {
  return reservationFiles(home).flatMap(file => {
    const entry = readQueue(file).active;
    if (entry?.launch?.routineId !== routineId) return [];
    const { launch, poolTerminal } = entry;
    const recorded = poolTerminal?.runId && terminalPoolEvidence(poolTerminal.status) && poolTerminal.routineId === routineId &&
      poolTerminal.requestKey === entry.key && poolTerminal.owner === entry.token &&
      poolTerminal.launchToken === launch.launchToken && (!launch.runId || launch.runId === poolTerminal.runId);
    return [{ file, entry, recorded: recorded ? poolTerminal : null, alive: !recorded && launcherAlive(entry, identityOf) }];
  });
}

/** Bind local evidence to the launch, including older receipts that did not carry its nonce. */
export function poolReservationRun(entry, runs) {
  const { launch } = entry;
  const matches = runs.filter(row => row.routineId === launch.routineId && (launch.runId ?
    row.runId === launch.runId : launch.launchToken && row.launchToken === launch.launchToken && row.requestKey === entry.key));
  const [row] = matches;
  if (matches.length > 1 || (row && (row.launchToken !== launch.launchToken || row.requestKey && row.requestKey !== entry.key))) return {};
  const runId = launch.runId ?? row?.runId;
  if (!runId) return { inspectToken: !row && entry.phase === "launching" && launch.launchToken &&
    !existsSync(entry.receipt) && Date.now() - Date.parse(launch.startedAt) >= LAUNCH_WINDOW_MS ? launch.launchToken : null };
  if (row && terminalPoolEvidence(row.status)) return { runId, status: row.status };
  if (!launch.runId) return {};
  let receipt;
  try { receipt = existsSync(entry.receipt) ? regularJson(entry.receipt) : null; } catch { return {}; }
  if (receipt && (receipt.routineId !== launch.routineId || (receipt.runId ?? receipt.taskId) !== runId ||
      (receipt.requestDigest && receipt.requestDigest !== entry.key) ||
      (receipt.sessionId && launch.sessionId && receipt.sessionId !== launch.sessionId) ||
      (receipt.launchToken && receipt.launchToken !== launch.launchToken))) return {};
  if (receipt?.requestDigest === entry.key && TERMINAL.has(receipt.status)) return { runId, status: receipt.status };
  return { runId };
}

/** Preserve collection metadata and attach terminal proof only to the observed queue owner and launch. */
export async function rememberPoolTerminal({ file, entry }, runId, status) {
  return updateQueue(file, state => {
    const active = state.active;
    if (!entry.token || active?.token !== entry.token || active?.key !== entry.key || active.receipt !== entry.receipt || !active.launch) return false;
    const { routineId, launchToken } = entry.launch;
    if (active.launch.routineId !== routineId || active.launch.runId !== entry.launch.runId || active.launch.launchToken !== launchToken) return false;
    if (status === "absent") {
      if (active.phase !== "launching" || active.launch.runId || existsSync(active.receipt) ||
          active.launch.startedAt !== entry.launch.startedAt) return false;
      state.abandoned = [...state.abandoned, abandonedRecord(active, "complete provider inventory excluded the expired launch token")].slice(-200);
      state.active = null;
    } else active.poolTerminal = { routineId, runId, launchToken, status, owner: entry.token, requestKey: entry.key };
    return true;
  }, 0, { nonblocking: true });
}

function abandonedRecord(entry, reason) {
  return { key: entry.key, reason, ...(entry.launch?.sessionId ? { sessionId: entry.launch.sessionId } : {}) };
}

/** Reserve only this exact request and preserve its interrupted launch for recovery or abandon. */
export async function withCloudValidationAdmission({ home, key, receipt, metadata, timeoutMs, signal, recover, now = Date.now,
  wait = (ms, currentSignal) => delay(ms, undefined, { signal: currentSignal }), sleepMs = 500,
  identityOf = readProcessIdentity, launchWindowMs = LAUNCH_WINDOW_MS,
}, action) {
  const file = reservationFile(home, key, receipt);
  const owner = { token: randomUUID(), pid: process.pid, identity: identityOf(process.pid), key, receipt, metadata };
  const deadline = now() + timeoutMs;
  if (!owner.identity) throw new Error("cloud validation could not determine its exact queue process identity");
  const alive = (entry) => launcherAlive(entry, identityOf);
  let selected = false;
  // Waiting, a change waits up to the request's own deadline; admitted, it may be past that deadline after a long run,
  // and still gets the request's whole queue budget so a busy lock never replaces the run's result.
  const update = (change) => updateQueue(file, change, selected ? timeoutMs : deadline - now());

  await update((state) => {
    const previous = state.queued.find((entry) => entry.key === key);
    if (previous && alive(previous)) throw new Error("CLOUD_VALIDATION_BUSY: this exact request is queued already");
    if (previous) Object.assign(previous, owner);
    else state.queued.push(owner);
  });
  let unresolved = false;
  // Admitted onto a receipt the person already abandoned: such a request refuses before any launch, so it holds nothing.
  let abandonedBefore = false;
  try {
    while (!selected) {
      signal?.throwIfAborted();
      // Each liveness check runs ps, so it reads an unlocked snapshot: run under the lock, every waiter's poll held it
      // for one ps per queued entry. The atomic rename keeps the snapshot whole; only tokens it proved gone are dropped.
      const goneTokens = new Set(readQueue(file).queued.filter((entry) => entry.token !== owner.token && !alive(entry)).map(({ token }) => token));
      const active = await update((state) => {
        const gone = state.queued.filter((entry) => goneTokens.has(entry.token));
        state.queued = state.queued.filter((entry) => !gone.includes(entry));
        state.abandoned = [...state.abandoned, ...gone.map(({ key: queuedKey }) => ({ key: queuedKey, reason: "owner exited before launch" }))].slice(-200);
        if (!state.active && state.queued[0]?.token === owner.token) {
          state.queued.shift();
          state.active = { ...owner, phase: "reserved" };
          abandonedBefore = existsSync(receipt) && regularJson(receipt)?.status === "abandoned";
          selected = true;
        }
        return state.active;
      });
      if (selected) break;
      if (active && !alive(active)) {
        const disposition = active.phase === "reserved" ? "terminal" : await recover(active);
        const launch = active.phase === "launching";
        const recorded = existsSync(active.receipt) ? regularJson(active.receipt) : null;
        // An acknowledged run keeps its request reservation until the provider ends it, however old.
        // Only a launch with neither, past its window, whose every provider read proved nothing, is reclaimed.
        const reclaim = launch && !active.launch?.runId && recorded === null && disposition === "unknown" &&
          !(now() - Date.parse(active.launchingAt ?? active.launch?.startedAt) < launchWindowMs);
        const identical = active.key === key && active.receipt === receipt;
        // The identical request adopts the run its receipt names, active or launched but not yet listed or readable.
        const resume = identical && recorded?.status !== "abandoned" &&
          (disposition === "active" || (launch && UNPROVEN.has(disposition) && recorded !== null));
        if (disposition === "terminal" || resume || reclaim) await update((state) => {
          if (state.active?.token !== active.token) return;
          if (resume) {
            state.queued = state.queued.filter((entry) => entry.token !== owner.token);
            state.active = { ...owner, phase: active.phase, ...(active.launch ? { launch: active.launch, launchingAt: active.launchingAt } : {}) };
            selected = true;
            return;
          }
          if (reclaim) state.abandoned = [...state.abandoned, abandonedRecord(active, "launcher exited during launch; no provider run was proven")].slice(-200);
          state.active = null;
        });
      }
      if (selected) break;
      if (now() >= deadline) throw Object.assign(new Error(`${BUSY}: this request did not launch before its recovery deadline. Retry the same request to resume its reservation`), { code: BUSY });
      await wait(Math.min(sleepMs, Math.max(1, deadline - now())), signal);
    }
    // Called before the provider run with its launch nonce, and again with the run and session ids the moment it is acknowledged.
    const launching = (launch, requirements) => update((state) => {
      if (state.active?.token !== owner.token) throw new Error("cloud validation admission no longer belongs to this request");
      state.active.phase = "launching";
      state.active.launchingAt ??= new Date(now()).toISOString();
      if (launch) state.active.launch = launch;
      if (requirements?.outcomeTransport) state.active.metadata={...state.active.metadata,outcomeTransport:requirements.outcomeTransport};
      if (requirements?.managedHost === true) state.active.metadata = {...state.active.metadata,managedHost:true};
      if (requirements && "hostSha" in requirements) {
        const { hostSha, hostSourceSha256 } = requirements;
        state.active.metadata = { ...state.active.metadata, hostSha, ...(hostSourceSha256 ? { hostSourceSha256 } : {}) };
      }
    });
    // An explicit provider refusal proves this attempt did not start a run. Drop its nonce before waiting to retry.
    const launchRefused = () => update((state) => {
      if (state.active?.token !== owner.token) throw new Error("cloud validation admission no longer belongs to this request");
      state.active.phase = "reserved";
      delete state.active.launch;
      delete state.active.launchingAt;
    });
    return await action({ launching, launchRefused });
  } catch (error) {
    unresolved = error?.launchUncertain || ["CLOUD_CALL_TIMEOUT", "CLOUD_RUN_NOT_CREATED"].includes(error?.code);
    throw error;
  } finally {
    await update((state) => {
      state.queued = state.queued.filter((entry) => entry.token !== owner.token);
      if (state.active?.token !== owner.token) return;
      const latest = existsSync(receipt) ? regularJson(receipt) : null;
      // A request that never launched and still finds the receipt abandoned releases the request; one that launched,
      // or polled a run whose receipt was abandoned during its poll, holds until the provider ends that run.
      const refused = abandonedBefore && state.active.phase === "reserved" && latest?.status === "abandoned";
      if (latest && !TERMINAL.has(latest.status) && !refused) Object.assign(state.active, { phase: "running", pid: null, identity: null });
      else if (!latest && unresolved && state.active.phase === "launching") Object.assign(state.active, { pid: null, identity: null });
      else state.active = null;
    });
  }
}

/** A queue entry as `abandon` reports it, without its request metadata. */
function entryView(entry) {
  if (!entry) return null;
  const { metadata: _metadata, ...view } = entry;
  return view;
}

/**
 * Abandon releases the exact request's reservation once its launcher is gone, including an unambiguous receipt-less
 * launch from before an account pin. A launcher that is still alive keeps it:
 * without a receipt abandon refuses, and with one abandon still marks the receipt. `receipt` is null when the launch
 * wrote none, else `{ plan, write, runId }`: the dry run's receipt change, its synchronous write, done under the queue
 * lock so no resume or release interleaves, and the run id it ends (null for a terminal receipt). Without confirm it
 * reports the plan and changes nothing. Every run this abandon ends is marked abandoned in the routine ledger through
 * `markRun`; the release is the person's way out when the provider never ends or lists that run.
 */
export async function releaseValidationReservation({ home, key, receiptFile, receipt = null, confirm = false, unconfirmed, markRun, identityOf = readProcessIdentity }) {
  const candidate = reservationFile(home, key, receiptFile);
  let file = readQueue(candidate).active?.key === key ? candidate : null;
  if (!file && !receipt) {
    const matches = reservationFiles(home).filter((other) => {
      try { return readQueue(other).active?.key === key; } catch { return false; }
    });
    if (matches.length === 1) file = matches[0];
  }
  if (!file && !receipt) throw new Error("no cloud task exists to poll and no queue reservation holds this request");
  const live = (entry) => {
    if (!launcherAlive(entry, identityOf)) return false;
    if (!receipt) throw new Error(`cloud validation launcher ${entry.pid} still holds this reservation; stop it before abandoning`);
    return true;
  };
  // The runs this abandon ends: a receipt it abandons names its run, normally the one the reservation recorded too; a
  // terminal receipt's run has ended already, so nothing is marked.
  const ends = (entry) => {
    const launched = entry?.launch;
    if (receipt?.routineId && launched?.routineId && receipt.routineId !== launched.routineId) {
      throw new Error("the validation receipt and reservation name different routines");
    }
    if (receipt && !receipt.runId) return [];
    const routineId = receipt?.routineId ?? launched?.routineId;
    return [...new Set([receipt?.runId, launched?.runId].filter(Boolean))].map(runId => ({ runId, routineId }));
  };
  if (!confirm) {
    const held = file ? readQueue(file).active : null;
    const kept = held?.key === key && live(held);
    const release = held?.key === key && !kept ? { queue: file, active: entryView(held), releases: held.token,
      ...(held.launch?.runId && ends(held).some(run => run.runId === held.launch.runId) ? { marksRunAbandoned: held.launch.runId } : {}) } : {};
    return unconfirmed({ ...receipt?.plan, ...release, ...(kept ? { keepsReservation: held.token } : {}) });
  }
  const released = !file ? (receipt.write(), null) : await updateQueue(file, (state) => {
    const entry = state.active?.key === key ? state.active : null;
    if (!entry && !receipt) throw new Error("the queue reservation changed during abandon; rerun abandon");
    const kept = entry !== null && live(entry);
    ends(entry);
    receipt?.write();
    if (!entry || kept) return null;
    state.abandoned = [...state.abandoned, abandonedRecord(entry, receipt ? "abandoned locally with its receipt" : "abandoned locally; its launch wrote no receipt")].slice(-200);
    state.active = null;
    return entry;
  });
  // After the queue lock is released: a launch takes the routine lock, then the queue lock.
  for (const { runId, routineId } of ends(released)) await markRun(runId, routineId);
  return { status: "abandoned", queue: file ?? null, released: entryView(released), active: file ? entryView(readQueue(file).active) : null };
}

const LIST_RUNS_PAGES = 10;
class IncompleteRunInventory extends Error {}
/** A routine's run by id: the standing routine serves every run, so pages after the newest are read too. */
export function *routineRuns(remote, routineId, { complete = false } = {}) {
  let cursor;
  for (let page = 0; page < LIST_RUNS_PAGES; page += 1) {
    const listed = remote("list_runs", { trigger_id: routineId, ...(cursor ? { cursor } : {}) });
    if (complete && (!Array.isArray(listed?.data) || listed.has_more && !listed.next_cursor)) {
      throw new IncompleteRunInventory("routine run inventory could not be read in full");
    }
    yield* listed?.data ?? [];
    if (!listed?.next_cursor) return;
    cursor = listed.next_cursor;
  }
  throw new IncompleteRunInventory("routine run inventory exceeded the pagination limit");
}

/** Find an exact run id, including older pages on a shared standing routine. */
export function findRun(remote,routineId,runId,sessionId) {
  for (const run of routineRuns(remote,routineId)) if (run.id === runId || (sessionId && run.session_id === sessionId)) return run;
}

/** Only recognized provider states prove a routine has work in flight. */
export function routineRunActive(status) {
  return ["running", "queued", "pending", "started", "in_progress"].includes(status);
}

/** Retry an incomplete bounded inventory until the original deadline. An unseen run may still be active. */
export async function visibleRun(remote, receipt, {waitForVisibility, deadline, now, sleep, pollMs}) {
  for (;;) {
    try {
      const run = findRun(remote, receipt.routineId, receipt.runId ?? receipt.taskId, receipt.sessionId);
      if (run || !waitForVisibility) return {run};
    } catch (error) {
      if (!(error instanceof IncompleteRunInventory) || !waitForVisibility) throw error;
    }
    const observedAt = now();
    if (observedAt >= deadline) return {unknownAt:observedAt};
    await sleep(Math.min(pollMs, deadline - observedAt));
  }
}

/** The provider's own count of the events it left out of a log page. It comes before the first transcript line. */
function skippedEvents(log) {
  for (const line of String(log ?? "").split("\n")) {
    if (line.startsWith("[")) break;
    const stated = /^\((\d+) non-transcript event\(s\) on this page skipped:/.exec(line);
    if (stated) return Number(stated[1]);
  }
  return 0;
}

/** A log is whole when it is this session's only page and its shown and skipped events add up to the fetched ones. */
export function completeRunLog(result, sessionId, allowCondensed = false) {
  return Boolean(result) && !result.next_cursor && !result.has_more && !result.truncated &&
    (allowCondensed || Number.isInteger(result.events_fetched) && Number.isInteger(result.events_shown) &&
      result.events_shown + skippedEvents(result.log) === result.events_fetched) &&
    (result.session_id === undefined || result.session_id === sessionId);
}

/** The launch tokens a run recorded itself. The provider prints each message on one line, so other words can follow. */
function launchLogTokens(log) {
  return [...log.matchAll(/^\[[^\]\n]+\] assistant:[ \t]*VIBE_VALIDATION_LAUNCH[ \t]+(\S+)/gm)].map(([, token]) => token);
}

/** One run's launch tokens and whether its log is whole, or null when the answer is blank or for another run. */
export function readLaunchLog(result, run) {
  if (typeof result?.log !== "string" || !result.log.trim() || (result.session_id !== undefined && result.session_id !== run.session_id) ||
      (result.run_id !== undefined && result.run_id !== run.id)) return null;
  return { tokens: launchLogTokens(result.log), whole: completeRunLog(result, run.session_id) };
}

/** Whether the ledger already binds this run to a launch outside `tokens`, so its log cannot hold one of them. */
export function boundToOtherLaunch(run, runs, routineId, tokens) {
  const row = runs.find(row => row.routineId === routineId && row.launchToken && (row.runId === run.id || row.sessionId === run.session_id));
  return Boolean(row) && !tokens.includes(row.launchToken);
}

/**
 * Recover a lost acknowledgement only when a provider log proves the pre-dispatch nonce. A run that has not ended,
 * or whose log is not whole, could still be this launch, so without a match it leaves the launch unreadable.
 */
function locateLaunch(launch, remote, runs) {
  if (!launch?.routineId || !launch.launchToken) return null;
  let undecided = false;
  for (const run of routineRuns(remote,launch.routineId)) {
    if (!run.id || !run.session_id || boundToOtherLaunch(run, runs, launch.routineId, [launch.launchToken])) continue;
    const log = readLaunchLog(remote("get_run_log",{session_id:run.session_id}), run);
    if (log?.tokens.includes(launch.launchToken)) {
      return {...launch,routineId:launch.routineId,runId:run.id,sessionId:run.session_id,startedAt:launch.startedAt,launchToken:launch.launchToken};
    }
    if (!log?.whole || !terminalPoolEvidence(claudeRunState(run).status)) undecided = true;
  }
  if (undecided) throw new Error("a run of this routine could still be the unacknowledged launch");
  return null;
}

// A bounded inventory can miss an older nonce. As with a complete empty read, reclaim an unacknowledged launch
// only after its recovery window. A failed provider read leaves that launch unreadable.
const unproven = (error) => error instanceof IncompleteRunInventory ? "unknown" : "unreadable";

/**
 * Reconcile a known reservation from its exact local receipt or code-owned routine run entry: `active` or `terminal`
 * from the provider's listing of the run, `unknown` when every provider read succeeded and proved nothing,
 * `unreadable` when a provider read threw or left a run undecided.
 */
export function recoverValidationReservation(entry, { ledger, remote }) {
  const receipt = existsSync(entry.receipt) ? regularJson(entry.receipt) : null;
  if (receipt && TERMINAL.has(receipt.status)) return "terminal";
  let run = receipt ?? ledger.runs.find(row => row.requestKey === entry.key &&
    (!entry.launch?.routineId || row.routineId === entry.launch.routineId) &&
    (!entry.launch?.launchToken || row.launchToken === entry.launch.launchToken));
  if (receipt && entry.launch?.routineId && receipt.routineId !== entry.launch.routineId) return "unreadable";
  // The reservation records an acknowledged run before the ledger row and the receipt are written.
  if (!run && entry.launch?.runId) run = entry.launch;
  if (!run) {
    try { run = locateLaunch(entry.launch,remote,ledger.runs); } catch (error) { return unproven(error); }
  }
  if (!run?.routineId || !run.runId) return "unknown";
  if (!receipt) writeAtomic(entry.receipt, { ...entry.metadata, ...run, provider: "claude", taskId: run.runId,
    status: "running", requestDigest: entry.key });
  try {
    const observed = findRun(remote, run.routineId, run.runId);
    if (!observed) return "unknown";
    const { status } = claudeRunState(observed);
    if (TERMINAL.has(status)) return "terminal";
    return routineRunActive(status) ? "active" : "unreadable";
  } catch (error) { return unproven(error); }
}

/** Restore a missing receipt only from an interrupted launch of this exact request. Collection never reserves a run. */
export async function recoverCollectionReceipt({ home, key, receipt, commit, laneKeys, env, ledger, remote }) {
  const file = reservationFile(home, key, receipt);
  if (!existsSync(file)) return null;
  const entry = readQueue(file).active;
  const pin = ledger.environmentPin;
  if (entry?.key !== key || entry.receipt !== receipt || entry.phase !== "launching" ||
      launcherAlive(entry, readProcessIdentity) || entry.metadata?.commit !== commit ||
      JSON.stringify(entry.metadata.laneKeys) !== JSON.stringify(laneKeys) ||
      entry.launch?.environmentId !== env.id || entry.launch?.accountUuid !== pin?.accountUuid ||
      entry.launch?.organizationUuid !== pin?.organizationUuid) return null;
  // The executor also locks the receipt before reserving a queue. Keep that lock order here.
  return updateQueue(file, (state) => {
    if (state.active?.token !== entry.token) return null;
    if (!existsSync(receipt)) recoverValidationReservation(entry, { ledger, remote });
    return existsSync(receipt) ? regularJson(receipt) : null;
  });
}
