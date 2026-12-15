import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path, { resolve } from 'node:path';
import { vibeCore } from "../../../shared/vibe-core.mjs";

const { e2eLockDir: machineE2eLockDir, machineSlotLockDir, readE2eWaiters, regularJson, waitsForReloadFence } = await vibeCore("lib/vibe/scripts/owned-state.mjs");
const { readProcessIdentity } = await vibeCore("shared/process-identity.mjs");

function sameWorktree(left, right) {
  if (typeof left !== 'string') return false;
  const canonical = value => {
    const absolute = resolve(value);
    try { return realpathSync(absolute); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(absolute);
      return parent === absolute ? absolute : path.join(canonical(parent), path.basename(absolute));
    }
  };
  const a = canonical(left); const b = canonical(right);
  return a === b || a.startsWith(`${b}${path.sep}`);
}

/** Inspect existing ownership files, conservatively retaining even dead or incompletely written locks. */
export function reloadBlockers(state, { slotRoot = machineSlotLockDir(),
  e2eLockDir = machineE2eLockDir(), identityOf = readProcessIdentity, reloadFence } = {}) {
  const blockers = [];
  let slots;
  try { slots = readdirSync(slotRoot).filter(name => /^heavy-\d+\.lock$/.test(name)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; slots = []; }
  for (const name of slots) {
    let cwd;
    try { cwd = readFileSync(path.join(slotRoot, name, 'cwd'), 'utf8').trim(); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (cwd && sameWorktree(cwd, state.cwd) && reloadFence) {
      try {
        const admission = regularJson(path.join(slotRoot, name, 'admission.json'));
        if (admission.pid === Number(readFileSync(path.join(slotRoot, name, 'pid'), 'utf8'))
          && waitsForReloadFence(admission, reloadFence, identityOf)) continue;
      } catch { /* an incomplete slot remains a blocker */ }
    }
    if (!cwd || sameWorktree(cwd, state.cwd)) blockers.push(`heavy slot ${name}`);
  }
  const scope = owner => {
    if (!owner || typeof owner !== 'object') return 'unknown';
    if (typeof state.name === 'string' && owner.name === state.name) return 'related';
    const paths = [owner.worktree, owner.cwd].filter(value => value !== undefined);
    if (!paths.length || paths.some(value => typeof value !== 'string' || !value)) return 'unknown';
    return paths.some(value => sameWorktree(value, state.cwd)) ? 'related' : 'foreign';
  };
  // Read waiters before the holder: acquisition installs its holder before removing its waiter.
  // This ordering cannot mistake the waiter-to-holder handover for a safe point.
  for (const { owner } of readE2eWaiters(e2eLockDir)) {
    if (waitsForReloadFence(owner, reloadFence, identityOf)) continue;
    const relevance = scope(owner);
    if (relevance === 'foreign') continue;
    // A different birth witness proves a reused PID; missing/unreadable ownership proves no safe release.
    let current;
    if (relevance === 'related' && Number.isSafeInteger(owner?.pid) && owner.pid > 1
      && typeof owner.identity === 'string' && owner.identity) {
      try { current = identityOf(owner.pid); } catch { /* preserve uncertain ownership */ }
      if (typeof current === 'string' && current && current !== owner.identity) continue;
    }
    blockers.push('e2e waiter');
  }
  if (existsSync(e2eLockDir)) {
    let owner;
    try { owner = regularJson(path.join(e2eLockDir, 'owner.json')); } catch { /* admission/cleanup in flight */ }
    if (scope(owner) !== 'foreign') blockers.push('e2e lock');
  }
  return blockers;
}
