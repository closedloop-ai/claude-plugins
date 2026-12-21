import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { regularJson, writeAtomic } from '../../vibe/scripts/owned-state.mjs';

/** Bind the actual child to the submitted program and record its lifetime separately from admission. */
export function beginSlotPayload(env) {
  const directory = env.FLEET_SLOT_RUN_DIR;
  if (!directory) return;
  const input = join(directory, 'input.json');
  const program = existsSync(input) && regularJson(input).context?.program;
  // Nested fleet commands accept the concrete program directory without consulting a chat or the current program.
  if (program) env.FLEET_HOME = program;
  delete env.FLEET_SLOT_RUN_DIR;
  const startedAt = new Date().toISOString();
  const record = values => {
    try { writeAtomic(join(directory, 'payload.json'), { startedAt, ...values }, { createParent: false }); }
    catch (error) { process.stderr.write(`fleet: payload timing not recorded (${error.code ?? 'write failed'})\n`); }
  };
  record({});
  return exitCode => record({ endedAt: new Date().toISOString(), exitCode });
}
