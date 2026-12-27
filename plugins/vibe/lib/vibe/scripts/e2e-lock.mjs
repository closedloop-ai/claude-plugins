#!/usr/bin/env node
// One containerized e2e stack per machine. A repository's containerized e2e stack (one
// repository's compose file, run directly or through Dagger) uses one
// fixed compose project name, fixed host ports and shared Dagger cache
// volumes, so two vibe sessions that start it at the same time break each
// other's run. Every vibe e2e command runs through this lock: it waits for the
// stack to be free, runs the command, and releases the lock when the command
// ends. A lock left by a process that no longer exists is taken over.
//
// Usage: e2e-lock.mjs run --head <sha> [--source-hash <treeSha256>] [--owner <writer>] [--label <label>] [--ticket <slug>] [--wait-seconds <n>] [--lock-dir <dir>] [--foreign-compose <project>]... [--helper <name> --helper-orch <orchDir>] <command> [args...]
//        e2e-lock.mjs status [--lock-dir <dir>]
//
// The lock's own options come first; the first other word starts the command,
// so the command keeps every flag of its own.
//
// One session takes one entry per head: a `run` from a worktree that already
// holds or waits for the stack runs nothing, prints {"status":"duplicate",...}
// and exits 76, so a session batches its selected specs into one run instead
// of queueing one entry per spec.
//
// A run overlapped a stack another tool started on the same fixed compose
// project and ports, and its teardown removed that live stack. So `run` gives
// the command its own compose project (`COMPOSE_PROJECT_NAME=vibe-e2e-<id>`,
// unless the caller already set one), and a teardown inside it removes only
// the project it created. Each `--foreign-compose <project>` (or the
// comma-separated `VIBE_E2E_FOREIGN_COMPOSE`) names a stack started outside
// this lock: while `docker compose ls` shows it running, the stack counts as
// busy. Without Docker, or when the listing fails, nothing is checked.
//
// `run` checks HEAD against `--head`, fingerprints uncommitted inputs
// (tested-head.mjs), prints both identities and fails (exit 1) when either moves: runs once went on at an old commit
// after every checkout failed, and passes were reported for a commit never tested.
// Accepted runs retain HEAD plus diff/tree hashes under <gitdir>/vibe-e2e-results.
// A `--no-build` run also needs its compose project's images recorded as built
// from that HEAD in that worktree (image-head.mjs, beside the lock folder), and a
// passing build records them.
// Generated Compose projects start empty. A verified containerized build checks
// the Docker backing disk after lock acquisition, then uses a run-owned Buildx
// builder and Turbo cache. Exact Docker resources, local image tags, builder
// and cache are reconciled in that order; a refusal retains a private pending
// record. Caller and foreign projects stay.
//
// On a machine whose fleet config bars heavy work (LOCAL_HEAVY_BARRED=1, read as fleet.sh reads it), `run` starts
// nothing and exits 78 naming the remote heavy slot.
//
// `run` exits with the command's own code. When the stack stays busy past
// `--wait-seconds` (default 3600) it runs nothing, prints
// {"status":"busy","holder":{...}} and exits 75. `status` prints
// {"status":"free"} or {"status":"held","holder":{...}}.

import { capturedJson } from "./captured-json.mjs";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { escalation, isSandboxRefusal } from "./sandbox-refusal.mjs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as pause } from 'node:timers/promises';
import { imageProblem, invalidateImages, recordImages } from "./image-head.mjs";
import { readSessionRecord, sessionLiveTicket } from "./session-record.mjs";
import { readProcessIdentity } from "../../../shared/process-identity.mjs";
import { groupRunning } from "./process-group.mjs";
import { testedSource, sameSource, withStableSource } from "./tested-head.mjs";

import { buildsComposeImages, certifiesComposeImages, explicitComposeProject, isContainerizedBuild, isContainerizedStack, measureDockerDisk, requireDockerDisk } from './docker-disk-admission.mjs';
import { installOwnedBuildShim, ownedBuildEnvironment, prepareRunOwnedBuild, recordBuiltTags } from './owned-builder.mjs';
import { recordCreatedWorktree } from './created-worktrees.mjs';
import { boardRepos, branchPrs, cleanupRequests, discoverWorktreeRetirements, primaryVerdicts, verdictReaders } from './worktree-sweep.mjs';
import { hasPendingOwnedCleanups, lastKeptReason, pendingOwnedCleanups, registerFleetWriterRetirements,
  registerWorktreeRetirement, remainingCleanupBudget, sweepOwnedCleanups } from './owned-cleanup.mjs';
import { captureOwnedDockerResources, plannedLocalTags, reconcileGeneratedE2E, recordE2EChild,
  removeOwnedDockerResources, reserveGeneratedE2E } from './owned-docker.mjs';
import { e2eWaitersDir, exclusiveReservation, readE2eWaiters, reloadFenceStatus, waitForReloadFence, writeAtomic } from './owned-state.mjs';
import { failScript } from "./provider.mjs";
import { fleetHeavyPolicy, HEAVY_BAR_EXIT, HEAVY_BAR_MESSAGE } from "../../codex-fleet-monitor/scripts/work-dir.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { fileURLToPath } from "node:url";

export { isContainerizedBuild, measureDockerDisk, requireDockerDisk } from './docker-disk-admission.mjs';
export { installOwnedBuildShim, ownedBuildEnvironment, prepareRunOwnedBuild, recordBuiltTags } from './owned-builder.mjs';
export { cleanupDir } from './owned-state.mjs';
export { hasPendingOwnedCleanups, pendingOwnedCleanups, registerFleetWriterRetirements,
  registerWorktreeRetirement, remainingCleanupBudget, sweepOwnedCleanups } from './owned-cleanup.mjs';
export { captureOwnedDockerResources, plannedLocalTags, reconcileGeneratedE2E, recordE2EChild,
  removeOwnedDockerResources, reserveGeneratedE2E } from './owned-docker.mjs';

import { slotPayloadCommand } from './slot-payload-argv.mjs';
import { claimMachineSlot, machineSlotHolder, MACHINE_SLOT, releaseMachineSlot, shellSlotOwner } from './machine-stack-slot.mjs';

export const BUSY_EXIT = 75;
export const DUPLICATE_EXIT = 76;
const DEFAULT_WAIT_SECONDS = 3600;
const POLL_MS = 5_000;
const OWNER_FILE = "owner.json";
const OWNERLESS_GRACE_MS = 60_000;
const COMPOSE_PREFIX = "vibe-e2e-";
const HELPERS_SCRIPT = fileURLToPath(new URL("../../fleet-orchestrator/scripts/helpers.mjs", import.meta.url));

/** The machine-wide lock folder, shared by every worktree and both harnesses. */
export function defaultLockDir(home = os.homedir()) {
  return path.join(home, ".codex", "vibe", "locks", "e2e-stack");
}

/** Takes the lock once. A caller whose state directory can be retired can disable parent creation. */
export function tryAcquire(lockDir, owner, { createParent = true } = {}) {
  if (createParent) mkdirSync(path.dirname(lockDir), { recursive: true });
  if (createLock(lockDir, owner)) {
    return { acquired: true, holder: owner };
  }
  const holder = readHolder(lockDir);
  if (holder ? isAlive(holder.pid) || pendingChildGroupAlive(lockDir, holder) : isRecent(lockDir)) {
    return { acquired: false, holder };
  }
  // Remove only the stale lock that was just read, never one a peer took in the meantime.
  if (readHolder(lockDir)?.token === holder?.token) {
    rmSync(lockDir, { recursive: true, force: true });
  }
  return createLock(lockDir, owner)
    ? { acquired: true, holder: owner }
    : { acquired: false, holder: readHolder(lockDir) };
}

/** A dead wrapper cannot release its lock while its recorded detached command group is still alive. */
function pendingChildGroupAlive(lockDir, holder) {
  try {
    const directory = path.dirname(lockDir);
    const command = path.join(directory, `e2e-command-${holder.token}.json`);
    const file = existsSync(command) ? command : path.join(directory, `e2e-cleanup-${holder.token}.json`);
    const record = JSON.parse(readFileSync(file, 'utf8'));
    if (record.owner?.token !== holder.token || !Number.isSafeInteger(record.child?.pgid) || record.child.pgid <= 1) return false;
    return groupRunning(record.child.pgid);
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/** Releases the lock only when this owner still holds it. */
export function release(lockDir, owner) {
  if (readHolder(lockDir)?.token === owner.token) {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

/** Waits for the lock up to `waitSeconds`, polling every `pollMs`. */
export async function acquire(lockDir, owner, { waitSeconds = DEFAULT_WAIT_SECONDS, pollMs = POLL_MS, signal, createParent = true } = {}) {
  const deadline = Date.now() + waitSeconds * 1000;
  for (;;) {
    signal?.throwIfAborted();
    const attempt = tryAcquire(lockDir, owner, { createParent });
    if (attempt.acquired || Date.now() >= deadline) {
      return attempt;
    }
    await pause(Math.min(pollMs, Math.max(1, deadline - Date.now())), undefined, { signal });
  }
}

/** A live holder or waiter of the lock started from `worktree`, or null. */
export function sameWorktreeEntry(lockDir, worktree) {
  const entries = [readHolder(lockDir), ...readE2eWaiters(lockDir).map(record => record.owner)
    .filter(waiter => Number.isSafeInteger(waiter?.pid))];
  return entries.find((entry) => entry && (entry.worktree ?? entry.cwd) === worktree && isAlive(entry.pid)) ?? null;
}

function worktreeOf(cwd) {
  try {
    return execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return cwd;
  }
}

/** The lock's current holder, or null when it is free or its owner record is unreadable. */
export function readHolder(lockDir) {
  try {
    const holder = JSON.parse(readFileSync(path.join(lockDir, OWNER_FILE), "utf8"));
    return Number.isSafeInteger(holder?.pid) && typeof holder.token === "string" ? holder : null;
  } catch {
    return null;
  }
}

function createLock(lockDir, owner) {
  try {
    mkdirSync(lockDir);
  } catch (error) {
    if (error?.code === "EEXIST") {
      return false;
    }
    throw error;
  }
  writeFileSync(path.join(lockDir, OWNER_FILE), JSON.stringify(owner), { mode: 0o600 });
  return true;
}

// A lock folder whose owner record is not written yet belongs to a peer that is still taking it.
function isRecent(lockDir) {
  try {
    return Date.now() - statSync(lockDir).mtimeMs < OWNERLESS_GRACE_MS;
  } catch {
    return false;
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return error?.code === "EPERM";
  }
}

const OWN_OPTIONS = new Set(["--source-hash", "--head", "--owner", "--label", "--ticket", "--wait-seconds", "--lock-dir", "--foreign-compose", "--helper", "--helper-orch"]);
const REPEATED_OPTIONS = new Set(["--foreign-compose"]);
const COMMAND_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

/** The first of `projects` that `docker compose ls` lists as running, or null; no Docker means none. */
export function runningForeignCompose(projects, docker = process.env.VIBE_E2E_DOCKER || "docker") {
  if (projects.length === 0) {
    return null;
  }
  const listed = spawnSync(docker, ["compose", "ls", "--format", "json"], { encoding: "utf8", timeout: 30_000 });
  if (listed.error || listed.status !== 0) {
    return null;
  }
  let stacks;
  try {
    stacks = capturedJson(listed.stdout || "[]");
  } catch {
    return null;
  }
  const running = new Set((Array.isArray(stacks) ? stacks : [])
    .filter((stack) => /running/i.test(String(stack?.Status ?? "")))
    .map((stack) => stack.Name));
  return projects.find((project) => running.has(project)) ?? null;
}

/** The compose project a run's command gets: the caller's own, or one named for this run. */
export function composeProjectFor(env, token) {
  return env.COMPOSE_PROJECT_NAME || `${COMPOSE_PREFIX}${token.replace(/-/g, "")}`;
}

// The action, then the lock's own `--option value` pairs, then the command and its arguments untouched.
function parseCommandLine(argv) {
  const [action, ...rest] = argv;
  const values = { "foreign-compose": [] };
  let index = 0;
  while (OWN_OPTIONS.has(rest[index])) {
    if (rest[index + 1] === undefined) {
      throw new Error(`${rest[index]} needs a value.`);
    }
    const key = rest[index].slice(2);
    if (REPEATED_OPTIONS.has(rest[index])) {
      values[key].push(rest[index + 1]);
    } else {
      values[key] = rest[index + 1];
    }
    index += 2;
  }
  const [command, ...args] = rest.slice(rest[index] === "--" ? index + 1 : index);
  return { action, values, command, args };
}

function runCommand(command, args, env, record) {
  return new Promise((resolve, reject) => {
    // The child gate cannot execute the command until its process group has a
    // durable birth witness. A crash before the release file leaves only a
    // gate that times out; no untracked Docker command can begin.
    const gate = record && path.join(path.dirname(record.file), `e2e-gate-${record.token}.ready`);
    if (record) {
      record.launchPending = true;
      writeAtomic(record.file, record);
    }
    const child = record
      ? spawn(process.execPath, [path.resolve(import.meta.dirname ?? path.dirname(new URL(import.meta.url).pathname), 'e2e-lock.mjs'),
        'child-gate', gate, command, ...args], { stdio: 'inherit', env, detached: true })
      : spawn(command, args, { stdio: 'inherit', env });
    let failure;
    let signalForwarded = false;
    const forward = (signal) => {
      if (signalForwarded) {
        if (record && child.pid > 1) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Group already drained. */ } }
        else child.kill('SIGKILL');
        return;
      }
      signalForwarded = true;
      // Send the first signal to the gate itself. A group signal here can land
      // before the command joins the group, leaving a running command that missed it.
      child.kill(signal);
    };
    for (const signal of COMMAND_SIGNALS) process.on(signal, forward);
    child.once("error", (error) => { failure ??= error; });
    child.once("close", (code, signal) => {
      for (const name of COMMAND_SIGNALS) process.off(name, forward);
      if (failure) reject(failure);
      else resolve(code ?? 128 + (os.constants.signals[signal] ?? 0));
    });
    try {
      if (record) {
        recordE2EChild(record, child.pid);
        writeFileSync(gate, record.token, { mode: 0o600, flag: 'wx' });
        record.launchPending = false;
        writeAtomic(record.file, record);
      }
    } catch (error) {
      failure = error;
      forward('SIGTERM');
    }
  });
}

/** Resolve the originating stack ticket before a lane enters a detached comparison checkout. */
export function originatingStackTicket(worktree) {
  const recorded = sessionLiveTicket(readSessionRecord(worktree) ?? {});
  if (recorded) return recorded;
  try {
    const branch = execFileSync("git", ["-C", worktree, "branch", "--show-current"], { encoding: "utf8" }).trim();
    return /\bISS-\d+\b/i.exec(branch)?.[0].toUpperCase() ?? null;
  } catch { return null; }
}

/** The payload to judge a run by. A wrapped one whose Compose project or files cannot be read is judged as before, by its wrapper. */
function classifiedPayload(argv) {
  const payload = slotPayloadCommand(argv);
  try {
    explicitComposeProject(payload[0], payload.slice(1));
    isContainerizedBuild(payload[0], payload.slice(1));
  } catch { return argv; }
  return payload;
}

/** Run one local E2E command; only fixture callers inject a disposable machine slot. */
export async function runE2e(argv, machineSlot = MACHINE_SLOT) {
  const { action, values, command, args } = parseCommandLine(argv);
  const lockDir = path.resolve(values["lock-dir"] ?? defaultLockDir());
  if (action === 'machine-owner') return shellSlotOwner(command, args[0]);
  if (action === "status") {
    const holder = readHolder(lockDir);
    const held = holder && (isAlive(holder.pid) || pendingChildGroupAlive(lockDir, holder));
    const current = held ? holder : machineSlotHolder(machineSlot);
    process.stdout.write(`${JSON.stringify(current ? { status: "held", holder: current } : { status: "free" })}\n`);
    return 0;
  }
  if (action !== "run" || !command) {
    throw new Error("Usage: e2e-lock.mjs run --head <sha> [--owner <writer>] [--label <label>] [--ticket <slug>] [--wait-seconds <n>] [--lock-dir <dir>] [--foreign-compose <project>]... <command> [args...]");
  }
  const worktree = worktreeOf(process.cwd());
  if (fleetHeavyPolicy(process.env, undefined, worktree).barred) {
    process.stderr.write(`e2e-lock: ${HEAVY_BAR_MESSAGE}; nothing started\n`);
    return HEAVY_BAR_EXIT;
  }
  if (!values.head) throw new Error("e2e-lock: run needs --head <sha>, the committed HEAD to test; nothing started");
  const enteredSource = testedSource(worktree, values.head);
  const tested = enteredSource.head;
  const waitSeconds = values["wait-seconds"] === undefined ? DEFAULT_WAIT_SECONDS : Number(values["wait-seconds"]);
  if (!Number.isFinite(waitSeconds) || waitSeconds < 0) {
    throw new Error("--wait-seconds must be zero or a positive number of seconds.");
  }
  const token = randomUUID();
  const name = (values.owner ?? path.basename(worktree)).trim();
  const label = (values.label ?? name).trim();
  if (!name || !label) throw new Error('E2E slot owner and label must be nonempty');
  let ticket = values.ticket ?? originatingStackTicket(worktree);
  if (!ticket?.trim()) {
    // Operator ruling (2026-12-11): vibe never blocks work; an unlabeled slot is recorded and still admitted.
    const { policyAdvisory } = await import("./policy-advisory.mjs");
    policyAdvisory({ code: "E2E_SLOT_UNTICKETED", worktree, found: `E2E slot ${label} has no ticket label`,
      suggest: "pass --ticket <slug> or record the session's ticket so the shared stack names its owner" });
    ticket = "unticketed";
  }
  // Everything below judges the run by its payload; only the launch itself uses the wrapped command.
  const payload = classifiedPayload([command, ...args]);
  const [payloadCommand, ...payloadArgs] = payload;
  const explicitProject = explicitComposeProject(payloadCommand, payloadArgs) ?? process.env.COMPOSE_PROJECT_NAME;
  const helper = runHelper(values, explicitProject);
  const selectedProject = helper?.project ?? explicitProject;
  const composeProject = composeProjectFor({COMPOSE_PROJECT_NAME:selectedProject}, token);
  const owner = {
    pid: process.pid,
    identity: readProcessIdentity(process.pid),
    token,
    cwd: process.cwd(),
    worktree,
    name, label, ticket, composeProject,
    command: [command, ...args].join(" ").slice(0, 500),
    startedAt: new Date().toISOString(),
  };
  if (!owner.identity) throw new Error("The e2e lock owner has no process birth witness.");
  const duplicate = sameWorktreeEntry(lockDir, owner.worktree);
  if (duplicate) {
    process.stdout.write(`${JSON.stringify({ status: "duplicate", entry: duplicate, reason: "this worktree already holds or waits for the stack; put every selected spec in one run per head" })}\n`);
    return DUPLICATE_EXIT;
  }
  function releaseRun() {
    releaseMachineSlot(machineSlot, lockDir, owner.token);
    release(lockDir, owner);
  }
  const foreign = [...values["foreign-compose"], ...(process.env.VIBE_E2E_FOREIGN_COMPOSE ?? "").split(",")]
    .map((name) => name.trim()).filter(Boolean);
  const waiter = path.join(e2eWaitersDir(lockDir), `${owner.token}.json`);
  const deadline = Date.now() + waitSeconds * 1000;
  let attempt;
  const abort = new AbortController();
  const interrupted = () => abort.abort(new Error('e2e admission interrupted'));
  process.once('SIGINT', interrupted); process.once('SIGTERM', interrupted);
  try {
    mkdirSync(e2eWaitersDir(lockDir), { recursive: true });
    writeFileSync(waiter, JSON.stringify(owner), { mode: 0o600 });
    for (;;) {
      // A machine-wide exclusive heavy reservation (a capture or timing run) is waited out before the stack is taken.
      const reserved = exclusiveReservation();
      if (reserved) {
        attempt = { acquired: false, holder: { exclusiveReservation: reserved.pid ?? "publishing" } };
        if (Date.now() >= deadline) break;
        await pause(Math.min(POLL_MS, Math.max(1, deadline - Date.now())), undefined, { signal: abort.signal });
        continue;
      }
      const admission = await waitForReloadFence(worktree, { recordFile: waiter, owner, deadline, signal: abort.signal });
      if (!admission.ready) { attempt = { acquired: false, holder: { reloadFence: admission.fence } }; break; }
      attempt = await acquire(lockDir, owner, { waitSeconds: Math.max(0, (deadline - Date.now()) / 1000), signal: abort.signal });
      if (!attempt.acquired) {
        break;
      }
      const machineHolder = claimMachineSlot(machineSlot, lockDir, owner, lease => isAlive(lease.pid) || pendingChildGroupAlive(lockDir, lease));
      const busyProject = machineHolder ? null : runningForeignCompose(foreign);
      // Checked again after taking the stack, so a reservation published meanwhile is never crossed.
      const reservedNow = machineHolder || busyProject ? null : exclusiveReservation();
      if (!machineHolder && !busyProject && !reservedNow) {
        break;
      }
      releaseRun();
      attempt = { acquired: false, holder: machineHolder ?? (busyProject ? { composeProject: busyProject } : { exclusiveReservation: reservedNow.pid ?? "publishing" }) };
      if (Date.now() >= deadline) {
        break;
      }
      await pause(Math.min(POLL_MS, Math.max(1, deadline - Date.now())), undefined, { signal: abort.signal });
    }
    abort.signal.throwIfAborted();
  } catch (error) {
    if (attempt?.acquired) releaseRun();
    throw error;
  } finally {
    rmSync(waiter, { force: true });
    process.off('SIGINT', interrupted); process.off('SIGTERM', interrupted);
  }
  if (!attempt.acquired) {
    process.stdout.write(`${JSON.stringify({ status: "busy", holder: attempt.holder })}\n`);
    return BUSY_EXIT;
  }
  // Admission follows the queue: another build can consume space while this
  // run waits. Caller-owned projects and verified --no-build runs are exempt.
  if (!selectedProject && isContainerizedBuild(payloadCommand, payloadArgs)) {
    try { requireDockerDisk(); }
    catch (error) { releaseRun(); throw error; }
  }
  // Fingerprint after waiting: queued edits must not be reported as the command's inputs.
  let source;
  try {
    source = testedSource(worktree, tested);
    if (!sameSource(enteredSource, source)) throw new Error(`SOURCE-MOVED while queued ${JSON.stringify(enteredSource)} -> ${JSON.stringify(source)}`);
    if (values['source-hash'] !== undefined && values['source-hash'] !== source.treeSha256) {
      throw new Error('SOURCE-HASH-MISMATCH --source-hash must identify the current working tree');
    }
  }
  catch (error) { releaseRun(); throw error; }
  const generatedProject = !selectedProject;
  const buildsImages = certifiesComposeImages(payloadCommand, payloadArgs, owner.worktree, owner.cwd);
  const containerizedBuild = generatedProject && buildsComposeImages(payloadCommand, payloadArgs);
  const dockerReady = generatedProject && spawnSync(process.env.VIBE_E2E_DOCKER || "docker", ["version"],
    { encoding: "utf8", timeout: 10_000 }).status === 0;
  if (containerizedBuild && !dockerReady) { releaseRun(); throw new Error("Owned E2E build needs Docker."); }
  const cleanupFile = path.join(path.dirname(lockDir), `e2e-cleanup-${owner.token}.json`);
  let cleanupRecord;
  const managedHome = lockDir === defaultLockDir() ? os.homedir() : undefined;
  if (dockerReady) {
    try {
      const docker = process.env.VIBE_E2E_DOCKER || "docker";
      cleanupRecord = reserveGeneratedE2E({ token: owner.token.replace(/-/g, ""), project: composeProject, owner,
        startedAt: new Date().toISOString(), plannedTags: plannedLocalTags(docker, composeProject, worktree, payloadCommand, payloadArgs),
        discoverImages: generatedProject, file: cleanupFile },
      { home: managedHome });
      if (containerizedBuild) cleanupRecord.requiredBuiltTags = [];
    } catch (error) {
      releaseRun();
      throw error;
    }
  }
  // Caller-owned compose resources have no Docker cleanup ledger. Their child still owns the machine lease.
  const commandRecord = cleanupRecord ?? { kind: 'e2e', owner, token: owner.token.replace(/-/g, ''),
    file: path.join(path.dirname(lockDir), `e2e-command-${owner.token}.json`) };
  process.stderr.write(`e2e-lock: compose project ${composeProject}\ne2e-lock: testing ${tested}\ne2e-lock: source ${JSON.stringify(source)}\n`);
  const images = { project: composeProject, worktree: owner.worktree, cwd:owner.cwd, head: tested, source, argv: payload, command: [command, ...args].join(" "),
    records: path.join(path.dirname(lockDir), "e2e-images") };
  let outcome;
  try {
    outcome = await withStableSource(worktree, async current => {
      if (!sameSource(source, current)) throw new Error('SOURCE-MOVED before E2E command startup');
      const stale = imageProblem(images);
      if (stale) {
        process.stderr.write(`${stale}\n`);
        return { exitCode: 1, executed: false };
      }
      let childEnv = { ...process.env, COMPOSE_PROJECT_NAME: composeProject };
      if (containerizedBuild) {
        prepareRunOwnedBuild(cleanupRecord, { home: managedHome });
        const docker = process.env.VIBE_E2E_DOCKER || "docker";
        const dockerBinary = path.isAbsolute(docker) ? docker
          : execFileSync("which", [docker], { encoding: "utf8", timeout: 10_000 }).trim();
        installOwnedBuildShim(cleanupRecord, dockerBinary);
        childEnv = ownedBuildEnvironment(cleanupRecord, childEnv);
      }
      invalidateImages(images);
      return { exitCode: await runCommand(command, args, childEnv, commandRecord), executed: true };
    }, { head: tested });
    if (cleanupRecord) cleanupRecord.buildFinished = outcome.executed && outcome.exitCode === 0;
    if (containerizedBuild && outcome.executed) {
      recordBuiltTags(cleanupRecord);
    }
    if (buildsImages && outcome.executed && outcome.exitCode === 0) recordImagesOrSay(images);
    return outcome.exitCode;
  } catch (error) {
    if (!error.message.startsWith('SOURCE-MOVED')) throw error;
    outcome = { exitCode: 1, startedSource: source, error: error.message };
    process.stderr.write(`${error.message} during the run\n`);
    const after = execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    if (after !== tested) process.stderr.write(`HEAD-MOVED from ${tested.slice(0, 12)} to ${after.slice(0, 12)} during the run\n`);
    return 1;
  } finally {
    try {
      if (helper) recordHelperResources(helper, composeProject);
      if (dockerReady) {
        try { reconcileGeneratedE2E(cleanupRecord, { allowCurrentOwner: true, home: managedHome }); }
        catch (error) {
          process.stderr.write(`LEFTOVER ${composeProject}: ${String(error instanceof Error ? error.message : error)}\n`);
        }
      }
      if (outcome) {
        const gitDir = execFileSync('git', ['-C', worktree, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).trim();
        const receipts = path.join(gitDir, 'vibe-e2e-results');
        mkdirSync(receipts, { recursive: true });
        writeFileSync(path.join(receipts, `${owner.token}.json`), `${JSON.stringify({ command: owner.command, startedAt: owner.startedAt, ...outcome }, null, 2)}\n`, { mode: 0o600 });
      }
    } finally {
      if (!cleanupRecord) {
        rmSync(commandRecord.file, { force: true });
        rmSync(path.join(path.dirname(lockDir), `e2e-gate-${commandRecord.token}.ready`), { force: true });
      }
      releaseRun();
    }
  }
}

/**
 * The fleet helper a run belongs to (`--helper <name> --helper-orch <orchDir>`), or null. The run uses the Compose
 * project the helper was started with, which this lock never removes, so the helper records it to be reconciled.
 */
function runHelper(values, requestedProject) {
  if (!values.helper && !values["helper-orch"]) return null;
  if (!values.helper || !values["helper-orch"]) throw new Error("--helper and --helper-orch go together");
  const orchDir = path.resolve(values["helper-orch"]);
  let project;
  try { project = JSON.parse(readFileSync(path.join(orchDir, "helpers.json"), "utf8"))[values.helper]?.project; }
  catch (error) { throw new Error(`Helper ${values.helper} cannot be read: ${error instanceof Error ? error.message : String(error)}`); }
  if (typeof project !== "string" || !project) throw new Error(`Helper ${values.helper} was started without --project, so its stack cannot be recorded`);
  if (requestedProject && requestedProject !== project) throw new Error(`Helper ${values.helper} owns Compose project ${project}, not ${requestedProject}`);
  return { name: values.helper, orchDir, project };
}

/** Records the run's Compose resources on its helper, so the helper's PR-terminal reconcile removes them. Says when it cannot. */
function recordHelperResources(helper, project) {
  const result = spawnSync(process.execPath, [HELPERS_SCRIPT, helper.orchDir, "resources", helper.name, "--project", project],
    { encoding: "utf8", timeout: 60_000 });
  if (result.status !== 0) {
    const reason = String(result.error?.message ?? result.stderr ?? "").trim().replace(/\s+/g, " ").slice(0, 300);
    process.stderr.write(`HELPER-RESOURCES-NOT-RECORDED ${helper.name} ${project}: ${reason || `exit ${result.status}`}\n`);
  }
}

/** The image record is optional: a refused write is said, never fails a run that passed. */
function recordImagesOrSay(images) {
  try { recordImages(images); }
  catch (error) {
    process.stderr.write(`IMAGES-NOT-RECORDED ${error instanceof Error ? error.message : String(error)}; the next run builds fresh\n`);
  }
}

export const ESCALATION_JUSTIFICATION = "Reserve the shared setup for the automatic checks";

async function runChildGate([gate, command, ...args]) {
  let commandChild;
  let interrupted;
  const receive = (signal) => {
    if (interrupted) return;
    interrupted = signal;
    if (!commandChild) return;
    // The gate is the owned group leader. Its own copy of the relayed signal is ignored above.
    try { process.kill(-process.pid, signal); }
    catch (error) { if (error?.code === 'ESRCH') commandChild.kill(signal); else throw error; }
  };
  for (const signal of COMMAND_SIGNALS) process.on(signal, receive);
  try {
    const until = Date.now() + 60_000;
    while (!interrupted && Date.now() < until) {
      let token;
      try { token = readFileSync(gate, 'utf8'); }
      catch (error) { if (error?.code !== 'ENOENT') throw error; }
      if (token && /^[a-f0-9]{32}$/i.test(token) && gate.endsWith(`e2e-gate-${token}.ready`)) {
        return await new Promise((resolve, reject) => {
          commandChild = spawn(command, args, { stdio: 'inherit', env: process.env });
          commandChild.once('error', reject);
          commandChild.once('close', (code, signal) => resolve(code ?? 128 + (os.constants.signals[signal] ?? 0)));
        });
      }
      await pause(50);
    }
    if (interrupted) return 128 + (os.constants.signals[interrupted] ?? 0);
    throw new Error('E2E child launch was never acknowledged');
  } finally {
    for (const signal of COMMAND_SIGNALS) process.off(signal, receive);
  }
}

/**
 * Bounded cleanup CLI entry shared by root handoff and fleet terminal events. With --orch-dir it also finds, through
 * `git worktree list`, finished worktrees no board row names (worktree-sweep.mjs). `record` saves a worktree an
 * orchestrator or worker created. The far host's `requests` feed the primary's `verdicts` for the far sweep.
 * `leftover` holds every kept line. `temporary` repeats those that say nothing lasting about their tree and `unvisited`
 * those of trees no pass has reached, so the recurring report (cleanup-pass.mjs) can keep a tree's last known reason.
 * `settled` names the rows and trees whose earlier line no longer stands.
 */
async function runCleanupSweep(argv) {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true,
    options: { 'orch-dir': { type: 'string' }, where: { type: 'string' }, 'state-dir': { type: 'string' }, record: { type: 'string' },
      requests: { type: 'string' }, verdicts: { type: 'string' }, worktree: { type: 'string' }, repo: { type: 'string' }, kind: { type: 'string' },
      ticket: { type: 'string' }, pr: { type: 'string' } } });
  const [action] = positionals;
  if (action === 'status') return { pending: pendingOwnedCleanups() };
  if (action === 'record') {
    if (!values.worktree || !values.repo || !values.kind) throw new Error('cleanup-sweep record needs --worktree, --repo, --kind and --ticket or --pr');
    return recordCreatedWorktree({ worktree: values.worktree, repo: values.repo, kind: values.kind, ticket: values.ticket ?? null, pr: values.pr ?? null });
  }
  if (values.where && !['local', 'remote'].includes(values.where)) throw new Error('--where must be local or remote');
  const where = values.where ?? 'local';
  const board = values['orch-dir'] && readJsonIfPresent(path.join(values['orch-dir'], 'board.json'));
  if (action === 'requests') return cleanupRequests(board, { where });
  if (action === 'verdicts') return primaryVerdicts(values.requests && readJsonIfPresent(values.requests, { quiet: true }));
  if (action !== 'sweep') throw new Error('Usage: e2e-lock.mjs cleanup-sweep status|sweep|record|requests|verdicts');
  const deadline = Date.now() + 30_000;
  // A missing or unreadable verdicts file is no verdict: every lookup through it fails, so every tree is kept.
  const readers = values.verdicts ? verdictReaders(readJsonIfPresent(values.verdicts, { quiet: true })) : {};
  // Leave part of the visit budget for sweeping registered worktrees even on a full board.
  const fleet = values['orch-dir'] ? await registerFleetWriterRetirements(values['orch-dir'],
    { deadline, where, maxRecords: 8, ...(values['state-dir'] ? { stateDir: values['state-dir'] } : {}), ...(readers.readPr ? { readPr: readers.readPr } : {}) })
    : { registered: [], leftover: [], visited: 0, temporary: [], settled: [] };
  const found = values['orch-dir'] ? await discoverWorktreeRetirements({ deadline, ...readers, repos: boardRepos(board, where) })
    : { registered: [], kept: [], pending: [], visited: 0, temporary: [], unvisited: [], settled: [] };
  const worktreeReports = new Map();
  const result = await sweepOwnedCleanups({ forceDiscovery: true, deadline,
    maxRecords: Math.max(0, remainingCleanupBudget(fleet.visited) - found.visited),
    record: values.record ?? null, ...readers, ...(values['orch-dir'] ? { worktreeReports, findPr: readers.findPr ?? branchPrs } : {}) });
  const temporary = [...fleet.temporary, ...found.temporary, ...(result.temporary ?? [])];
  const unvisited = [...found.unvisited, ...(result.unvisited ?? [])];
  const deferred = found.pending.concat(found.registered).filter((tree) => !worktreeReports.has(tree)).map((tree) => {
    if (!existsSync(tree)) return `KEPT ${tree}: missing on disk`;
    const known = lastKeptReason(tree);
    const line = `KEPT ${tree}: ${known?.reason ?? 'retirement queued for a later pass'}`;
    if (!known) unvisited.push(line);
    else if (known.temporary) temporary.push(line);
    return line;
  });
  const removedReasons = Object.fromEntries([...worktreeReports].filter(([, reason]) => reason));
  return { ...result, removedReasons, registered: [...fleet.registered, ...found.registered],
    leftover: [...fleet.leftover, ...found.kept, ...result.leftover, ...deferred], temporary, unvisited,
    settled: [...fleet.settled, ...found.settled, ...(result.settled ?? [])] };
}

/** A JSON file's value, or null when it does not exist (or, with `quiet`, cannot be read). */
function readJsonIfPresent(file, { quiet = false } = {}) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) {
    if (quiet || error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function diskCommand([action, command, ...args]) {
  if (action === 'stack-intent') return isContainerizedStack(command, args) ? 0 : 1;
  if (action === 'intent') return isContainerizedBuild(command, args) ? 0 : 1;
  if (action !== 'check') throw new Error('Unknown disk admission action');
  process.stdout.write(JSON.stringify(requireDockerDisk()) + '\n');
  return 0;
}

/** Shared CLI result, failure reporting and exit status for the shipped entry and isolated fixture. */
export function e2eLockCli(argv, machineSlot = MACHINE_SLOT) {
  const task = argv[0] === 'heavy-wait'
    ? Promise.resolve(heavyWait(argv.slice(1), machineSlot))
    : argv[0] === 'child-gate'
    ? runChildGate(argv.slice(1))
    : argv[0] === 'cleanup-sweep'
      ? runCleanupSweep(argv.slice(1))
      : ['check', 'intent', 'stack-intent'].includes(argv[0])
        ? diskCommand(argv) : runE2e(argv, machineSlot);
  return task.then(
    (code) => {
      if (typeof code === 'number') {
        process.exitCode = code;
        return;
      }
      process.stdout.write(JSON.stringify(code) + '\n');
    },
    (error) => {
      if (isSandboxRefusal(error)) process.stdout.write(`${JSON.stringify(escalation(error, ESCALATION_JUSTIFICATION))}\n`);
      process.exitCode = failScript(error, 2);
    }
  );
}

/** `heavy-wait [--stack]` prints `BUSY <reason>` when a heavy slot taken now would sit waiting inside it, else `FREE`.
 * slot-lock.sh asks before taking a slot, so the waiter queues outside every slot. */
function heavyWait(argv, machineSlot) {
  let reason = reloadFenceStatus(process.cwd()).held ? "the skill reload fence for this checkout is held" : null;
  if (!reason && argv.includes("--stack")) {
    const lockDir = defaultLockDir();
    const holder = readHolder(lockDir);
    const machine = machineSlotHolder(machineSlot);
    if (holder && (isAlive(holder.pid) || pendingChildGroupAlive(lockDir, holder))) reason = `the e2e stack is held by ${holder.label ?? holder.pid}`;
    else if (machine) reason = `the machine e2e slot is held by ${machine.label ?? machine.ticket}`;
  }
  process.stdout.write(reason ? `BUSY ${reason}\n` : "FREE\n");
  return 0;
}

if (isEntryPoint(import.meta.url)) await e2eLockCli(process.argv.slice(2));
