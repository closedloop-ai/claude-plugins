import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { processStartStatus, readProcessStart } from '../../../shared/process-identity.mjs';
import { copyRunReports, runCommit } from '../../../lib/fleet-orchestrator/scripts/run-ledger.mjs';
import { regularJson, writeAtomic } from '../../../lib/vibe/scripts/owned-state.mjs';

const entry = fileURLToPath(import.meta.url);
const statusFile = (dir, kind) => join(dir, `${kind}.json`);
function readStatus(dir, kind) {
  try { return regularJson(statusFile(dir, kind)); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/** Give the run its own process group and file descriptors before returning its ID to the caller. */
async function start(root, command, args, label, input, reports) {
  const id = randomUUID();
  const dir = join(root, id);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(dir, { mode: 0o700 });
  if (input) writeAtomic(statusFile(dir, 'input'), input);
  if (reports) writeAtomic(statusFile(dir, 'requested-reports'), reports);
  const fd = openSync(join(dir, 'run.log'), 'wx', 0o600);
  try {
    const child = spawn(process.execPath, [entry, 'run', dir, command, ...args], {
      detached: true, stdio: ['ignore', fd, fd],
    });
    await once(child, 'spawn');
    child.unref();
    writeAtomic(statusFile(dir, 'owner'), { pid: child.pid, identity: readProcessStart(child.pid), ...(label ? { label } : {}) });
    console.log(id);
  } finally {
    closeSync(fd);
  }
}

/** Wait on the same admission and payload as the attached run and publish their exit status. */
async function run(dir, command, args) {
  try {
    const child = spawn(command, args, { stdio: 'inherit', env: { ...process.env, FLEET_SLOT_RUN_DIR: dir } });
    const [exitCode, signal] = await once(child, 'exit');
    copySlotReports(dir);
    writeAtomic(statusFile(dir, 'result'), { status: 'finished', exitCode, signal });
  } catch (error) {
    console.error(error.message);
    copySlotReports(dir);
    writeAtomic(statusFile(dir, 'result'), { status: 'failed', exitCode: 1 });
  }
}

/** Snapshot requested reports before publishing terminal status. */
function copySlotReports(dir) {
  try {
    const request = readStatus(dir, 'requested-reports');
    if (request) writeAtomic(statusFile(dir, 'reports'), copyRunReports(request.cwd, request.files));
  } catch (error) {
    console.error(`slot-run: report collection failed (${error.code ?? 'read failed'})`);
  }
}

/** Read a bounded log tail even if the run wrote a single very long line. */
function tail(file) {
  const fd = openSync(file, 'r');
  try {
    const { size } = fstatSync(fd);
    const bytes = Buffer.alloc(Math.min(size, 32 * 1024));
    const length = readSync(fd, bytes, 0, bytes.length, size - bytes.length);
    return bytes.subarray(0, length).toString('utf8').trimEnd().split('\n').slice(-20).join('\n');
  } finally {
    closeSync(fd);
  }
}

const RUN_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

/** Accept a full run ID or a unique prefix of one; an ambiguous prefix lists every candidate. */
function resolveRunId(root, value) {
  if (RUN_ID.test(value)) return value;
  if (!/^[a-f0-9][a-f0-9-]{3,35}$/.test(value)) throw new Error('expected a slot run ID or a prefix of at least 4 characters');
  let names;
  try { names = readdirSync(root); }
  catch (error) { if (error.code === 'ENOENT') names = []; else throw error; }
  const candidates = names.filter(name => RUN_ID.test(name) && name.startsWith(value)).sort();
  if (candidates.length === 1) return candidates[0];
  if (candidates.length === 0) throw new Error('slot run ID was not found');
  throw new Error(`slot run ID prefix ${value} matches ${candidates.length} runs: ${candidates.join(' ')}`);
}

/** Keep every other heavy-slot holder this run's status polls saw while it held its slot, first and last seen. */
function recordCoTenants(dir, owner, holders, live, now = new Date().toISOString()) {
  const saved = readStatus(dir, 'cotenants') ?? { seen: [] };
  if (!live || holders === undefined) return saved.seen;
  const own = owner?.label ? `${owner.label} pid ` : null;
  const all = holders.split(';').map(holder => holder.trim()).filter(Boolean);
  // Before its own slot is granted, the other holders are what it waits on, not co-tenants.
  if (own && !all.some(holder => holder.startsWith(own))) return saved.seen;
  const lines = all.filter(holder => !(own && holder.startsWith(own)));
  if (lines.length === 0) return saved.seen;
  const byHolder = new Map(saved.seen.map(entry => [entry.holder, entry]));
  for (const holder of lines) {
    const previous = byHolder.get(holder);
    byHolder.set(holder, { holder, firstSeen: previous?.firstSeen ?? now, lastSeen: now });
  }
  const seen = [...byHolder.values()];
  writeAtomic(statusFile(dir, 'cotenants'), { seen });
  return seen;
}

function status(root, value, holders) {
  const id = resolveRunId(root, value);
  const dir = join(root, id);
  const owner = readStatus(dir, 'owner');
  const result = readStatus(dir, 'result');
  if (!owner && !result) throw new Error('slot run ID was not found');
  const live = owner ? processStartStatus(owner.pid, owner.identity) : 'unknown';
  // The process can finish between the first read and the liveness check.
  const state = result ?? readStatus(dir, 'result')
    ?? { status: { live: 'running', dead: 'orphaned', unknown: 'unknown' }[live] };
  const coTenants = recordCoTenants(dir, owner, holders, state.status === 'running');
  const payload = readStatus(dir, 'payload');
  const input = readStatus(dir, 'input');
  console.log(JSON.stringify({ id, ...state, ...(input ? { input } : {}), ...(payload ? { payload } : {}), coTenants, logTail: tail(join(dir, 'run.log')) }));
}

/** Return only owned reports for this exact run, independently of the console status tail. */
function evidence(root, value) {
  const id = resolveRunId(root, value);
  const dir = join(root, id);
  console.log(JSON.stringify({ log: readFileSync(join(dir, 'run.log'), 'utf8'), result: readStatus(dir, 'result'),
    payload: readStatus(dir, 'payload'), reports: readStatus(dir, 'reports') ?? [] }));
}

const [action, root, ...rest] = process.argv.slice(2);
const labelled = action === 'start' && rest[0] === '--label';
const label = labelled ? rest[1] : undefined;
const argumentsAfterLabel = labelled ? rest.slice(2) : rest;
const described = action === 'start' && argumentsAfterLabel[0] === '--describe';
const afterDescription = described ? argumentsAfterLabel.slice(3) : argumentsAfterLabel;
const requested = described && afterDescription[0] === '--reports';
const [value, ...args] = requested ? afterDescription.slice(2) : afterDescription;
try {
  const input = described ? { command: argumentsAfterLabel[2], commit: runCommit(argumentsAfterLabel[1]) } : undefined;
  const reports = requested ? { cwd: argumentsAfterLabel[1], files: JSON.parse(afterDescription[1]) } : undefined;
  if (action === 'start' && root && value && (!labelled || label)) await start(root, value, args, label, input, reports);
  else if (action === 'run' && root && value) await run(root, value, args);
  else if (action === 'status' && root && value && args.length === 0) status(root, value);
  else if (action === 'status' && root && value && args.length === 2 && args[0] === '--holders') status(root, value, args[1]);
  else if (action === 'reports' && root && value && args.length === 0) console.log(JSON.stringify(copyRunReports(root, JSON.parse(value))));
  else if (action === 'evidence' && root && value && args.length === 0) evidence(root, value);
  else throw new Error('expected start <run-dir> [--label <owner>] <command...> or status|evidence <run-dir> <id or prefix>');
} catch (error) {
  console.error(`slot-run: ${error.message}`);
  process.exitCode = 1;
}
