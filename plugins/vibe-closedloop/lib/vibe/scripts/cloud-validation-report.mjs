import path from "node:path";
import { randomUUID } from "node:crypto";
import { acquire, release } from "./e2e-lock.mjs";

const RESULT_MARKER = "VIBE_VALIDATION_RESULT";
const LANE_MARKER = "VIBE_VALIDATION_LANE";
const CHUNK_BYTES = 150; // One encoded part with its identity fits a 400-character tool preview.
const ARCHIVED_CHUNK_BYTES = 700;
// The service folds messages onto one line and retains at most 2,000 characters per message.
const RESULT_LINE = /VIBE_VALIDATION_RESULT (\{.*\})\s*$/gm;
const LANE_LINE = /VIBE_VALIDATION_LANE (\{.*\})\s*$/gm;
const CUT_RESULT_LINE = /VIBE_VALIDATION_RESULT \{[^\n]*… \[\+\d+ chars\]\s*$/m;

/** The validation worker emits indexed UTF-8 lane parts and one compact final record; without `lanes` the artifact holds the outcome. */
export function validationReportInstruction(artifact, count, { lanes = true } = {}) {
  return [
    ...(lanes ? [
      'Record one lane object per requested lane in the given order. Each object has "name" and "exitCode". For failure or an unfinished lane, include "stdoutTail" and "stderrTail" (empty when the stream was empty), "diagnosis", and any combined "tail". Keep recorded "seconds" and "timeoutBudgetSeconds". An unfinished lane needs "notRun".',
      `After the lanes finish, UTF-8 encode each lane's JSON with Node Buffer.from(JSON.stringify(lane), "utf8"). Split those bytes into chunks of at most ${CHUNK_BYTES}, base64-encode each chunk, and emit each chunk in a separate assistant text message as one line: ${LANE_MARKER} then a space and a JSON object with "commit" (the validated commit), "index" (zero-based lane position), "part" (zero-based chunk position), "parts" (chunk count for that lane) and "data" (base64 for that chunk). Include every chunk exactly once.`,
    ] : []),
    `Your final message ends with one line: ${RESULT_MARKER} then a space and a JSON object with "commit" (the validated commit, before any result commit), "provenance" ({"host", "remote", "origin", "commit", "gitTree"}, each the exact output value from its line of the provenance command),${lanes ? ` "laneCount" (${count ? `${count}, ` : ""}the number of requested lanes, never the number of checks a lane ran),` : ""} and "status" (the final git status --porcelain lines, an empty list when there are none)${artifact ? `, plus "artifact" ({"path":"${artifact.path}","branch":"${artifact.branch}","commit":"<full result commit>","sha256":"<full file SHA-256>"})` : ""}.`,
  ].join("\n\n");
}

function jsonRecord(raw, label) {
  try {
    const data = JSON.parse(raw);
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch { /* The shared diagnostic also covers valid JSON of the wrong type. */ }
  throw new Error(`cloud validation ${label} is not a JSON object`);
}

/** Read the compact final record, including the archived single-message format. */
export function validationReportSummary(log) {
  const lines = [...String(log ?? "").matchAll(RESULT_LINE)];
  if (lines.length === 0) {
    const message = CUT_RESULT_LINE.test(String(log ?? "")) ? "cloud validation result line was cut off in the run log" : "cloud validation returned no result line";
    throw Object.assign(new Error(message), { code: "MISSING_VALIDATION_REPORT" });
  }
  return jsonRecord(lines.at(-1)[1], "result line");
}

function lanePart(entry, count) {
  if (!Number.isSafeInteger(entry.index) || entry.index < 0 || entry.index >= count
    || !Number.isSafeInteger(entry.parts) || entry.parts < 1
    || !Number.isSafeInteger(entry.part) || entry.part < 0 || entry.part >= entry.parts
    || typeof entry.data !== "string" || entry.data.length > 4 * Math.ceil(ARCHIVED_CHUNK_BYTES / 3)) {
    throw new Error("cloud validation lane record has an invalid index, part count or payload; result refused");
  }
  const bytes = Buffer.from(entry.data, "base64");
  if (bytes.length === 0 || bytes.length > ARCHIVED_CHUNK_BYTES || bytes.toString("base64") !== entry.data) {
    throw new Error("cloud validation lane record has an invalid base64 payload; result refused");
  }
  return bytes;
}

/**
 * Rebuild every exact lane from the canonical run log or consume an archived inline receipt. A `known` lane
 * needs no record here, so a missing or damaged one costs nothing.
 */
export function validationReportLanes(log, summary, commit, count, advise, known = () => false) {
  if (summary.laneCount === undefined) {
    if (summary.lanes !== undefined && !Array.isArray(summary.lanes)) throw new Error("cloud validation inline lanes must be an array");
    if (summary.lanes?.length > count) throw new Error("cloud validation reported extra inline lanes");
    const incomplete = summary.lanes?.length !== count || summary.lanes.includes(null);
    if (incomplete) advise("cloud validation did not report every requested lane");
    return { structured: false, lanes: summary.lanes ?? [], incomplete };
  }
  if (summary.lanes !== undefined || !Number.isSafeInteger(summary.laneCount) || summary.laneCount < 0 || summary.laneCount > count) {
    throw new Error(summary.laneCount > count
      ? `cloud validation reported ${summary.laneCount} lanes where ${count} ${count === 1 ? "was" : "were"} requested`
      : "cloud validation has an invalid lane count or mixed report formats");
  }
  const incomplete = summary.laneCount !== count;
  if (incomplete) advise("cloud validation did not report every requested lane");
  const groups = Array.from({ length: count }, () => ({ size: null, chunks: new Map() }));
  const damaged = new Set();
  const unlessKnown = (index, read) => {
    try { return read(); }
    catch (error) {
      if (!known(index)) throw error;
      damaged.add(index);
    }
  };
  for (const [, raw] of String(log ?? "").matchAll(LANE_LINE)) {
    const entry = jsonRecord(raw, "lane record");
    if (entry.commit !== commit) throw new Error("cloud validation lane record belongs to another commit; result refused");
    const { index, part, parts } = entry;
    unlessKnown(index, () => {
      const bytes = lanePart(entry, count);
      const group = groups[index];
      // The log can hold one line twice: a command prints it, then a message repeats it.
      const saved = group.chunks.get(part);
      if ((group.size !== null && group.size !== parts) || (saved && !saved.equals(bytes))) {
        throw new Error(`cloud validation lane ${index + 1} has duplicate or inconsistent parts; result refused`);
      }
      group.size = parts;
      group.chunks.set(part, bytes);
    });
  }
  const lanes = groups.map(({ size, chunks }, index) => {
    if (damaged.has(index)) return undefined;
    if (size === null || chunks.size !== size) {
      if (!known(index)) advise(`cloud validation lane ${index + 1} is missing or incomplete`);
      return undefined;
    }
    const buffers = Array.from({ length: size }, (_, part) => chunks.get(part));
    return unlessKnown(index, () => jsonRecord(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(buffers)), `lane ${index + 1}`));
  });
  return { structured: true, lanes, incomplete };
}


/** Retain only the exact session-private filenames and byte receipts for this lane. */
export function privateStreamEvidence(record, index, required = false, { codexMachine = false } = {}) {
  if (record === undefined && !required) return {};
  const privateStreams = {};
  let directory;
  for (const channel of ["stdout","stderr"]) {
    const stream = record?.[channel];
    const file = stream?.file;
    // Codex machine receipts carry a decoded locator, never a path to open on the local machine.
    const match = typeof file === "string" && (
      /^(\/(?:[A-Za-z0-9_.-]+\/)*vibe-lane-results-[A-Za-z0-9]+)\/(\d+)\.(stdout|stderr)$/.exec(file) ||
      (codexMachine && /^(\.git\/vibe-lane-results-[A-Za-z0-9]{6})\/(\d+)\.(stdout|stderr)$/.exec(file)));
    if (!match || match[1].split("/").some(part => part === ".." || part === ".") || match[2] !== String(index) || match[3] !== channel ||
        (directory && directory !== match[1]) || !Number.isSafeInteger(stream.bytes) || stream.bytes < 0 || !/^[a-f0-9]{64}$/.test(stream.sha256)) {
      throw new Error("invalid private stream receipt for validation lane " + (index+1));
    }
    directory = match[1];
    privateStreams[channel] = {file:stream.file,bytes:stream.bytes,sha256:stream.sha256};
  }
  return {privateStreams};
}

/** The host creates one result directory for all lanes of the same invocation. */
export function checkStreamDirectories(lanes) {
  const roots = new Set(lanes.filter(lane=>lane.privateStreams).map(lane=>path.dirname(lane.privateStreams.stdout.file)));
  if (roots.size > 1) throw new Error("private stream receipts belong to different validation runs");
}

/** Serialize the exact request across launch, poll and import so simultaneous retries cannot fire another run. */
export async function withValidationReportLock(file, action) {
  const lock = `${file}.lock`;
  const owner = { pid: process.pid, token: randomUUID(), purpose: "cloud-validation-request" };
  const attempt = await acquire(lock, owner, { waitSeconds: 0 });
  if (!attempt.acquired) throw new Error("CLOUD_VALIDATION_BUSY: this exact validation request is running; retry the same request to resume its receipt");
  try { return await action(); }
  finally { release(lock, owner); }
}
/** A compact machine result can arrive without the supplemental record that describes a failed test. */
export function withFailureDiagnosticStatus(lane, sessionId) {
  if (!Number.isInteger(lane.exitCode) || lane.exitCode === 0 ||
      lane.failureWindow?.stdout || lane.failureWindow?.stderr ||
      (lane.firstFailure?.test && lane.firstFailure.error && (lane.stdoutTail?.trim() || lane.stderrTail?.trim() || lane.tail?.trim()))) return lane;
  const privateStreams = lane.privateStreams ?? (lane.combinedOutput ? { combined: lane.combinedOutput } : {});
  return { ...lane, diagnosticUnavailable: { status: "unavailable", sessionId: sessionId ?? null, privateStreams } };
}
