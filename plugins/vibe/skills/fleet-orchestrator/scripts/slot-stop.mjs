#!/usr/bin/env node
// Usage: slot-stop.mjs <pid> <owner>.
// The fleet.sh remote stop-owned route resolves the program before launching this host-local helper.
// Stops a process only when one of this host's slot records (slot-lock.sh: <lock>/pid, <lock>/owner, and for heavy
// slots <lock>/admission.json) names that pid with the caller's owner. Match its recorded birth time exactly.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isEntryPoint } from '../../../shared/plugin-roots.mjs';
import { readProcessStart } from '../../../shared/process-identity.mjs';
import { machineSlotLockDir } from '../../../lib/vibe/scripts/owned-state.mjs';

function regularText(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${file} is not a regular file`);
  return readFileSync(file, 'utf8');
}

/** The slot lock directory on this host whose record names pid with owner; refuses another owner's record. */
function ownedSlotRecord(pid, owner, root) {
  for (const name of readdirSync(root).filter((entry) => entry.endsWith('.lock')).sort()) {
    const dir = path.join(root, name);
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
    let recorded;
    try { recorded = regularText(path.join(dir, 'pid')).trim(); } catch { continue; }
    if (recorded !== String(pid)) continue;
    let line = '';
    try { line = regularText(path.join(dir, 'owner')); } catch { /* A heavy slot may name its owner only in admission.json. */ }
    let admission = null;
    try { admission = JSON.parse(regularText(path.join(dir, 'admission.json'))); } catch { /* Only heavy slots write one. */ }
    const named = line.startsWith(`${owner} pid ${pid} since `)
      || (admission?.pid === pid && admission.name === owner);
    if (!named) throw new Error(`slot ${name} names pid ${pid} with another owner`);
    let startedAt;
    try { startedAt = regularText(path.join(dir, 'process-start')).trim(); }
    catch { throw new Error(`slot ${name} has no process birth witness`); }
    if (!startedAt) throw new Error(`slot ${name} has no process birth witness`);
    return { name, startedAt };
  }
  throw new Error(`no slot record on this host names pid ${pid}`);
}

/** Stop pid with SIGTERM (slot-lock.sh's traps then stop its command and free the slot) once its record proves owner. */
export function stopOwnedSlotProcess(pid, owner, { root = machineSlotLockDir(), startOf = readProcessStart, signal = process.kill } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('pid must be a whole number above 1');
  if (typeof owner !== 'string' || !/^\S[^\r\n]{0,199}$/.test(owner)) throw new Error('owner label is malformed');
  const record = ownedSlotRecord(pid, owner, root);
  const started = startOf(pid);
  if (!started) throw new Error(`pid ${pid} is not running`);
  if (started !== record.startedAt || ownedSlotRecord(pid, owner, root).startedAt !== started || startOf(pid) !== started) {
    throw new Error(`pid ${pid} does not match its slot's process birth witness`);
  }
  signal(pid, 'SIGTERM');
  return { stopped: pid, slot: record.name };
}

if (isEntryPoint(import.meta.url)) {
  try {
    const [pid, owner, ...rest] = process.argv.slice(2);
    if (rest.length || !/^\d+$/.test(pid ?? '')) throw new Error('usage: slot-stop.mjs <pid> <owner>');
    console.log(JSON.stringify(stopOwnedSlotProcess(Number(pid), owner)));
  } catch (error) {
    process.stderr.write(`slot-stop: ${error.message}\n`);
    process.exitCode = 1;
  }
}
