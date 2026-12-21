import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { regularJson, writeAtomic } from '../../vibe/scripts/owned-state.mjs';
import { isEntryPoint } from '../../../shared/plugin-roots.mjs';

const markStart = `marker=$1; node=$2; directory=$3; shift 3
command -v -- "$1" >/dev/null || { printf 'fleet: payload executable unavailable: %s\\n' "$1" >&2; exit 127; }
"$node" "$marker" "$directory" || exit
if [ "$(type -t -- "$1")" = builtin ]; then "$@"; else exec "$@"; fi`;

/** Place the durable start witness inside any display harness, immediately before invoking the admitted payload. */
export function slotPayloadArgv(argv, directory = process.env.FLEET_SLOT_RUN_DIR) {
  if (!directory) return argv;
  return ['bash', '-c', markStart, 'fleet-slot-payload', fileURLToPath(import.meta.url), process.execPath, directory, ...argv];
}

/** Only a child that recorded a start inside the harness can acquire an end time. */
export function finishSlotPayload(exitCode, directory = process.env.FLEET_SLOT_RUN_DIR) {
  if (!directory) return;
  const file = join(directory, 'payload.json');
  if (existsSync(file)) {
    try { writeAtomic(file, { ...regularJson(file), endedAt: new Date().toISOString(), exitCode }, { createParent: false }); }
    catch (error) { process.stderr.write(`fleet: payload end not recorded (${error.code ?? 'write failed'})\n`); }
  }
}

if (isEntryPoint(import.meta.url)) {
  writeAtomic(join(process.argv[2], 'payload.json'), { startedAt: new Date().toISOString() }, { createParent: false });
}
