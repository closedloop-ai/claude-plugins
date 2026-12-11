import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, fstatSync, mkdirSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { processStartStatus, readProcessStart } from '../../../shared/process-identity.mjs';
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
async function start(root, command, args) {
  const id = randomUUID();
  const dir = join(root, id);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(dir, { mode: 0o700 });
  const fd = openSync(join(dir, 'run.log'), 'wx', 0o600);
  try {
    const child = spawn(process.execPath, [entry, 'run', dir, command, ...args], {
      detached: true, stdio: ['ignore', fd, fd],
    });
    await once(child, 'spawn');
    child.unref();
    writeAtomic(statusFile(dir, 'owner'), { pid: child.pid, identity: readProcessStart(child.pid) });
    console.log(id);
  } finally {
    closeSync(fd);
  }
}

/** Wait on the same admission and payload as the attached run and publish their exit status. */
async function run(dir, command, args) {
  try {
    const child = spawn(command, args, { stdio: 'inherit' });
    const [exitCode, signal] = await once(child, 'exit');
    writeAtomic(statusFile(dir, 'result'), { status: 'finished', exitCode, signal });
  } catch (error) {
    console.error(error.message);
    writeAtomic(statusFile(dir, 'result'), { status: 'failed', exitCode: 1 });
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

function status(root, id) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw new Error('expected a slot run ID');
  const dir = join(root, id);
  const owner = readStatus(dir, 'owner');
  const result = readStatus(dir, 'result');
  if (!owner && !result) throw new Error('slot run ID was not found');
  const live = owner ? processStartStatus(owner.pid, owner.identity) : 'unknown';
  // The process can finish between the first read and the liveness check.
  const state = result ?? readStatus(dir, 'result')
    ?? { status: { live: 'running', dead: 'orphaned', unknown: 'unknown' }[live] };
  console.log(JSON.stringify({ id, ...state, logTail: tail(join(dir, 'run.log')) }));
}

const [action, root, value, ...args] = process.argv.slice(2);
try {
  if (action === 'start' && root && value) await start(root, value, args);
  else if (action === 'run' && root && value) await run(root, value, args);
  else if (action === 'status' && root && value && args.length === 0) status(root, value);
  else throw new Error('expected start <run-dir> <command...> or status <run-dir> <id>');
} catch (error) {
  console.error(`slot-run: ${error.message}`);
  process.exitCode = 1;
}
