import { readFileSync } from 'node:fs';
import { parseRulingRecords, RULING_METADATA_MARKER } from '../../../lib/fleet-orchestrator/scripts/ruling-records.mjs';

// Only unequivocal standing decisions can change the diagnostic. No operation is authorized or executed here.
const [, , file, machine] = process.argv;
const { records, unread } = parseRulingRecords(readFileSync(file, 'utf8'));
let allowed = false;
for (const record of [...records, ...unread]) {
  const decision = (record.decision ?? record.text).trim().replace(/^["“]|["”]$/g, '');
  if (!/docker/i.test(decision) || !/restart|cleanup/i.test(decision)) continue;
  const match = /^Docker cleanup on (local|remote): restart allowed\.?$/i.exec(decision);
  if (match && match[1].toLowerCase() !== machine) continue;
  if (!match || !records.includes(record) || RULING_METADATA_MARKER.test(record.metadataLine ?? '')) {
    allowed = false;
    break;
  }
  allowed = true;
}
process.stdout.write(allowed ? 'allowed' : 'operator');
