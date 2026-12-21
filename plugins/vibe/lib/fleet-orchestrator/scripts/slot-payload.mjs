import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { regularJson, writeAtomic } from '../../vibe/scripts/owned-state.mjs';
import { isEntryPoint } from '../../../shared/plugin-roots.mjs';
import { admitMeasurement, recordMeasurementStart } from './run-ledger.mjs';

const markStart = `marker=$1; node=$2; directory=$3; measurement=$4; shift 4
command -v -- "$1" >/dev/null || { printf 'fleet: payload executable unavailable: %s\\n' "$1" >&2; exit 127; }
"$node" "$marker" "$directory" "$measurement" || exit
if [ "$(type -t -- "$1")" = builtin ]; then "$@"; else exec "$@"; fi`;

/** Place the durable start witness inside any display harness, immediately before invoking the admitted payload. */
export function slotPayloadArgv(argv, directory = process.env.FLEET_SLOT_RUN_DIR, measurement) {
  if (!directory && !measurement) return argv;
  return ['bash', '-c', markStart, 'fleet-slot-payload', fileURLToPath(import.meta.url), process.execPath,
    directory ?? '', measurement ? JSON.stringify(measurement) : '', ...argv];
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
  const [directory, descriptor] = process.argv.slice(2);
  const measurement = descriptor ? JSON.parse(descriptor) : null;
  const now = Date.now();
  const startedAt = new Date(now).toISOString();
  if (directory) writeAtomic(join(directory, 'payload.json'), { startedAt, ...(measurement ? { executionId: measurement.executionId } : {}) },
    { createParent: false });
  if (measurement?.program) {
    try {
      const { program, ticket, attempt, executionId } = measurement;
      const { finding } = await admitMeasurement(program, { ticket, attempt, executionId, now, warnAndContinue: true });
      if (finding) console.error(finding);
      await recordMeasurementStart(program, { executionId, now });
    } catch (error) { console.error(`fleet: measurement start could not be recorded: ${error.message}`); }
  } else if (measurement) {
    console.error(`FLEET_MEASUREMENT_STARTED ${measurement.executionId} ${startedAt}`);
  }
}
