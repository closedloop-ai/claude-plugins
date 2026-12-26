import { readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { slotHolders, within } from '../../fleet-orchestrator/scripts/turn-end-check.mjs';
import { readLedger } from '../../../lib/vibe/scripts/cloud-routines.mjs';

function readBoard(workDir) {
  try { return JSON.parse(readFileSync(join(workDir, 'board.json'), 'utf8')).writers ?? {}; }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}

function hasPendingSlot(workDir) {
  try { return readdirSync(join(workDir, '.fleet-slot-runs', 'pending')).length > 0; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

// Exit 1 only when there is no known program work. Errors preserve the heartbeat.
const workDir = process.argv[2];
try {
  const snapshot = readFileSync(0, 'utf8');
  const board = readBoard(workDir);
  const live = /^session \S+ \S+ (?:RUN|STALLED\(|IDLE(?: |$)|UNREACHABLE)|^work-active /m.test(snapshot)
    || Object.values(board).some(row => row && !row.retiredAt && row.status?.trim().toUpperCase() !== 'DONE')
    || hasPendingSlot(workDir)
    || slotHolders().some(({ cwd, owner }) => within(cwd, workDir) || Object.hasOwn(board, owner.split(/\s/, 1)[0])
      || Object.values(board).some(row => within(cwd, row?.worktree)))
    || readLedger().runs.some(run => run.status === 'started' && (!run.program || run.program === basename(workDir)));
  process.exitCode = live ? 0 : 1;
} catch (error) {
  console.error(`watch.sh: activity unreadable: ${error.message}`);
  process.exitCode = 2;
}
