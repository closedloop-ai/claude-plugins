import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { regularJson, writeAtomic } from '../../../lib/vibe/scripts/owned-state.mjs';
import { isEntryPoint } from '../../../shared/plugin-roots.mjs';
import { latestUsageReadings, readUsageReadings } from './usage-state.mjs';

const CHECKPOINT = 'watch-usage-state.json';
const FAILURE_LIMIT = 2;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/;
const BAND = /^(?:unknown|not-reported|\?%|under\d+(?:\.\d+)?%|HIGH\(\d+%\))$/;

function readTime(value) {
  if (typeof value !== 'string' || !ISO.test(value) || !Number.isFinite(Date.parse(value))) return null;
  const normalized = new Date(value).toISOString();
  const expected = value.replace(/(?:\.(\d{1,3}))?Z$/, (_, fraction = '') => `.${fraction.padEnd(3, '0')}Z`);
  return normalized === expected ? normalized : null;
}

function validBand(band) {
  return typeof band?.session === 'string' && typeof band.week === 'string' && BAND.test(band.session) && band.week !== "not-reported" && BAND.test(band.week);
}

function parseProbe(line) {
  const [, machine, body] = /^claude-usage (\S+) (.+)$/.exec(line) ?? [];
  if (!machine) return null;
  const [, time] = /(?:^| )read=(\S*)/.exec(body) ?? [];
  const readAt = readTime(time);
  if (time !== undefined && readAt === null) return null;
  if (/^unreadable READFAIL(?: |$)/.test(body)) {
    return readAt && /^unreadable READFAIL read=\S+ source=\S+$/.test(body) ? { machine, readAt, band: null } : null;
  }
  const [, session, week] = /^session=(\S+) week=(\S+)(?: |$)/.exec(body) ?? [];
  const band = { session, week };
  const failedAt = readTime(/ failed=(\S+)$/.exec(body)?.[1]);
  if (validBand(band) && failedAt && readAt && failedAt >= readAt) return { machine, readAt: failedAt, band: null, fallbackBand: band };
  return validBand(band) ? { machine, readAt, band } : null;
}

function parseSnapshot(snapshot) {
  const probes = new Map();
  const stale = new Set();
  const codex = new Map();
  const coldCodex = new Set();
  for (const line of snapshot.split('\n')) {
    const probe = parseProbe(line);
    if (probe) probes.set(probe.machine, probe);
    const [, machine, lastGood] = /^usage claude (\S+) (?:READFAIL,)?STALE last-good=(\S+)$/.exec(line) ?? [];
    if (machine && readTime(lastGood)) stale.add(machine);
    const [, codexMachine, time] = /^codex-usage (\S+) .* read=(\S+) source=\S+$/.exec(line) ?? [];
    if (codexMachine && readTime(time)) codex.set(codexMachine, readTime(time));
    const [, coldMachine] = /^usage codex (\S+) READFAIL,STALE last-good=none$/.exec(line) ?? [];
    if (coldMachine) coldCodex.add(coldMachine);
  }
  return { probes, stale, codex, coldCodex };
}

function validFailureState(state) {
  return state && state.lastProbeAt && readTime(state.lastProbeAt) === state.lastProbeAt
    && Number.isInteger(state.consecutiveFailures) && state.consecutiveFailures >= 0
    && state.consecutiveFailures <= FAILURE_LIMIT;
}

function loadCheckpoint(file) {
  try {
    const { version, machines, codex = {} } = regularJson(file) ?? {};
    if (version !== 1 || !machines || typeof machines !== 'object' || Array.isArray(machines)
      || !codex || typeof codex !== 'object' || Array.isArray(codex)) return null;
    const rows = Object.entries(machines);
    // Older good Claude readings can predate timestamps.
    const validClaude = rows.every(([, state]) => state && (state.lastGoodBand === null || validBand(state.lastGoodBand))
      && (validFailureState(state) || (state.lastProbeAt === null && state.consecutiveFailures === 0))
      && typeof state.stale === 'boolean');
    return validClaude && Object.values(codex).every(validFailureState) ? { machines, codex } : null;
  } catch (error) {
    if (error?.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

function usageHistory(workDir) {
  try { return readUsageReadings(workDir); }
  catch { return []; }
}

function seedCheckpoint(workDir, before, reset) {
  const { probes, stale } = parseSnapshot(before);
  const history = !reset && [...probes.values()].some(({ band }) => band === null) ? usageHistory(workDir) : [];
  return new Map([...probes].map(([machine, { band, fallbackBand, readAt }]) => {
    const lastGood = latestUsageReadings(history.filter((reading) => reading.runtime === 'claude'
      && reading.machine === machine && reading.readAt < readAt))[0]?.lastGood;
    const lastGoodBand = band ?? fallbackBand ?? (lastGood ? parseProbe(lastGood.line)?.band ?? null : null);
    return [machine, { lastGoodBand, lastProbeAt: readAt, consecutiveFailures: band ? 0 : 1,
      stale: Boolean(lastGoodBand && stale.has(machine)) }];
  }));
}

function bandLine(machine, { session, week }) {
  return `claude-usage ${machine} session=${session} week=${week}`;
}

/** Cold Codex failures have no freshness baseline. Notify on the second distinct failed reading. */
function collectColdCodex({ codex, coldCodex }, state, events) {
  for (const [machine, readAt] of codex) {
    const prior = state.get(machine);
    if (prior && readAt <= prior.lastProbeAt) continue;
    if (!coldCodex.has(machine)) {
      state.delete(machine);
      continue;
    }
    const consecutiveFailures = Math.min(FAILURE_LIMIT, (prior?.consecutiveFailures ?? 0) + 1);
    state.set(machine, { lastProbeAt: readAt, consecutiveFailures });
    if (prior?.consecutiveFailures === FAILURE_LIMIT - 1) {
      events.push(`> usage codex ${machine} READFAIL,STALE last-good=none`);
    }
  }
}

/** Evaluate one snapshot under watch.sh's lock, preserving the raw telemetry for other readers. */
export function watchUsageEvents(workDir, before, current, { reset = false } = {}) {
  const file = join(workDir, CHECKPOINT);
  const saved = loadCheckpoint(file);
  const machines = !reset && saved ? new Map(Object.entries(saved.machines)) : seedCheckpoint(workDir, before, reset);
  const codex = new Map(Object.entries(!reset && saved ? saved.codex : {}));
  if (reset || !saved) collectColdCodex(parseSnapshot(before), codex, []);
  const observation = parseSnapshot(current);
  const { probes, stale } = observation;
  const events = [];
  collectColdCodex(observation, codex, events);
  for (const [machine, { band, fallbackBand, readAt }] of probes) {
    const prior = machines.get(machine) ?? { lastGoodBand: null, lastProbeAt: null, consecutiveFailures: 0, stale: false };
    if (prior.lastProbeAt !== null && (readAt === null || readAt < prior.lastProbeAt)) continue;
    const next = { ...prior };
    next.lastGoodBand ??= fallbackBand ?? null;
    // The producer reprints cached probe lines. Only a new read can advance an episode.
    if (prior.lastProbeAt === null || readAt > prior.lastProbeAt) {
      next.lastProbeAt = readAt;
      if (band) {
        // A saved "unknown" session and the new "not-reported" name mean the same thing.
        const sessionBand = value => value === 'unknown' ? 'not-reported' : value;
        if (prior.lastGoodBand && (sessionBand(band.session) !== sessionBand(prior.lastGoodBand.session)
          || band.week !== prior.lastGoodBand.week)) {
          events.push(`< ${bandLine(machine, prior.lastGoodBand)}`, `> ${bandLine(machine, band)}`);
        } else if (!prior.lastGoodBand && [band.session, band.week].some(value => value.startsWith('HIGH('))) {
          events.push(`> ${bandLine(machine, band)}`);
        }
        next.lastGoodBand = band;
        next.consecutiveFailures = 0;
      } else if (prior.consecutiveFailures < FAILURE_LIMIT) {
        next.consecutiveFailures++;
        if (next.consecutiveFailures === FAILURE_LIMIT) {
          events.push(`> claude-usage ${machine} unreadable READFAIL consecutive=${FAILURE_LIMIT}`);
        }
      }
    }
    // Freshness can cross its own threshold even when the last probe is cached.
    next.stale = Boolean(next.lastGoodBand && stale.has(machine));
    if (next.stale && !prior.stale) events.push(`> usage claude ${machine} STALE`);
    machines.set(machine, next);
  }
  const next = { machines: Object.fromEntries(machines), codex: Object.fromEntries(codex) };
  const previous = saved ?? { machines: {}, codex: {} };
  if (JSON.stringify(next) !== JSON.stringify(previous)) {
    writeAtomic(file, { version: 1, ...next }, { createParent: false });
  }
  return events;
}

if (isEntryPoint(import.meta.url)) {
  const [, , workDir, mode] = process.argv;
  const [before, current, extra] = readFileSync(0, 'utf8').split('\0');
  if (!workDir || current === undefined || extra !== undefined || (mode !== undefined && mode !== 'reset')) {
    throw new Error('watch usage needs a work directory and the previous and current snapshots');
  }
  for (const line of watchUsageEvents(workDir, before, current, { reset: mode === 'reset' })) console.log(line);
}
