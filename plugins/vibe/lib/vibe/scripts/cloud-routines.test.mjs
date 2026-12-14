import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ledgerPath, NO_EXECUTOR, readLedger, ROUTINE_NAME, sweepRemovals } from "./cloud-routines.mjs";

function fixtureHome(t) {
  const home = mkdtempSync(path.join(tmpdir(), "cloud-routines-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

test('ISS-14874 ROUTINE-5 a settled intent a complete routine list does not show is dropped in one sweep; a young or partly listed one is kept', async (t) => {
  const home = fixtureHome(t);
  const now = Date.parse('2026-11-30T23:40:00.000Z');
  const intent = (token, requestedAt) => ({ token, name: ROUTINE_NAME, requestedAt, pid: 999999 });
  const seed = readLedger(home);
  seed.intents.push(intent('settled', '2026-11-30T23:18:33.191Z'), intent('young', '2026-11-30T23:39:30.000Z'));
  mkdirSync(path.dirname(ledgerPath(home)), { recursive: true });
  writeFileSync(ledgerPath(home), JSON.stringify(seed));
  const page = (fields) => (action) => {
    if (action === 'list') return { data: [{ id: 'trig_unrelated', name: ROUTINE_NAME, job_config: { ccr: { events: [{ data: { message: { content: 'VIBE_ROUTINE_TOKEN other' } } }] } } }], ...fields };
    throw new Error(`unexpected ${action}`);
  };
  await sweepRemovals({ home, remote: page({ has_more: true, next_cursor: 'c' }), executor: NO_EXECUTOR, now: () => now, stderr: () => {} });
  assert.deepEqual(readLedger(home).intents.map(({ token, lookups }) => [token, lookups]), [['settled', 1], ['young', 1]], 'a partial list proves nothing');
  await sweepRemovals({ home, remote: page({ has_more: false }), executor: NO_EXECUTOR, now: () => now, stderr: () => {} });
  assert.deepEqual(readLedger(home).intents.map(({ token, lookups }) => [token, lookups]), [['young', 2]],
    'the whole list without its token drops the settled intent; one whose create could still be finishing is kept');
  assert.equal(readLedger(home).standing, null);
  assert.deepEqual(readLedger(home).removal, []);
});
