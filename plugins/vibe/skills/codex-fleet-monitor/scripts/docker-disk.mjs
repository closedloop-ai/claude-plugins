#!/usr/bin/env node
// Usage: docker-disk.mjs <local|remote>. Prints one watcher line with this machine's Docker backing-disk free bytes,
// measured as Docker disk admission measures them, so the orchestrator can act before an e2e run is refused.
import { MIN_FREE_BYTES, measureDockerDisk } from '../../../lib/vibe/scripts/docker-disk-admission.mjs';
import { isEntryPoint } from '../../../shared/plugin-roots.mjs';

// The watcher warns at 1.25 times the admission minimum.
const LOW_BELOW_BYTES = (MIN_FREE_BYTES * 5n) / 4n;

/** One `docker-disk <machine> ok|LOW|UNREADABLE(...)` line; an unreadable probe is a state, never an omitted line. */
export function dockerDiskLine(machine, measure = measureDockerDisk) {
  if (machine !== 'local' && machine !== 'remote') throw new Error('machine must be local or remote');
  let free;
  try {
    const { freeBytes } = measure();
    if (!Number.isSafeInteger(freeBytes) || freeBytes < 0) throw new Error('free bytes are not a whole number');
    free = BigInt(freeBytes);
  } catch (error) {
    const reason = String(error instanceof Error ? error.message : error).replace(/[\s()]+/g, ' ').trim();
    return `docker-disk ${machine} UNREADABLE(${reason || 'probe failed'})`;
  }
  return free < LOW_BELOW_BYTES ? `docker-disk ${machine} LOW free=${free} threshold=${LOW_BELOW_BYTES}` : `docker-disk ${machine} ok free=${free}`;
}

if (isEntryPoint(import.meta.url)) console.log(dockerDiskLine(process.argv[2]));
