// Covers Docker scratch stacks only; scratch files follow the same ownership rule. Each worker gets its own scratch
// directory named with its worker id (`<scratch>/<worker-id>/`), creates its files there, and deletes only exact paths
// it created; an orchestrator brief never asks a worker to delete by prefix or glob.
import { capturedJson } from "../../vibe/scripts/captured-json.mjs";
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureOwnedDockerResources, removeOwnedDockerResources } from '../../vibe/scripts/owned-docker.mjs';
import { defaultLockDir, sameWorktreeEntry } from '../../vibe/scripts/e2e-lock.mjs';
import { currentMachineId, isMachineId } from '../../vibe/scripts/machine-id.mjs';
import { exportProofSession, git, proofSession, readSessionRecord, readSessionRecordFile, sessionLiveTicket,
  sessionRecordPath } from '../../vibe/scripts/session-record.mjs';
import { acquireLedgerLock, helperEntries, isAlive, pendingRecordedProcess, read, readIdentity, write } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUSY = 'LEFTOVER scratch helper ledger is busy';
const WRITER_NAME = /^[a-zA-Z0-9_.-]+$/;

/** Capture the exact live vibe or fleet writer lease that authorizes a scratch stack. */
export function captureScratchLease(orchDir, owner, worktree, ticket, carried) {
  return readScratchLease(orchDir, owner, worktree, sessionRecordPath(worktree), ticket, carried);
}

/** Bind scratch registration to the verified Git directory, using a TTL-only lease for an explicit recordless owner. */
export function prepareScratchLease(orchDir, owner, worktree, ticket, carried) {
  const sessionFile = sessionRecordPath(worktree);
  return (currentGitDir = git(worktree, ['rev-parse', '--absolute-git-dir'], { timeout: 1000 })) => {
    if (currentGitDir !== path.dirname(sessionFile)) throw new Error('scratch worktree Git directory changed during verification');
    return readScratchLease(orchDir, owner, worktree, sessionFile, ticket, carried, { allowExplicit: true });
  };
}

/** Confirm the lead's live scratch lease and export its machine identity and proof tuple. */
export function exportScratchProof(orchDir, { owner, ticket, worktree }, { host = os.hostname(), machineId = currentMachineId() } = {}) {
  if (!owner || !ticket || !worktree) throw new Error('proof-session needs owner, ticket and worktree');
  if (!WRITER_NAME.test(owner)) throw new Error('proof-session owner is malformed');
  const record = readSessionRecord(worktree);
  if (!record) {
    throw new Error(`proof-session found no vibe session record for the lead worktree ${worktree}; name the lead's vibe worktree for remote scratch-run, or use helpers.mjs scratch-run locally with --owner and --ticket`);
  }
  if (sessionLiveTicket(record) !== ticket) throw new Error('proof-session ticket differs from the originating session');
  readScratchLease(orchDir, owner, worktree, sessionRecordPath(worktree), ticket, undefined, { exporting: true });
  if (!isMachineId(machineId)) throw new Error('proof-session cannot identify this fleet machine');
  return { binding: exportProofSession(worktree, { committed: true }), host, machineId, owner, ticket };
}

function readScratchLease(orchDir, owner, worktree, sessionFile, ticket, carried, { exporting = false, allowExplicit = false } = {}) {
  if (carried !== undefined) {
    const { binding, host, machineId, owner: issuerOwner, ticket: issuerTicket } = carried ?? {};
    if (issuerOwner !== owner || issuerTicket !== ticket || typeof host !== 'string' || !host) {
      throw new Error(`scratch start refused: the carried lease is not a live ${owner} lease for ${ticket} held on another fleet host`);
    }
    if (!isMachineId(machineId)) throw new Error('scratch start refused: the carried lease has no valid machine ID; export it again with the current fleet scripts');
    const localId = currentMachineId();
    if (!localId) throw new Error('scratch start refused: could not identify this fleet machine');
    if (machineId === localId) throw new Error('scratch start refused: the carried lease is held by this same fleet machine');
    const proof = proofSession(worktree, binding);
    return { kind: 'carried', host, machineId, head: proof.head, sessionId: proof.sessionId, owner, ticket };
  }
  let session;
  let sessionMissing = false;
  try {
    session = readSessionRecordFile(sessionFile);
    sessionMissing = session === null && !lstatSync(sessionFile, { throwIfNoEntry: false });
  } catch { /* Fleet state is checked below. */ }
  if (session?.createdAt && session.status === 'active' && (!exporting || session.slug === owner)) {
    return { kind: 'vibe', createdAt: session.createdAt };
  }
  const file = path.join(process.env.LOCAL_STATE_DIR || path.join(orchDir, 'sessions'), owner + '.json');
  let state;
  let fleetMissing = false;
  try { state = JSON.parse(readFileSync(file, 'utf8')); } catch (error) { fleetMissing = error?.code === 'ENOENT'; }
  if (state?.cwd === path.resolve(worktree) && state.threadId && !state.ended) {
    return { kind: 'fleet', stateDir: path.dirname(file), name: owner, threadId: state.threadId };
  }
  // An explicit local owner can reserve a fresh project, but cannot override a recorded lease or attest remote proof.
  if (allowExplicit && sessionMissing && fleetMissing && WRITER_NAME.test(owner ?? '') && ticket?.trim()) {
    return { kind: 'explicit' };
  }
  throw new Error(`scratch start must run on the machine that holds the live writer lease: checked vibe session record ${sessionFile} and fleet state ${file}; neither contained an active lease for ${path.resolve(worktree)}; use fleet.sh <orchDir> remote scratch-run with the lead's lease, or helpers.mjs <orchDir> scratch-run with --owner and --ticket on a recordless local worktree`);
}

/** Whether two spellings name one directory: the same path, or one real path through a symlink. */
function sameDirectory(one, other) {
  if (typeof one !== 'string' || typeof other !== 'string') return false;
  if (path.resolve(one) === path.resolve(other)) return true;
  try { return realpathSync(one) === realpathSync(other); } catch { return false; }
}

/**
 * Whether the scratch stack's recorded writer lease has ended: handed off or archived, or replaced by another session
 * or thread, or its record removed. A record that cannot be read for another reason keeps the lease live.
 */
export function scratchLeaseTerminal(helper) {
  const lease = helper.writerLease;
  if (lease?.kind === 'vibe') {
    try {
      const current = readSessionRecord(helper.worktree);
      return !current || current.createdAt !== lease.createdAt || current.status === 'handed-off';
    } catch { return false; }
  }
  if (lease?.kind === 'fleet') {
    try {
      const current = JSON.parse(readFileSync(path.join(lease.stateDir, lease.name + '.json'), 'utf8'));
      return !sameDirectory(current.cwd, helper.worktree) || current.threadId !== lease.threadId
        || Boolean(current.ended && current.archivedAt);
    } catch (error) { return error?.code === 'ENOENT'; }
  }
  // A carried or explicit lease has no local writer lifecycle to read. Its recorded TTL is the terminal evidence.
  if (lease?.kind === 'carried' || lease?.kind === 'explicit') return Date.now() >= Date.parse(helper.expiresAt ?? '');
  return false;
}

const DOCKER_KINDS = ['containers', 'volumes', 'networks'];

/**
 * Reconcile creation-labelled stacks after TTL and lease termination. `onRemoving` saves the ledger once a stack is
 * marked, before its first resource is removed, so a renewal can tell even when this process stops partway.
 */
export function reconcileExpiredScratchHelpers(ledger, now, { capture = captureOwnedDockerResources,
  cleanup = removeOwnedDockerResources, alive = isAlive, identityOf = readIdentity,
  leaseTerminal = scratchLeaseTerminal, explicit = false, onRemoving = () => {},
  lockHeld = (worktree) => Boolean(sameWorktreeEntry(defaultLockDir(), worktree)) } = {}) {
  const findings = [];
  let changed = false;
  for (const [name, helper] of helperEntries(ledger)) {
    if (helper.kind !== "scratch" || helper.stoppedAt
      || !explicit && now < Date.parse(helper.expiresAt ?? "")) continue;
    const label = `${name} owner ${helper.owner ?? "unknown"} ticket ${helper.ticket ?? "unknown"}`;
    try {
      if (!helper.owner || !helper.ticket || !helper.worktree || !helper.project || !helper.ownerToken
        || !helper.writerLease || !Number.isFinite(Date.parse(helper.startedAt)) || !Number.isFinite(Date.parse(helper.expiresAt))) {
        throw new Error("scratch ownership or TTL is incomplete");
      }
      if (!explicit && !leaseTerminal(helper)) throw new Error('scratch writer lease remains active');
      if ((helper.pids ?? []).some((pid) => pendingRecordedProcess({ pid, identity: helper.identities?.[pid] }, alive, identityOf))
        || lockHeld(helper.worktree)) throw new Error("scratch process or lock remains active");
      const current = capture({ project: helper.project });
      const target = { ...current };
      for (const kind of DOCKER_KINDS) {
        const saved = new Map((helper.dockerResources?.[kind] ?? []).map((witness) => [witness.id, witness]));
        for (const witness of current[kind]) {
          // A legacy record could omit a resource because its engine clock was behind.
          // The reserved project and its launch token prove ownership even for that resource.
          if (witness.project !== helper.project || witness.ownerToken !== helper.ownerToken) throw new Error("scratch resource lacks exact owner and creation proof");
          const previous = saved.get(witness.id);
          if (previous && (previous.created !== witness.created || previous.ownerToken !== witness.ownerToken
              || previous.project !== witness.project)) throw new Error("scratch resource changed identity");
          saved.set(witness.id, witness);
        }
        target[kind] = [...saved.values()];
      }
      helper.dockerResources = target;
      helper.removalStartedAt = new Date(now).toISOString();
      // What the first attempt found. A retry after a partial removal finds less, and must not make the stack look whole.
      helper.removalIds ??= DOCKER_KINDS.flatMap((kind) => current[kind].map(({ id }) => id));
      helper.cleanupError = undefined;
      onRemoving();
      cleanup(target);
      helper.stoppedAt = new Date(now).toISOString();
      helper.cleanupError = undefined;
      changed = true;
    } catch (error) {
      helper.cleanupError = error instanceof Error ? error.message : String(error);
      findings.push(`LEFTOVER ${label}: ${helper.cleanupError}`);
      changed = true;
    }
  }
  return { findings, changed };
}

/** The registration limits of one scratch lease, also applied to each renewal. */
export function validScratchTtl(seconds) {
  return Number.isSafeInteger(seconds) && seconds >= 60 && seconds <= 86_400;
}

/** Whether a cleanup that began left every resource it found in place. */
function scratchStackIntact(helper, capture) {
  let current;
  try { current = capture({ project: helper.project }); }
  catch (error) { throw new Error(`a cleanup of this stack began at ${helper.removalStartedAt}, and Docker could not check what is left: ${error.message}`); }
  const left = new Set(DOCKER_KINDS.flatMap((kind) => current[kind].map(({ id }) => id)));
  return (helper.removalIds ?? []).every((id) => left.has(id));
}

/**
 * Extend a scratch lease for the holder of its owner token. Cleanup holds the same ledger lock from its expiry check
 * through the last removal, so either the stack keeps its new time or this reports that its removal began.
 */
export async function renewScratchLease(orchDir, { name, ownerToken, ttlSeconds, waitMs, now = Date.now,
  capture = captureOwnedDockerResources }) {
  if (!validScratchTtl(ttlSeconds)) throw new Error('scratch-renew needs a TTL of 60 to 86400 seconds.');
  const removing = `scratch stack ${name} is already being removed; start a new one with scratch-run`;
  let release;
  try { release = await acquireLedgerLock(orchDir, { waitMs }); }
  catch (error) {
    // A failed attempt leaves its error, so a mark without one is a removal that is still running.
    const helper = read(orchDir)[name];
    if (helper?.removalStartedAt && !helper.cleanupError) throw new Error(removing);
    throw error;
  }
  try {
    const ledger = read(orchDir);
    const helper = ledger[name];
    if (helper?.kind !== 'scratch') throw new Error(`no scratch stack is registered as ${name}`);
    if (!ownerToken || ownerToken !== helper.ownerToken) {
      throw new Error(`scratch stack ${name} needs its recorded owner token; nothing changed`);
    }
    if (helper.stoppedAt) throw new Error(`scratch stack ${name} was already removed at ${helper.stoppedAt}`);
    if (helper.removalStartedAt && !scratchStackIntact(helper, capture)) throw new Error(removing);
    helper.expiresAt = new Date(Math.max(now() + ttlSeconds * 1000, Date.parse(helper.expiresAt) || 0)).toISOString();
    helper.removalStartedAt = undefined;
    helper.removalIds = undefined;
    helper.cleanupError = undefined;
    write(orchDir, ledger);
    return { name, project: helper.project, expiresAt: helper.expiresAt };
  } finally { release(); }
}

function scratchProgramFile(orchDir, home = os.homedir()) {
  const digest = createHash('sha256').update(path.resolve(orchDir)).digest('hex');
  return path.join(home, '.codex', 'vibe', 'cleanup', 'scratch-programs', digest + '.json');
}

/** Register a fleet directory for bounded crash-recovery sweeps outside its worktree. */
export function registerScratchProgram(orchDir, home = os.homedir()) {
  const file = scratchProgramFile(orchDir, home);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const marker = path.join(home, '.codex', 'vibe', 'cleanup', 'pending');
  writeFileSync(marker, JSON.stringify({ pending: true }), { mode: 0o600 });
  const temp = file + '.' + process.pid + '.' + randomUUID() + '.tmp';
  writeFileSync(temp, JSON.stringify({ orchDir: path.resolve(orchDir) }), { mode: 0o600, flag: 'wx' });
  renameSync(temp, file);
}

/** Run a bounded expiry pass under the ledger lock. */
export async function sweepScratchHelpers(orchDir, { now = Date.now(), deadline = Date.now() + 30_000,
  clock = Date.now, maxRecords = 20, home = os.homedir(), ...checks } = {}) {
  if (clock() >= deadline || maxRecords <= 0) return { removed: [], leftover: [], visited: 0 };
  const initial = read(orchDir);
  const due = helperEntries(initial).filter(([, helper]) => helper.kind === 'scratch' && !helper.stoppedAt
    && now >= Date.parse(helper.expiresAt ?? '')).map(([name]) => name);
  const allScratch = helperEntries(initial).filter(([, helper]) => helper.kind === 'scratch');
  if (!due.length) {
    if (allScratch.length && allScratch.every(([, helper]) => helper.stoppedAt)) rmSync(scratchProgramFile(orchDir, home), { force: true });
    return { removed: [], leftover: [], visited: 0 };
  }
  let release;
  try { release = await acquireLedgerLock(orchDir, { waitMs: Math.min(1_000, Math.max(1, deadline - clock())), clock }); }
  catch { return { removed: [], leftover: [BUSY], unvisited: [BUSY], visited: 0 }; }
  try {
    const ledger = read(orchDir);
    const names = helperEntries(ledger).filter(([, helper]) => helper.kind === 'scratch' && !helper.stoppedAt
      && now >= Date.parse(helper.expiresAt ?? '')).map(([name]) => name).sort();
    const cursorFile = path.join(orchDir, 'scratch.cursor');
    let offset = 0;
    try { offset = Number(JSON.parse(readFileSync(cursorFile, 'utf8')).next) || 0; } catch { /* First pass. */ }
    let visited = 0;
    let changed = false;
    const removed = [];
    const leftover = [];
    for (let index = 0; index < Math.min(maxRecords, names.length); index += 1) {
      if (clock() >= deadline) break;
      const name = names[(offset + index) % names.length];
      visited += 1;
      const wasStopped = Boolean(ledger[name].stoppedAt);
      const result = reconcileExpiredScratchHelpers({ [name]: ledger[name] }, now,
        { ...checks, onRemoving: () => write(orchDir, ledger) });
      changed ||= result.changed;
      leftover.push(...result.findings);
      if (!wasStopped && ledger[name].stoppedAt) removed.push(name);
    }
    if (names.length) {
      const temp = cursorFile + '.' + process.pid + '.' + randomUUID() + '.tmp';
      writeFileSync(temp, JSON.stringify({ next: (offset + visited) % names.length }), { mode: 0o600, flag: 'wx' });
      renameSync(temp, cursorFile);
    }
    if (changed) write(orchDir, ledger);
    const remainingScratch = helperEntries(ledger).filter(([, helper]) => helper.kind === 'scratch');
    if (remainingScratch.length && remainingScratch.every(([, helper]) => helper.stoppedAt)) rmSync(scratchProgramFile(orchDir, home), { force: true });
    return { removed, leftover, visited };
  } finally { release(); }
}


function command(bin, args) {
  const result = spawnSync(bin, args, { encoding: 'utf8', timeout: 120_000 });
  if (result.error || result.status !== 0) throw new Error(`Scratch command failed: ${bin} ${args.slice(0, 3).join(' ')}: ${String(result.stderr ?? result.error ?? '').trim()}`);
  return String(result.stdout ?? '').trim();
}

/** Label every service, named volume and network so exact helper witnesses can verify ownership. */
export function scratchOverlay(config, ownerToken, project) {
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(project ?? '')) throw new Error('Scratch overlay needs its exact Compose project.');
  if (!config?.services || Object.keys(config.services).length === 0) throw new Error('Scratch Compose file has no services.');
  const volumes = config.volumes ?? {};
  for (const service of Object.values(config.services)) {
    if (service.build) throw new Error('Scratch wrapper does not own locally built service images.');
    if (service.privileged || service.network_mode || service.pid || service.ipc || service.userns_mode
      || service.uts || service.devices?.length || service.cap_add?.length || service.security_opt?.length
      || service.volumes_from?.length || service.secrets?.length || service.configs?.length) {
      throw new Error('Scratch service requests privileged or host resources.');
    }
    for (const mount of service.volumes ?? []) {
      if (!mount || mount.type !== 'volume' || !mount.source || !Object.hasOwn(volumes, mount.source)) {
        throw new Error('Scratch wrapper requires project-owned named volumes and refuses host binds.');
      }
    }
  }
  const volumeProblem = Object.entries(volumes).some(([key, volume]) => volume.external
    || volume.name && volume.name !== `${project}_${key}` || volume.driver_opts
    || volume.driver && volume.driver !== 'local');
  const networkProblem = Object.entries(config.networks ?? {}).some(([key, network]) => network.external
    || network.name && network.name !== `${project}_${key}` || network.driver_opts
    || network.driver && network.driver !== 'bridge');
  if (volumeProblem || networkProblem) {
    throw new Error('Scratch wrapper cannot claim explicit, shared or host-backed Docker resources.');
  }
  const labels = { 'vibe.owner-token': ownerToken };
  return {
    services: Object.fromEntries(Object.keys(config.services).map((name) => [name, { labels }])),
    volumes: Object.fromEntries(Object.keys(config.volumes ?? {}).map((name) => [name, { labels }])),
    networks: Object.fromEntries(Object.keys(config.networks ?? {}).map((name) => [name, { labels }])),
  };
}

const POSTGRES_MEMORY = ['shared_buffers', 'effective_cache_size'];
const POSTGRES_UNITS = { B: 1, kB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };

/**
 * The bytes a Postgres memory setting names (a bare number counts 8 kB pages), or null when this check cannot read it:
 * Postgres also takes forms such as hex (`0x8000`) and reads a leading zero as octal.
 */
function postgresBytes(value) {
  const match = /^(\d+(?:\.\d+)?)\s*(B|kB|MB|GB|TB)?$/.exec(String(value).trim());
  return match && !/^0\d/.test(match[1]) ? Math.round(Number(match[1]) * (match[2] ? POSTGRES_UNITS[match[2]] : 8192)) : null;
}

/** The memory settings a server command sets (`-c name=value`, `-cname=value`, `--name=value`, `-B`); the last one wins, as in Postgres. */
function postgresCommandSettings(command) {
  const args = command.map(String);
  const settings = {};
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at];
    if (arg === '-B' || /^-B\d/.test(arg)) { settings.shared_buffers = arg === '-B' ? args[++at] ?? '' : arg.slice(2); continue; }
    const assignment = arg === '-c' ? args[++at] ?? '' : arg.startsWith('-c') ? arg.slice(2) : arg.startsWith('--') ? arg.slice(2) : null;
    const equals = assignment?.indexOf('=') ?? -1;
    if (equals < 0) continue;
    const name = assignment.slice(0, equals).trim().toLowerCase().replaceAll('-', '_');
    if (POSTGRES_MEMORY.includes(name)) settings[name] = assignment.slice(equals + 1).trim();
  }
  return settings;
}

/**
 * Pair a scratch Postgres cgroup limit with the server's buffer and cache estimates: a value the service's command sets
 * is kept, and only an unset one is derived from the limit. Refuses a shared_buffers that does not fit under the limit;
 * a value this check cannot read is kept as written, with a warning and no limit check, since vibe never blocks work on
 * a check it cannot make. Returns the settings it starts with, or undefined for a service that is not Postgres.
 */
function boundScratchPostgres(service, serviceName) {
  const isPostgres = /(?:^|\/)(?:postgres(?:ql)?|postgis|pgvector|timescaledb)(?=[:@]|$)/i.test(service.image ?? '')
    || Object.keys(service.environment ?? {}).some((name) => /^POSTGRES_(USER|PASSWORD|DB|HOST_AUTH_METHOD)$/.test(name));
  if (!isPostgres) return undefined;

  const limits = service.deploy?.resources?.limits;
  const mib = 1024 ** 2;
  // Compose's normalized config uses byte counts, but also accept its size literal forms.
  const size = /^(\d+(?:\.\d+)?)([kmgtp]?)i?b?$/i.exec(String(service.mem_limit ?? limits?.memory ?? ''));
  const bytes = size ? Number(size[1]) * 1024 ** ' kmgtp'.indexOf(size[2].toLowerCase() || ' ') : 0;
  const limit = Number.isSafeInteger(bytes) && bytes >= mib ? bytes : 4096 * mib;
  const command = service.command?.length ? [...service.command] : ['postgres'];
  const explicit = postgresCommandSettings(command);
  const derived = { shared_buffers: `${Math.max(128, Math.floor(limit / 4096))}kB`, effective_cache_size: `${Math.floor(limit * 0.75 / 1024)}kB` };
  const settings = { memLimit: limit };
  for (const setting of POSTGRES_MEMORY) {
    const value = explicit[setting] ?? derived[setting];
    const valueBytes = postgresBytes(value);
    const warning = valueBytes === null
      ? `Scratch service ${serviceName} sets ${setting}=${value}, which this check cannot read; it is kept as written and not checked against the memory limit.`
      : null;
    if (warning) process.stderr.write(`scratch-run: WARN ${warning}\n`);
    settings[setting] = { value, bytes: valueBytes, from: Object.hasOwn(explicit, setting) ? 'compose' : 'derived', ...(warning ? { warning } : {}) };
  }
  if (settings.shared_buffers.bytes !== null && settings.shared_buffers.bytes >= limit) {
    throw new Error(`Scratch service ${serviceName} sets shared_buffers=${settings.shared_buffers.value} (${settings.shared_buffers.bytes} bytes), which does not fit its memory limit of ${limit} bytes; lower shared_buffers or raise mem_limit.`);
  }
  service.mem_limit = limit;
  if (limits?.memory !== undefined) limits.memory = limit;
  service.command = [...command, ...POSTGRES_MEMORY.filter((setting) => !Object.hasOwn(explicit, setting)).flatMap((setting) => ['-c', `${setting}=${derived[setting]}`])];
  return settings;
}

/** Reserve, label, launch and capture one PostgreSQL/perf/seed scratch Compose project. */
export function runScratchStack({ orchDir, name, owner, ticket, worktree, ttlSeconds, composeFile, carriedLease },
  { run = command, docker = process.env.VIBE_E2E_DOCKER || 'docker' } = {}) {
  if (!validScratchTtl(ttlSeconds) || !existsSync(composeFile)) {
    throw new Error('Scratch stack needs an existing Compose file and TTL of 60 to 86400 seconds.');
  }
  const token = randomUUID().replace(/-/g, '');
  const project = `vibe-scratch-${token}`;
  const helper = path.join(HERE, 'helpers.mjs');
  // A Compose file the wrapper refuses is refused before registration, so no active entry blocks a retry by name.
  const config = capturedJson(run(docker, ['compose', '--project-name', project, '-f', composeFile, 'config', '--format', 'json']));
  scratchOverlay(config, token, project);
  const postgresSettings = {};
  for (const [service, spec] of Object.entries(config.services)) {
    const settings = boundScratchPostgres(spec, service);
    if (settings) postgresSettings[service] = settings;
  }
  const recorded = Object.keys(postgresSettings).length ? ['--postgres-settings', JSON.stringify(postgresSettings)] : [];
  run(process.execPath, [helper, orchDir, 'start', name, '--kind', 'scratch', '--owner', owner, '--ticket', ticket,
    '--worktree', worktree, '--project', project, '--ttl-seconds', String(ttlSeconds),
    ...(carriedLease === undefined ? [] : ['--carried-lease', carriedLease])]);
  const ledger = JSON.parse(readFileSync(path.join(orchDir, 'helpers.json'), 'utf8'));
  const ownerToken = ledger[name]?.ownerToken;
  if (!ownerToken || ledger[name]?.project !== project) throw new Error('Scratch owner was not recorded before Docker launch.');
  const overlay = scratchOverlay(config, ownerToken, project);
  const overlayDir = path.join(orchDir, 'scratch-overlays');
  mkdirSync(overlayDir, { recursive: true, mode: 0o700 });
  const overlayFile = path.join(overlayDir, `${token}.json`);
  const snapshotFile = path.join(overlayDir, `${token}-checked.json`);
  // Compose must read the private bytes that passed isolation, not the caller's mutable path.
  writeFileSync(snapshotFile, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
  writeFileSync(overlayFile, JSON.stringify(overlay), { mode: 0o600, flag: 'wx' });
  try {
    run(docker, ['compose', '--project-name', project, '-f', snapshotFile, '-f', overlayFile, 'up', '-d']);
    run(process.execPath, [helper, orchDir, 'resources', name, '--project', project, ...recorded]);
  } finally { rmSync(overlayFile, { force: true }); rmSync(snapshotFile, { force: true }); }
  return { name, project, ownerToken, expiresAt: ledger[name].expiresAt, ...(recorded.length ? { postgresSettings } : {}) };
}
