import { readFileSync } from 'node:fs';
import { parseRulingRecords } from '../../../lib/fleet-orchestrator/scripts/ruling-records.mjs';

import { scopedRecord, timeRetirement } from '../../../lib/fleet-orchestrator/scripts/rulings-scope.mjs';

// Only unequivocal standing decisions can change the diagnostic. No operation is authorized or executed here.
const [, , file, machine] = process.argv;
const { records, unread } = parseRulingRecords(readFileSync(file, 'utf8'));
const now = Date.now();
let allowed = false;
for (const record of [...records, ...unread]) {
  const decision = (record.decision ?? record.text).trim().replace(/^["“]|["”]$/g, '');
  if (!/docker/i.test(decision) || !/restart|cleanup/i.test(decision)) continue;
  const match = /^Docker cleanup on (local|remote): (.+)$/i.exec(decision);
  // An explicit other-machine decision is independent. An unscoped restriction could still apply here.
  if (match && match[1].toLowerCase() !== machine && !/\b(local|remote)\b/i.test(match[2])) continue;
  const scope = scopedRecord(record);
  const retirement = scope.scope === 'global' && scope.metadata !== 'invalid' ? timeRetirement(scope.retire, now) : null;
  if (retirement?.retired) continue;
  if (!retirement || !match || !/^restart allowed\.?$/i.test(match[2]) || !records.includes(record)) {
    allowed = false;
    break;
  }
  allowed = true;
}
process.stdout.write(allowed ? 'allowed' : 'operator');
