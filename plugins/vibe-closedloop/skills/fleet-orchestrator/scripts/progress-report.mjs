import { readFileSync } from "node:fs";
import { writeAtomic } from "../../../lib/vibe/scripts/owned-state.mjs";

const SNAPSHOT_SCHEMA = "vibe.fleet-progress-snapshots/1";
const CHECKPOINT_SCHEMA = "vibe.fleet-progress-checkpoint/1";
const HISTORY_MS = 48 * 60 * 60 * 1000;
const REACHED = new Set(["IN_REVIEW", "DONE"]);
const OFFSET_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const slugOrder = new Intl.Collator("en", { numeric: true });

export function recordSnapshot(file, { tickets, now }) {
  const ms = instant(now, "now");
  const snapshot = { at: new Date(ms).toISOString(), tickets: normalizeTickets(tickets) };
  const snapshots = readHistory(file)?.snapshots ?? [];
  const latest = snapshots.at(-1);
  if (latest && latest.ms > ms) throw new Error(`snapshot time ${snapshot.at} precedes the latest snapshot at ${latest.at}`);
  const [older, newer] = snapshots.slice(-2);
  if (older && newer && sameTickets(older, newer) && sameTickets(newer, snapshot)) snapshots.pop();
  snapshots.push({ ...snapshot, ms });
  const firstRecent = snapshots.findIndex(entry => entry.ms >= ms - HISTORY_MS);
  const kept = snapshots.slice(Math.max(0, firstRecent - 1)).map(({ at, tickets: entries }) => ({ at, tickets: entries }));
  writeAtomic(file, { schema: SNAPSHOT_SCHEMA, snapshots: kept });
}

export function progressReport({ snapshotFile, checkpointFile, now, timeZone = "America/Chicago" }) {
  const nowMs = instant(now, "now");
  const dayStart = startOfLocalDay(nowMs, timeZone);
  const candidate = { at: new Date(nowMs).toISOString() };
  const unavailable = reasons => ({ line: `Progress unavailable: ${reasons.join("; ")}`, candidate });
  let history;
  let checkpoint;
  try {
    history = readHistory(snapshotFile);
    checkpoint = readCheckpoint(checkpointFile);
  } catch (error) {
    return unavailable([error.message]);
  }
  if (!history) return unavailable(["snapshot history is missing"]);
  const snapshots = history.snapshots.filter(entry => entry.ms <= nowMs);
  const reasons = [
    ...(checkpoint ? coverageGaps(snapshots, checkpoint.ms, `the last report at ${checkpoint.at}`) : []),
    ...coverageGaps(snapshots, dayStart, `the start of today (${new Date(dayStart).toISOString()}, ${timeZone})`),
  ];
  if (reasons.length) return unavailable(reasons);
  const moves = transitions(snapshots);
  const sinceLast = checkpoint
    ? listing(moves.filter(move => move.ms > checkpoint.ms), "since last report")
    : "since last report: no earlier report";
  const today = listing(moves.filter(move => move.ms >= dayStart), "today");
  return { line: `Progress: ${sinceLast}; ${today}`, candidate };
}

export function commitCheckpoint(checkpointFile, candidate) {
  const ms = instant(candidate?.at, "candidate.at");
  let current = null;
  try {
    current = readCheckpoint(checkpointFile);
  } catch {
    current = null;
  }
  if (current && current.ms >= ms) return false;
  writeAtomic(checkpointFile, { schema: CHECKPOINT_SCHEMA, at: new Date(ms).toISOString() });
  return true;
}

function instant(value, name) {
  let ms = Number.NaN;
  if (value instanceof Date) ms = value.getTime();
  else if (typeof value === "number") ms = value;
  else if (typeof value === "string" && OFFSET_TIMESTAMP.test(value)) ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(`${name} must be a Date, epoch milliseconds or an ISO timestamp with an offset`);
  return ms;
}

function normalizeTickets(tickets) {
  if (!Array.isArray(tickets)) throw new Error("tickets must be an array");
  const seen = new Set();
  const normalized = tickets.map(ticket => {
    const { slug, status, assignedToOperator } = ticket ?? {};
    if (typeof slug !== "string" || !slug.trim() || typeof status !== "string" || !status.trim() || typeof assignedToOperator !== "boolean") {
      throw new Error("each ticket needs a slug, a status and a boolean assignedToOperator");
    }
    if (seen.has(slug)) throw new Error(`ticket ${slug} appears twice in one snapshot`);
    seen.add(slug);
    return { slug, status, assignedToOperator };
  });
  return normalized.sort((a, b) => slugOrder.compare(a.slug, b.slug));
}

function sameTickets(a, b) {
  return JSON.stringify(a.tickets) === JSON.stringify(b.tickets);
}

function readJson(file, label) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new Error(`${label} is unreadable: ${error.message}`);
  }
}

function readHistory(file) {
  const data = readJson(file, "snapshot history");
  if (data === null) return null;
  try {
    if (data?.schema !== SNAPSHOT_SCHEMA || !Array.isArray(data.snapshots)) throw new Error("unexpected format");
    const snapshots = data.snapshots.map(entry => ({ at: entry?.at, ms: instant(entry?.at, "snapshot time"), tickets: normalizeTickets(entry?.tickets) }));
    if (snapshots.some((entry, index) => index > 0 && entry.ms < snapshots[index - 1].ms)) throw new Error("snapshots are out of order");
    return { snapshots };
  } catch (error) {
    throw new Error(`snapshot history is unreadable: ${error.message}`);
  }
}

function readCheckpoint(file) {
  const data = readJson(file, "report checkpoint");
  if (data === null) return null;
  try {
    if (data?.schema !== CHECKPOINT_SCHEMA) throw new Error("unexpected format");
    return { at: data.at, ms: instant(data.at, "checkpoint time") };
  } catch (error) {
    throw new Error(`report checkpoint is unreadable: ${error.message}`);
  }
}

function coverageGaps(snapshots, start, label) {
  const gaps = [];
  if (!snapshots.some(entry => entry.ms <= start)) gaps.push(`no snapshot at or before ${label}`);
  if (!snapshots.some(entry => entry.ms > start)) gaps.push(`no snapshot since ${label}`);
  return gaps;
}

function transitions(snapshots) {
  const moves = [];
  for (let index = 1; index < snapshots.length; index += 1) {
    const before = new Map(snapshots[index - 1].tickets.map(ticket => [ticket.slug, ticket.status]));
    for (const ticket of snapshots[index].tickets) {
      if (ticket.assignedToOperator && REACHED.has(ticket.status) && before.has(ticket.slug) && before.get(ticket.slug) !== ticket.status) {
        moves.push({ slug: ticket.slug, ms: snapshots[index].ms });
      }
    }
  }
  return moves;
}

function listing(moves, window) {
  const slugs = [...new Set(moves.map(move => move.slug))].sort(slugOrder.compare);
  return `${slugs.length} ${window} (${slugs.join(", ") || "none"})`;
}

function startOfLocalDay(ms, timeZone) {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const wall = at => {
    const parts = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, Number(value)]));
    return { parts, utc: Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) };
  };
  const { parts } = wall(Math.floor(ms / 1000) * 1000);
  const midnight = Date.UTC(parts.year, parts.month - 1, parts.day);
  let guess = midnight;
  for (let pass = 0; pass < 2; pass += 1) guess = midnight - (wall(guess).utc - guess);
  return guess;
}
