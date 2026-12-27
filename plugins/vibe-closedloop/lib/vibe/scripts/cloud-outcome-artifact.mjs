import { PLAYWRIGHT_FAILURE, PLAYWRIGHT_FILE } from "./cloud-playwright-reporter.mjs";
import { e2eIdentityMeasurement } from "./cloud-e2e-identity.mjs";
import { redactSecrets } from "./cloud-redaction.mjs";
import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { capturedJson, jsonValueAt } from "./captured-json.mjs";

const MARKER = "VIBE_OUTCOMES_V1 ";
export const OUTCOMES_MARKER = MARKER.trim();
const LIMIT = 400;
export const OUTCOME_LOG_LIMIT = LIMIT;
export const inlineOutcomeLimit = (request) => request.provider === "codex" ? 1200 : LIMIT;
const MARKED_STDOUT = "VIBE_OUTCOMES_MARKED_STDOUT ";
const MARKED_STDOUT_MAX = 8 * 1024;
export const MARKED_STDOUT_UNAVAILABLE = "CLOUD_MARKED_STDOUT_UNAVAILABLE";

/** A bounded, redacted section of stdout covered by the existing Codex report checksum. */
export function inlineMarkedStdout(text) {
  const data = deflateRawSync(text).toString("base64url");
  if (data.length > MARKED_STDOUT_MAX)
    throw new Error(`${MARKED_STDOUT_UNAVAILABLE}: marked stdout exceeds the inline report budget`);
  return MARKED_STDOUT + data;
}

function readMarkedStdout(log) {
  const lines = log.split("\n").filter(line => line.startsWith(MARKED_STDOUT));
  if (!lines.length) return undefined;
  const data = lines[0].slice(MARKED_STDOUT.length);
  if (lines.length !== 1 || data.length > MARKED_STDOUT_MAX || !/^[\w-]+$/.test(data))
    fail("invalid inline marked stdout");
  return inflateRawSync(Buffer.from(data, "base64url"), { maxOutputLength: 256 * 1024 }).toString("utf8");
}

const HEX = /^[a-f0-9]{64}$/;
const DIRECTORY = /^(\/tmp|\.git)\/vibe-lane-results-([a-zA-Z0-9]{6})$/;
const REQUIRED_CHECKS = [
  "workspace",
  "nonRoot",
  "ports",
  "chromium",
  "gitUtc",
  "controlNamespace",
  "chromium1254",
  "docker",
  "dockerBootstrap",
  "display",
  "zsh",
  "uv",
  "python313",
  "node24",
  "pnpm",
];
// Preserve all historical V1 bit positions. Old probe records decode without the new measurement.
const CHECKS = [...REQUIRED_CHECKS, "controlPortPairs"];
export const INTERRUPTED_LANE = "the managed lane was killed or interrupted before it completed";
const UNSTARTED_LANE = "the managed runner stopped before this lane started";
const incompleteManagedLane = (diagnosis) => diagnosis === INTERRUPTED_LANE || diagnosis === UNSTARTED_LANE;
const PORT_RANGE_DIAGNOSIS = "CLOUD_PORT_RANGE_UNAVAILABLE: isolated control port pairs unavailable";
const DIAGNOSES = [
  "",
  "Chromium preflight failed",
  PORT_RANGE_DIAGNOSIS + "; use the remote heavy slot",
  "a prerequisite failed",
  "lane was not run",
  "process failed; see private stream evidence",
  INTERRUPTED_LANE,
  UNSTARTED_LANE,
  "ETIMEDOUT: the host ended the lane process group",
];
const TIMEOUT_DIAGNOSIS = DIAGNOSES.length - 1;
const STATUS = [
  "defaultDaemon",
  "defaultHello",
  "vfsDaemon",
  "vfsHello",
  "compose",
  "electronVersion",
  "electronWindow",
];
// Fixed-width identities, actual exit and both stream sizes/digests. No free-text fields are representable.
const HEADER = 1 + 32 + 32 + 6 + 2;
const LANE = 2 + 2 * (8 + 32) + 2 + 2 + 1 + 1 + 1 + 17;
const digest = (value) => createHash("sha256").update(value).digest();
const fail = (reason) => {
  throw new Error("cloud validation outcome " + reason);
};
export const outcomeTransportBytes = (count) => MARKER.length + 4 * Math.ceil((HEADER + LANE * count) / 3);
export const logLaneCapacity = (limit = LIMIT) => Math.floor((3 * Math.floor((limit - MARKER.length) / 4) - HEADER) / LANE);
/**
 * Refuse before dispatch when the resolved lanes (an array of lane objects, or a count), including prerequisite lanes
 * validate adds itself, cannot fit the
 * log. The refusal names the resolved count and the caller lanes that would fit, so the advice matches the budget.
 */
export function requireOutcomeCapacity(lanes, artifact, added = [], limit = LIMIT) {
  // Resolved lane objects carry their own prerequisite flags; a bare count names none.
  const count = Array.isArray(lanes) ? lanes.length : lanes;
  if (Array.isArray(lanes)) added = lanes.filter((lane) => lane?.prerequisite === true).map((lane) => lane.name);
  if (artifact || outcomeTransportBytes(count) <= limit) return;
  const capacity = logLaneCapacity(limit), room = capacity - added.length;
  fail(
    `would exceed the private log limit of ${limit} characters before dispatch: the request resolves to ${count} lanes` +
      (added.length ? `, including ${added.length} prerequisite lane${added.length === 1 ? "" : "s"} validate adds (${added.join(", ")})` : "") +
      `, and the log holds at most ${capacity}; ` +
      (room > 0 ? `send at most ${room} caller lane${room === 1 ? "" : "s"} per request or ` : "") +
      (limit === LIMIT ? "authorize a validation-outcomes resultArtifact" : "submit a smaller inline validation request"),
  );
}
function streamHash(receipt) {
  if (!receipt || !HEX.test(receipt.sha256) || !Number.isSafeInteger(receipt.bytes) || receipt.bytes < 0)
    fail("has an invalid stream receipt");
  return Buffer.from(receipt.sha256, "hex");
}
function sets(values, keys, test) {
  if (!values) return [0, 0];
  if (Object.keys(values).some((k) => !keys.includes(k))) fail("contains an unknown measured field");
  let present = 0,
    truth = 0;
  for (const [i, key] of keys.entries())
    if (Object.hasOwn(values, key)) {
      const result = test(values[key]);
      if (result === undefined) fail("has an invalid measured value");
      present |= 1 << i;
      if (result) truth |= 1 << i;
    }
  return [present, truth];
}
/** A measured NO is valid. A successful canonical probe must have actually emitted every promised field. */
function completeProbe(checks, capabilities) {
  if (!REQUIRED_CHECKS.every(key=>typeof checks?.[key]==="boolean") ||
      (Object.hasOwn(checks, "controlPortPairs") && typeof checks.controlPortPairs !== "boolean") ||
      !STATUS.every(key=>capabilities?.[key]==="YES" || capabilities?.[key]==="NO")) fail("incomplete canonical capability measurements");
}

/** Read one measured marker from the canonical process output; duplicate or mismatched records cannot attest a run. */
export function observeProbeLine(evidence,line,commit) {
  const space=line.indexOf(" "), label=line.slice(0,space);
  if (label!=="CLOUD_HOST_RUNTIME" && label!=="CLOUD_CAPABILITY_STATUS") return;
  const key=label==="CLOUD_HOST_RUNTIME" ? "checks" : "capabilities";
  if (Object.hasOwn(evidence,key)) fail("duplicate canonical capability measurements");
  const record=capturedJson(line.slice(space+1));
  if (key==="checks" && record?.commit!==commit) fail("runtime commit differs");
  evidence[key]=key==="checks" ? record.checks : record;
  if (key === "checks") {
    const measurement = e2eIdentityMeasurement(record.e2eIdentity);
    if (measurement) evidence.e2eIdentity = measurement;
  }
  if (key === "checks" && Number.isSafeInteger(record.nodeMajor) && record.nodeMajor > 0 && record.nodeMajor <= 255) {
    evidence.nodeMajor = record.nodeMajor;
  }
}

/** Keep only the allowlisted measurements in a passing lane, irrespective of its selected transport. */
export function measuredProbeTranscript(text,commit) {
  const evidence={};
  for (const line of String(text ?? "").split(/\r?\n/)) observeProbeLine(evidence,line,commit);
  completeProbe(evidence.checks,evidence.capabilities);
  const fields=(keys,values)=>Object.fromEntries(keys.map(key=>[key,values[key]]));
  return "CLOUD_CAPABILITY_STATUS "+JSON.stringify(fields(STATUS,evidence.capabilities))+"\nCLOUD_HOST_RUNTIME "+
    JSON.stringify({commit,checks:fields(CHECKS,evidence.checks), ...(evidence.nodeMajor ? { nodeMajor: evidence.nodeMajor } : {}), ...(evidence.e2eIdentity ? { e2eIdentity: evidence.e2eIdentity } : {})});
}

export const FAILURES_LABEL = "CLOUD_CAPABILITY_FAILURES";
/** The probe's own failures line, and the most a lane result keeps of it. */
export const FAILURES_LINE_BYTES = 1800;
/** The failures line the reporter prints after its record: with a record under 400 characters it fits a final message under 1,800. */
export const FAILURES_MESSAGE_BYTES = 1300;
/** A managed-host lane's failed Chromium preflight, keyed `lane<index>`: the machine record carries its diagnosis only. */
export const LANE_FAILURES_LABEL = "CLOUD_LANE_FAILURES";
const PREFLIGHT_FAILED = "Chromium preflight failed";
const FAILURE_NAME = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
const FAILURE_FIELD_CHARS = 161;
const failuresAt = (label) => new RegExp("(?<![A-Za-z0-9_])" + label + " (?=\\{)", "g");

/**
 * The failures line for `failures` (check or lane name to `{exitCode, reason?, tail}`), at most `bytes` long:
 * the oldest output lines go first, and each failure's name and exit get priority.
 */
export function boundedFailureLine(failures, bytes, label = FAILURES_LABEL) {
  let line = label + " " + JSON.stringify(failures);
  const entries = Object.values(failures);
  // Preserve names and exits first. Trim older stderr lines before shortening commands to fit an unusually large report.
  while (entries.length && Buffer.byteLength(line) > bytes) {
    const longest = entries.reduce((a, b) => b.tail.length > a.tail.length ? b : a);
    if (longest.tail.length > 1) longest.tail.shift();
    else {
      const widest = entries.reduce((a, b) => Buffer.byteLength(b.tail[0] ?? "") > Buffer.byteLength(a.tail[0] ?? "") ? b : a);
      const width = Buffer.byteLength(widest.tail[0] ?? "");
      if (width) widest.tail = width > 16 ? [truncateDiagnostic(widest.tail[0], width - 16)] : [];
      else {
        const [reason] = entries.filter((entry) => entry.reason).sort((a, b) => b.reason.length - a.reason.length);
        if (!reason) break;
        if (reason.reason.length > 16) reason.reason = reason.reason.slice(0, -16);
        else delete reason.reason;
      }
    }
    line = label + " " + JSON.stringify(failures);
  }
  return Buffer.byteLength(line) <= bytes ? line : "";
}

/**
 * The reporter's line for lanes whose Chromium preflight failed, from their private records (`<index>.json`), whose
 * stderrTail the managed host already redacted: each keeps its last four lines. "" when no preflight failed.
 */
export function laneFailureLine(records) {
  const failures = {};
  for (const [index, record] of records.entries()) {
    if (record?.diagnosis !== PREFLIGHT_FAILED || record.exitCode === 0) continue;
    const tail = String(record.stderrTail ?? "").split("\n").map((line) => line.trimEnd()).filter(Boolean).slice(-4);
    failures["lane" + index] = { exitCode: Number.isInteger(record.exitCode) ? record.exitCode : null, reason: PREFLIGHT_FAILED,
      tail: tail.map((line) => line.slice(-FAILURE_FIELD_CHARS)) };
  }
  return Object.keys(failures).length ? boundedFailureLine(failures, FAILURES_MESSAGE_BYTES, LANE_FAILURES_LABEL) : "";
}

/**
 * Put a carried failures line on its lane result, redacted again here: the fixed-width machine record carries no lane
 * output, so the line comes from the lane's own report or the reporter's copy in the run log. The capability probe's
 * line joins its stdoutTail; a failed Chromium preflight's last lines join that lane's stderrTail.
 */
export function withCarriedFailures(result, { probe = false, index, sources, redact }) {
  if (!probe && result.diagnosis !== PREFLIGHT_FAILED) return;
  const label = probe ? FAILURES_LABEL : LANE_FAILURES_LABEL;
  const line = sources.map((text) => probeFailureLine(text, { bytes: FAILURES_LINE_BYTES, redact, label })).find(Boolean);
  if (!line) return;
  if (!probe) {
    const entry = JSON.parse(line.slice(label.length + 1))["lane" + index];
    if (entry) result.stderrTail = [result.stderrTail, ...entry.tail].filter(Boolean).join("\n");
    return;
  }
  const kept = String(result.stdoutTail ?? "").split("\n").filter((row) => row && !row.startsWith(label + " "));
  result.stdoutTail = [...kept, line].join("\n");
}

/** One failures record rebuilt from its allowlisted fields, each text passed through `redact`; null when it has another shape. */
function failureRecord(value, redact) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length > 32) return null;
  const failures = {};
  for (const [name, entry] of Object.entries(value)) {
    if (!FAILURE_NAME.test(name) || !entry || typeof entry !== "object" || !Array.isArray(entry.tail)
      || !(entry.exitCode === null || Number.isInteger(entry.exitCode)) || (entry.reason !== undefined && typeof entry.reason !== "string")
      || entry.tail.some((line) => typeof line !== "string")) return null;
    failures[name] = { exitCode: entry.exitCode, ...(entry.reason !== undefined ? { reason: redact(entry.reason).slice(0, FAILURE_FIELD_CHARS) } : {}),
      tail: entry.tail.slice(-4).map((line) => redact(line).slice(-FAILURE_FIELD_CHARS)) };
  }
  return failures;
}

/**
 * The `label` failures line in `text` (the probe's private stdout, or a run log holding the reporter's copy),
 * rebuilt from its allowlisted fields with `redact` applied to every text and bounded to `bytes`. "" when no complete
 * record names a failure, or when complete records disagree; a copy a log cut short is not a record.
 */
export function probeFailureLine(text, { bytes = FAILURES_MESSAGE_BYTES, redact = (value) => value, label = FAILURES_LABEL } = {}) {
  const found = new Set();
  // Anywhere in a line, as an agent copies it: after a log prefix, in backticks or after the record on the same line.
  for (const line of String(text ?? "").split(/\r?\n/)) {
    for (const match of line.matchAll(failuresAt(label))) {
      const failures = failureRecord(jsonValueAt(line, match.index + match[0].length), redact);
      if (failures && Object.keys(failures).length) found.add(JSON.stringify(failures));
    }
  }
  return found.size === 1 ? boundedFailureLine(JSON.parse([...found][0]), bytes, label) : "";
}

export const DIAGNOSTIC_LABEL = "VIBE_VALIDATION_FAILURES";
export const TEST_FAILURES_LABEL = "VIBE_TEST_FAILURES";
export const DIAGNOSTIC_BYTES = 320;
const ARTIFACT_DIAGNOSTIC_BYTES = 512 * 1024;
const FAILURE_ROWS = 96;
const FAILURE_FIELD_BYTES = 320;
const FAILURE_REPORT_BYTES = 64 * 1024;
const FAILURE_COUNT = Number.isSafeInteger;

const COUNT_TEXT = /^[✓❯×]\s+(?:\|[^|]+\|\s+)?(\S+\.[cm]?[jt]sx?)\s+\((\d+) tests?((?: \| \d+ \w+)*)\)/;

/** A test file one output line reports as started (no counts) or finished, or null. */
function testFileProgress(text) {
  if (text.startsWith(PLAYWRIGHT_FILE)) {
    const event = jsonValueAt(text, PLAYWRIGHT_FILE.length);
    return typeof event?.file === "string" ? event : null;
  }
  const vitest = COUNT_TEXT.exec(text);
  if (!vitest) return null;
  const counted = kind => Number(new RegExp(` (\\d+) ${kind}`).exec(vitest[3])?.[1] ?? 0);
  const failed = counted("failed");
  return { file: vitest[1], passed: Number(vitest[2]) - failed - counted("skipped") - counted("todo"), failed };
}

/** Accumulate named failures and summary counts without retaining a test runner's raw stream. */
export function testFailureCollector(secrets = []) {
  const named = new Map(), files = new Map();
  let truncated = false, detail, detailLines = 0, failed = null, total = null;
  const field = value => {
    const clean = cleanDiagnostic(value, secrets).replaceAll("\r", "");
    const bounded = truncateDiagnostic(clean, FAILURE_FIELD_BYTES);
    truncated ||= bounded !== clean;
    return bounded;
  };
  return {
    add(line, clipped = false) {
      truncated ||= clipped;
      const text = line.trim().replace(/^(?:[\w@./-]+:){2,4}\s+/, "").replace(/^(?:ℹ|#)\s+/, "");
      if (text.startsWith(PLAYWRIGHT_FAILURE)) {
        const event = jsonValueAt(text, PLAYWRIGHT_FAILURE.length);
        if (typeof event?.title === "string" && typeof event?.error === "string") {
          const name = field(event.title);
          if (!named.has(name) && named.size < FAILURE_ROWS) {
            named.set(name, { test: name, error: field(event.error) });
          } else if (!named.has(name)) truncated = true;
        }
        return;
      }
      const progress = testFileProgress(text);
      if (progress) {
        files.set(field(progress.file), FAILURE_COUNT(progress.failed) ? { passed: progress.passed, failed: progress.failed } : null);
        return;
      }
      const vitest = /^Tests\s+(?:(\d+) failed\b.*)?\((\d+)\)\s*$/.exec(text);
      const node = /^(tests|fail)\s+(\d+)$/.exec(text);
      const pytest = /^=+\s+(.*)\s+in [\d.]+s\s+=+$/.exec(text);
      if (vitest) { failed = Number(vitest[1] ?? 0); total = Number(vitest[2]); }
      else if (node) { if (node[1] === "fail") failed = Number(node[2]); else total = Number(node[2]); }
      else if (pytest) {
        const counts = [...pytest[1].matchAll(/(\d+)\s+(failed|errors?|passed|skipped|xfailed|xpassed|deselected)\b/g)];
        if (counts.length) {
          failed = counts.filter(([, , kind]) => /^(?:failed|errors?)$/.test(kind)).reduce((sum, [, value]) => sum + Number(value), 0);
          total = counts.filter(([, , kind]) => kind !== "deselected").reduce((sum, [, value]) => sum + Number(value), 0);
        }
      }
      const match = /^(?:FAILED|ERROR)\s+(\S+(?:::\S+)+)(?: - (.*))?$/.exec(text) ??
        /^(?:FAIL\s+|✖\s+(?!failing tests:|\d+\b)|not ok \d+ - |\d+\) (?=\[))(.+?)(?: \([\d.]+m?s\))?$/.exec(text) ??
        /^×\s+(.+?)(?:\s+[\d.]+m?s)?$/.exec(text);
      if (match) {
        const test = field(match[1]);
        detail = named.get(test);
        detailLines = 0;
        if (!detail && named.size === FAILURE_ROWS) { truncated = true; return; }
        if (!detail) { detail = { test }; named.set(test, detail); }
        if (match[2]) detail.error = field(match[2]);
      } else if (detail && !detail.error && detailLines++ < 24 && /^(?:[\w.]*Error\b|AssertionError\b|E\s{2,}\S|error:|message:)/i.test(text)) {
        detail.error = field(text);
      }
    },
    report() { return { failed, total, truncated, failures: [...named.values()], files: [...files] }; },
  };
}

/** The files a stopped lane finished, with their counts, and the ones it was running. */
function stoppedFiles(entries) {
  const files = new Map();
  for (const [file, counts] of entries) if (counts || !files.has(file)) files.set(file, counts);
  const all = [...files];
  return all.length ? { finished: all.flatMap(([file, counts]) => counts ? [{ file, ...counts }] : []),
    running: all.flatMap(([file, counts]) => counts ? [] : [file]) } : null;
}

/** Merge the lane's streams and keep the richer fully qualified names when a runner repeats a case. */
export function mergeTestFailures(reports, partial) {
  const rows = new Map();
  const counts = { failed: null, total: null };
  for (const report of reports) {
    if (!report) continue;
    for (const key of ["failed", "total"]) if (report[key] !== null) counts[key] = Math.max(counts[key] ?? 0, report[key]);
    for (const item of report.failures) if (item.error || !rows.has(item.test)) rows.set(item.test, item);
  }
  for (const qualified of rows.keys()) {
    const last = qualified.split(" > ").at(-1);
    if (last !== qualified) rows.delete(last);
  }
  const files = partial ? stoppedFiles(reports.flatMap(report => report?.files ?? [])) : null;
  if (!rows.size && !counts.failed && !files && !reports.some(report => report?.truncated)) return null;
  const truncated = reports.some(report => report?.truncated) || rows.size > FAILURE_ROWS || (counts.failed ?? 0) > rows.size;
  return { ...counts, failed: counts.failed ?? (truncated ? null : rows.size), partial, truncated, failures: [...rows.values()].slice(0, FAILURE_ROWS), ...(files ? { files } : {}) };
}

/** Copy the file progress that fits: what was running first, then finished files with failures, then the rest. */
function addStoppedFiles(row, { finished, running }, fits) {
  const name = file => truncateDiagnostic(boundedDiagnostic(file), FAILURE_FIELD_BYTES);
  row.files = { finished: [], running: [] };
  const add = (list, item) => {
    list.push(item);
    if (fits()) return;
    list.pop();
    row.truncated = true;
  };
  for (const file of Array.isArray(running) ? running : []) if (typeof file === "string") add(row.files.running, name(file));
  const counted = (Array.isArray(finished) ? finished : []).filter(({ file, passed, failed } = {}) =>
    typeof file === "string" && [passed, failed].every(count => FAILURE_COUNT(count) && count >= 0));
  for (const { file, passed, failed } of counted.sort((a, b) => b.failed - a.failed)) add(row.files.finished, { file: name(file), passed, failed });
  if (!row.files.finished.length && !row.files.running.length) delete row.files;
}

/** Keep lane counts even when report transport can carry only a prefix of the named failures. */
export function boundedTestFailures(value, maxBytes = FAILURE_REPORT_BYTES) {
  const reports = {};
  let remaining = maxBytes - 2;
  const entries = Object.entries(value ?? {}).filter(([key, lane]) => /^lane\d{1,5}$/.test(key) && Array.isArray(lane?.failures));
  for (const [key, lane] of entries) {
    const count = (n) => FAILURE_COUNT(n) && n >= 0 ? n : null;
    const row = { failed: count(lane.failed), total: count(lane.total), partial: lane.partial === true,
      truncated: lane.truncated === true || lane.failures.length > FAILURE_ROWS, failures: [] };
    const room = Math.floor(remaining / (entries.length - Object.keys(reports).length));
    const size = () => Buffer.byteLength(JSON.stringify({ [key]: row })) - 1;
    if (size() > room) continue;
    for (const item of lane.failures.slice(0, FAILURE_ROWS)) {
      if (typeof item?.test !== "string" || !item.test.trim()) continue;
      const clean = (s) => truncateDiagnostic(boundedDiagnostic(s), FAILURE_FIELD_BYTES);
      row.failures.push({ test: clean(item.test), ...(typeof item.error === "string" ? { error: clean(item.error) } : {}) });
      if (size() > room) { row.failures.pop(); row.truncated = true; break; }
    }
    if (lane.partial === true && lane.files) addStoppedFiles(row, lane.files, () => size() <= room);
    remaining -= size();
    reports[key] = row;
  }
  return reports;
}

/** Keep only numeric counts and bounded names/errors from the Playwright JSON report. */
export function boundedPlaywrightReports(value) {
  const slots = Object.entries(value ?? {}).filter(([key]) => /^lane\d{1,5}$/.test(key));
  const reports = {};
  for (const position of [0, 1]) {
    const selected = Object.fromEntries(slots.flatMap(([key, entries]) => entries?.[position] ? [[key, entries[position]]] : []));
    for (const [key, report] of Object.entries(boundedTestFailures(selected))) {
      reports[key] ??= [null, null];
      reports[key][position] = report;
    }
  }
  return reports;
}

const withoutFinishedFiles = (reports) => Object.fromEntries(Object.entries(reports ?? {}).map(([key, lane]) => [key,
  lane?.files?.finished?.length ? { ...lane, truncated: true, files: { ...lane.files, finished: [] } } : lane]));

/** Bind a bounded supplementary log line to the exact inline machine record. */
export function inlineTestFailureLine(reports, encoded, budget = 900) {
  const prefix = `${TEST_FAILURES_LABEL} ${createHash("sha256").update(encoded).digest("hex")} `;
  if (!Object.keys(boundedTestFailures(reports)).length) return "";
  // Compress the redacted report before dropping fields. Test paths and assertion prefixes often repeat.
  // Finished files go first: they are never worth a failure's name.
  for (const report of [reports, withoutFinishedFiles(reports)]) {
    const compressed = "z." + deflateRawSync(JSON.stringify(boundedTestFailures(report))).toString("base64url");
    if (Buffer.byteLength(prefix + compressed) <= budget) return prefix + compressed;
  }
  const compact = boundedTestFailures(reports, Math.floor((budget - prefix.length) * 3 / 4));
  return Object.keys(compact).length ? prefix + Buffer.from(JSON.stringify(compact)).toString("base64url") : "";
}

function readInlineTestFailures(log, encoded) {
  const id = createHash("sha256").update(encoded).digest("hex");
  const attachment = new RegExp(`(?<![A-Za-z0-9_])${TEST_FAILURES_LABEL} ${id} ((?:z\\.)?[A-Za-z0-9_-]+)`, "g");
  for (const [, packed] of String(log ?? "").matchAll(attachment)) {
    if (packed.length > 1800) continue;
    try {
      const compressed = packed.startsWith("z.");
      const bytes = Buffer.from(compressed ? packed.slice(2) : packed, "base64url");
      const data = compressed ? inflateRawSync(bytes, { maxOutputLength: FAILURE_REPORT_BYTES }) : bytes;
      const reports = boundedTestFailures(jsonValueAt(data.toString("utf8"), 0));
      if (Object.keys(reports).length) return reports;
    } catch { /* A truncated attachment can precede a complete copy in the same transcript. */ }
  }
  return {};
}

/** Values to redact even when a command prints a secret without its variable name. */
export function diagnosticSecrets(env = process.env) {
  return [...new Set(Object.entries(env)
    .filter(([key, value]) => value?.length >= 8 && /TOKEN|SECRET|PASSWORD|PASSWD|API.?KEY|PRIVATE.?KEY|ACCESS.?KEY|CREDENTIAL|AUTH/i.test(key))
    .map(([, value]) => value))].sort((a, b) => b.length - a.length);
}

function cleanDiagnostic(value, secrets) {
  const plain = String(value ?? "").replace(/\x1b\[[0-?]*[ -/]*[@-~]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  return redactSecrets(secrets.reduce((text, secret) => text.replaceAll(secret, "<redacted>"), plain));
}

/** Redact before truncating so a clipped token never becomes an unrecognized secret. */
export function boundedDiagnostic(value, secrets = [], limit = DIAGNOSTIC_BYTES) {
  return truncateDiagnostic(cleanDiagnostic(value, secrets).replaceAll("\r", ""), limit);
}

/** Quote received scalar values so empty strings and stray whitespace remain distinguishable. */
export function outcomeDiagnosticValue(value, secrets = diagnosticSecrets()) {
  if (typeof value !== "string")
    return value === undefined ? "<missing>" : value === null ? "null" : "<" + typeof value + ">";
  const quoted = JSON.stringify(cleanDiagnostic(value, secrets));
  if (Buffer.byteLength(quoted) <= 152) return quoted;
  return truncateDiagnostic(quoted, 148) + '…"';
}

/** Shorten a redacted channel at a UTF-8 character boundary. */
function truncateDiagnostic(clean, limit) {
  const bytes = Buffer.from(clean);
  if (bytes.length <= limit) return clean;
  let end = limit;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

// A pre-browser failure emitted about 218 KB of Compose logs. Keep that stream and leave room for the other channel.
export const FAILURE_WINDOW_BYTES = 256 * 1024;
export const FAILURE_WINDOW_TRUNCATED = "[failure window truncated]";
const FAILURE_WINDOWS_BYTES = 2 * 1024 * 1024;
const FAILURE_WINDOW_LABEL = "VIBE_FAILURE_WINDOW";
const INLINE_FAILURE_WINDOW_BYTES = 1500;
const WINDOW_ANNOUNCEMENT = " W";
const WINDOW_LIMIT_NOTICE = "[failure windows truncated]";

/** Leave a witness on the existing identity line in case the provider drops a supplemental line. */
export function announceFailureWindow(line, supplemental) {
  return supplemental ? line + WINDOW_ANNOUNCEMENT : line;
}

/** Shorten sanitized text only at a UTF-8 character boundary and disclose the loss. */
export function clipFailureWindow(value, limit, clipped = false) {
  if (!clipped && Buffer.byteLength(value) <= limit) return value;
  const marker = "\n" + FAILURE_WINDOW_TRUNCATED;
  return truncateDiagnostic(value, limit - Buffer.byteLength(marker)) + marker;
}

/**
 * Bound the actual JSON size across failed lanes. Window keys live next to short lane excerpts so a V1 reader
 * can still verify the same result artifact. Every shortened channel carries its own truncation marker.
 */
export function boundedFailureWindows(records, maxBytes = FAILURE_WINDOWS_BYTES) {
  const entries = Object.entries(records ?? {}).filter(([key, channels]) =>
    /^window\d{1,5}$/.test(key) && Array.isArray(channels) && channels.length === 2 &&
    channels.every((value) => typeof value === "string") && channels.some(Boolean));
  const windows = {};
  const omitKey = "windowLimit";
  let remaining = maxBytes - Buffer.byteLength(JSON.stringify({ [omitKey]: WINDOW_LIMIT_NOTICE })) - 1;
  let omitted = records?.[omitKey] === WINDOW_LIMIT_NOTICE;
  for (const [position, [key, channels]] of entries.entries()) {
    const budget = Math.floor(remaining / (entries.length - position));
    const clean = channels.map((value) => cleanDiagnostic(value, []).replaceAll("\r", ""));
    const size = (values) => Buffer.byteLength(JSON.stringify({ [key]: values })) - 1;
    let kept = clean.map((value) => clipFailureWindow(value, FAILURE_WINDOW_BYTES));
    if (size(kept) > budget) {
      let low = FAILURE_WINDOW_TRUNCATED.length + 1, high = Math.min(FAILURE_WINDOW_BYTES, budget);
      kept = clean.map((value) => value && FAILURE_WINDOW_TRUNCATED);
      while (low <= high) {
        const limit = Math.floor((low + high) / 2);
        const candidate = clean.map((value) => value && clipFailureWindow(value, limit));
        if (size(candidate) <= budget) {
          kept = candidate;
          low = limit + 1;
        } else high = limit - 1;
      }
      if (size(kept) > budget) {
        omitted = true;
        continue;
      }
    }
    remaining -= size(kept);
    windows[key] = kept;
  }
  if (omitted) windows[omitKey] = WINDOW_LIMIT_NOTICE;
  return windows;
}

export function inlineFailureWindowLine(windows, encoded) {
  const prefix = `${FAILURE_WINDOW_LABEL} ${createHash("sha256").update(encoded).digest("hex")} `;
  const compact = boundedFailureWindows(windows, Math.floor((INLINE_FAILURE_WINDOW_BYTES - prefix.length) * 3 / 4));
  return Object.keys(compact).length ? prefix + Buffer.from(JSON.stringify(compact)).toString("base64url") : "";
}

function readInlineFailureWindows(log, encoded) {
  const id = createHash("sha256").update(encoded).digest("hex");
  const attachment = new RegExp(`(?<![A-Za-z0-9_])${FAILURE_WINDOW_LABEL} ${id} ([A-Za-z0-9_-]+)`, "g");
  const text = String(log ?? "");
  for (const [, packed] of text.matchAll(attachment)) {
    if (packed.length > INLINE_FAILURE_WINDOW_BYTES) continue;
    const windows = boundedFailureWindows(jsonValueAt(Buffer.from(packed, "base64url").toString("utf8"), 0));
    if (Object.keys(windows).length) return windows;
  }
  const announced = new RegExp(`(?<![A-Za-z0-9_])${MARKER}${escaped(encoded)}${WINDOW_ANNOUNCEMENT}(?=\\s|$)`);
  return announced.test(text) ? { windowLimit: "[provider clipped the supplemental failure window]" } : {};
}

/** Keep only bounded channels for numeric lane positions. The size applies to the actual JSON bytes. */
export function boundedDiagnostics(records, maxBytes = ARTIFACT_DIAGNOSTIC_BYTES) {
  if (!records || typeof records !== "object" || Array.isArray(records)) return {};
  const diagnostics = {};
  let remaining = maxBytes - 2;
  for (const [key, channels] of Object.entries(records)) {
    if (!/^lane\d{1,5}$/.test(key) || !Array.isArray(channels) || channels.length !== 2 ||
        channels.some((value) => typeof value !== "string" || Buffer.byteLength(value) > DIAGNOSTIC_BYTES)) continue;
    const clean = channels.map((value) => boundedDiagnostic(value));
    if (!clean.some(Boolean)) continue;
    const size = Buffer.byteLength(JSON.stringify({ [key]: clean })) - 1;
    if (size > remaining) break;
    remaining -= size;
    diagnostics[key] = clean;
  }
  return diagnostics;
}

/** Fit redacted diagnostics to the output budget, packing them when they share the machine record's line. */
export function diagnosticLine(records, bytes = 1200, { attached = false } = {}) {
  const entries = Object.entries(boundedDiagnostics(records));
  if (!entries.length) return "";
  const render = (limit) => {
    const diagnostics = Object.fromEntries(entries.map(([key, channels]) =>
      [key, channels.map((channel) => truncateDiagnostic(channel, limit))]));
    const json = JSON.stringify(diagnostics);
    return DIAGNOSTIC_LABEL + " " + (attached ? Buffer.from(json).toString("base64url") : json);
  };
  const full = render(DIAGNOSTIC_BYTES);
  if (Buffer.byteLength(full) <= bytes) return full;

  // Fit by shortening each channel, since counting channel bytes alone misses JSON escaping overhead.
  let low = 1, high = DIAGNOSTIC_BYTES - 1, fitting = "";
  while (low <= high) {
    const limit = Math.floor((low + high) / 2);
    const line = render(limit);
    if (Buffer.byteLength(line) <= bytes) {
      fitting = line;
      low = limit + 1;
    } else high = limit - 1;
  }
  return fitting;
}

/** Use an attachment only on the selected machine record, skipping cut copies in the run log. */
function readDiagnosticLine(log, encoded) {
  const text = String(log ?? "");
  const attachment = new RegExp("(?<![A-Za-z0-9_])" + MARKER + escaped(encoded) + "(?:" + WINDOW_ANNOUNCEMENT + ")? " + DIAGNOSTIC_LABEL + " ([A-Za-z0-9_-]+)", "g");
  for (const [, packed] of text.matchAll(attachment)) {
    if (packed.length > FAILURES_LINE_BYTES) continue;
    const json = Buffer.from(packed, "base64url").toString("utf8");
    const diagnostics = boundedDiagnostics(jsonValueAt(json, 0), FAILURES_LINE_BYTES);
    if (Object.keys(diagnostics).length) return diagnostics;
  }
  for (const match of text.matchAll(failuresAt(DIAGNOSTIC_LABEL))) {
    const record = jsonValueAt(text, match.index + match[0].length);
    const diagnostics = boundedDiagnostics(record, FAILURES_LINE_BYTES);
    if (Object.keys(diagnostics).length) return diagnostics;
  }
  return {};
}

export const MACHINE_OUTCOMES = "machine-v2";
/** Encode the exact approved request and machine outcomes. The caller has already checked the actual checkout, cloud marker and origin. */
export function encodeOutcomes({ key, commit, host, repository, directory, lanes, probe = -1 }) {
  const locator = DIRECTORY.exec(directory);
  if (
    !HEX.test(key) ||
    !/^[0-9a-f]{40}$/.test(commit) ||
    !host ||
    !repository ||
    !locator ||
    !lanes.length ||
    lanes.length > 65535
  )
    fail("identity is incomplete");
  const bytes = Buffer.alloc(HEADER + LANE * lanes.length);
  let at = 0;
  function put(data) {
    data.copy(bytes, at);
    at += data.length;
  }
  // Versions 2 and 4 reuse frozen counts for probe/timeout data. Versions 3 and 4 locate streams in Git state.
  const nodeMajor = lanes[probe]?.nodeMajor;
  const measuredNode = Number.isSafeInteger(nodeMajor) && nodeMajor > 0 && nodeMajor <= 255;
  const identity = lanes[probe]?.exitCode === 0 ? e2eIdentityMeasurement(lanes[probe]?.e2eIdentity) : null;
  const version = measuredNode || identity || lanes.some(lane => lane.timeoutSeconds !== undefined) ? 2 : 1;
  bytes[at++] = version + (locator[1] === ".git" ? 2 : 0);
  put(digest([key, commit, repository.toLowerCase()].join("\n")));
  put(digest(host));
  put(Buffer.from(locator[2], "ascii"));
  bytes.writeUInt16BE(lanes.length, at);
  at += 2;
  for (const [index,lane] of lanes.entries()) {
    if(index===probe && lane.exitCode===0) completeProbe(lane.checks,lane.capabilities);
    if (lane.exitCode !== null && (!Number.isInteger(lane.exitCode) || lane.exitCode < 0 || lane.exitCode > 255))
      fail("has an invalid process status");
    if (lane.exitCode !== null && incompleteManagedLane(lane.diagnosis)) fail("cannot assign a process exit to an interrupted managed lane");
    bytes.writeUInt16BE(lane.exitCode === null ? 256 : lane.exitCode, at);
    at += 2;
    for (const channel of ["stdout", "stderr"]) {
      const rec = lane.privateStreams?.[channel],
        hash = streamHash(rec);
      bytes.writeBigUInt64BE(BigInt(rec.bytes), at);
      at += 8;
      put(hash);
    }
    const [present, yes] = sets(lane.checks, CHECKS, (v) => (typeof v === "boolean" ? v : undefined));
    bytes.writeUInt16BE(present, at);
    at += 2;
    bytes.writeUInt16BE(yes, at);
    at += 2;
    const [observed, positive] = sets(lane.capabilities, STATUS, (v) =>
      v === "YES" ? true : v === "NO" ? false : undefined,
    );
    bytes[at++] = observed;
    bytes[at++] = positive;
    // Preserve the V1 diagnosis index for hosts still emitting the original routing suffix.
    const portRange = typeof lane.diagnosis === "string" && lane.diagnosis.startsWith(PORT_RANGE_DIAGNOSIS);
    const diagnosis = lane.timeoutSeconds !== undefined ? TIMEOUT_DIAGNOSIS : portRange ? 2 : DIAGNOSES.indexOf(lane.diagnosis);
    bytes[at++] = diagnosis > 0 ? diagnosis : lane.exitCode === 0 ? 0 : lane.exitCode === null ? 4 : 5;
    const frozen = lane.frozen;
    bytes[at++] = frozen?.verdict ?? 0;
    bytes.writeUInt32BE(lane.timeoutSeconds ?? (index === probe && measuredNode ? nodeMajor : frozen?.files ?? 0), at);
    at += 4;
    const probeIdentity = index === probe ? identity : null;
    bytes.writeUInt32BE(lane.timeoutBudgetSeconds ?? probeIdentity?.present ?? frozen?.stories ?? 0, at);
    at += 4;
    put(Buffer.from(probeIdentity?.declaration ?? frozen?.inputs ?? "0000000000000000", "hex"));
  }
  return bytes.toString("base64");
}
/** Decode only fixed-width machine output. Per-session paths and lane names derive from the trusted request and a validated locator. */
export function decodeOutcomes(encoded, { key, commit, tree, repository, names, probe, frozen = [], combined = [] }) {
  if (
    typeof encoded !== "string" ||
    !names.length ||
    names.length > 65535 ||
    encoded.length !== 4 * Math.ceil((HEADER + LANE * names.length) / 3)
  )
    fail("size differs from the request");
  const b = Buffer.from(encoded, "base64");
  if (b.length !== HEADER + LANE * names.length || b.toString("base64") !== encoded || ![1, 2, 3, 4].includes(b[0]))
    fail("format is invalid");
  let at = 1;
  const take = (n) => {
    const v = b.subarray(at, at + n);
    at += n;
    return v;
  };
  if (!take(32).equals(digest([key, commit, repository.toLowerCase()].join("\n"))))
    fail("belongs to a different request or checkout");
  const host = take(32).toString("hex");
  const extended = b[0] % 2 === 0;
  const directory = (b[0] >= 3 ? ".git/" : "/tmp/") + "vibe-lane-results-" + take(6).toString("utf8");
  if (!DIRECTORY.test(directory) || take(2).readUInt16BE() !== names.length)
    fail("lane count or directory differs");
  const lanes = names.map((name, index) => {
    const status = take(2).readUInt16BE(),
      privateStreams = {};
    if (status > 256) fail("process status outside range");
    for (const channel of ["stdout", "stderr"]) {
      const size = Number(take(8).readBigUInt64BE()),
        sha256 = take(32).toString("hex");
      if (!Number.isSafeInteger(size)) fail("stream size outside range");
      privateStreams[channel] = { file: directory + "/" + index + "." + channel, bytes: size, sha256 };
    }
    const masks = (size, keys) => {
      const read = () => (size === 1 ? take(1)[0] : take(2).readUInt16BE());
      const present = read(),
        yes = read();
      if ((yes & ~present) !== 0 || present >> keys.length !== 0 || (present && index !== probe))
        fail("unexpected capability measurements");
      return Object.fromEntries(
        keys.flatMap((k, i) => (present & (1 << i) ? [[k, Boolean(yes & (1 << i))]] : [])),
      );
    };
    const checks = masks(2, CHECKS),
      observed = masks(1, STATUS),
      measured = Object.fromEntries(Object.entries(observed).map(([k, v]) => [k, v ? "YES" : "NO"]));
    if(index===probe && status===0) completeProbe(checks,measured);
    const diagnosisIndex = take(1)[0];
    const diagnosis = DIAGNOSES[diagnosisIndex];
    if (diagnosis === undefined) fail("contains an unknown diagnosis");
    if (status !== 256 && incompleteManagedLane(diagnosis)) fail("cannot assign a process exit to an interrupted managed lane");
    const verdict = take(1)[0],
      files = take(4).readUInt32BE(),
      stories = take(4).readUInt32BE(),
      inputs = take(8).toString("hex");
    const timeout = extended && diagnosisIndex === TIMEOUT_DIAGNOSIS && status === 124 && verdict === 0
      ? { code: "CLOUD_HOST_LANE_TIMEOUT", elapsedSeconds: files, ...(stories ? { budgetSeconds: stories } : {}), reason: diagnosis } : null;
    if (diagnosisIndex === TIMEOUT_DIAGNOSIS && !timeout) fail("invalid lane timeout evidence");
    const identity = extended && index === probe && status === 0 && verdict === 0
      ? e2eIdentityMeasurement({ declaration: inputs, present: stories }) : null;
    const actorNode = extended && !timeout && index === probe && verdict === 0 && files > 0 && files <= 255 ? files : null;
    const verdictName = ["", "PASS", "BLOCK", "ERROR", "BUSY", "UNAVAILABLE"][verdict];
    if (
      verdictName === undefined ||
      (verdict && !frozen.includes(index)) ||
      (verdict === 1) !== (frozen.includes(index) && status === 0) ||
      (verdict !== 1 && ((files !== 0 && actorNode === null && !timeout) || (inputs !== "0000000000000000" && !identity) || (verdict !== 2 && stories !== 0 && !timeout && !identity)))
    )
      fail("invalid frozen verdict for requested lane");
    const frozenLine =
      verdict === 1
        ? `FROZEN PASS ${files} files ${stories} stories inputs ${inputs}`
        : verdict === 2
          ? `FROZEN BLOCK ${stories} stories`
          : verdict === 5
            ? "CLOUD_FROZEN_UNAVAILABLE"
            : verdictName
              ? "FROZEN " + verdictName
              : "";
    const stdoutTail = [
      ...(frozenLine ? [frozenLine] : []),
      ...(Object.keys(measured).length ? ["CLOUD_CAPABILITY_STATUS " + JSON.stringify(measured)] : []),
      ...(Object.keys(checks).length ? ["CLOUD_HOST_RUNTIME " + JSON.stringify({ commit, checks, ...(actorNode ? { nodeMajor: actorNode } : {}), ...(identity ? { e2eIdentity: identity } : {}) })] : []),
    ].join("\n");
    return {
      name,
      exitCode: status === 256 ? null : status,
      ...(status === 256 ? { notRun: incompleteManagedLane(diagnosis) ? diagnosis : "machine recorded no process exit" } : {}),
      ...(combined.includes(index) && status!==256
        ? {combinedOutput:{...privateStreams.stdout,file:directory+"/"+index+".combined"}}
        : {privateStreams}),
      ...(timeout ? { timeout } : {}),
      stdoutTail,
      stderrTail: "",
      diagnosis,
    };
  });
  return {
    commit,
    provenance: { host: "sha256-" + host, remote: "true", origin: "https://github.com/" + repository, commit,
      ...(tree ? { gitTree: tree } : {}) },
    status: [],
    lanes,
  };
}
export const outcomeLine = (encoded) => MARKER + encoded;
const CHECKSUM_MARKER = "VIBE_OUTCOMES_SHA256 ";

/** Bind the transport's final message to the inline outcome bytes and their requested tree. */
export function inlineOutcomeChecksum(encoded, tree, report = outcomeLine(encoded)) {
  return CHECKSUM_MARKER + createHash("sha256").update(tree + "\n" + report).digest("hex");
}

const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Only complete, identical machine records are usable. Repeated provider echoes may contain the same record. */
/**
 * Each distinct record after the marker. A copy the run log cut short (a cloud agent often repeats the record in
 * its final message, which the log truncates) is a strict prefix of the full record and is not a second record,
 * with or without the punctuation that ended its sentence;
 * decodeOutcomes still checks the exact size and request digest of what remains.
 */
export function outcomeRecords(log, marker) {
  const pattern = new RegExp("(?<![A-Za-z0-9_])" + escaped(marker) + " ([a-zA-Z0-9+/=:.]+)", "g");
  const records = [...new Set([...String(log ?? "").matchAll(pattern)].map((match) => match[1].replace(/[.:]+$/, "")).filter(Boolean))];
  return records.filter((record) => !records.some((other) => other !== record && other.startsWith(record)));
}
export const ARTIFACT_MARKER = "VIBE_OUTCOME_ARTIFACT";
export const PUBLICATION_MARKER = "VIBE_OUTCOME_PUBLICATION";
export const PUBLICATION_DETAIL_BYTES = 380;
export const MISSING_RESULT_BRANCH = "VIBE_RESULT_BRANCH_MISSING";
const publicationPattern = () =>
  new RegExp(`\\b${PUBLICATION_MARKER} (push-denied|push-failed|publication-failed)\\b`, "g");

/** The reporter's recorded reason code, including from logs written by older reporters. */
export const publicationFailure = (log) => publicationPattern().exec(String(log ?? ""))?.[1];

function publicationDetail(log, code) {
  const text = String(log ?? "");
  for (const match of text.matchAll(publicationPattern())) {
    if (match[1] !== code) continue;
    const start = match.index + match[0].length + 1;
    if (text[start] !== '"') continue;
    const detail = jsonValueAt(text.slice(start, start + 1700), 0);
    if (typeof detail === "string") return boundedDiagnostic(detail, diagnosticSecrets(), PUBLICATION_DETAIL_BYTES);
  }
  return "";
}

export function artifactPointer(log, request) {
  // A plain word the agent writes after the marker in prose ("VIBE_OUTCOME_ARTIFACT recorded") is not a second
  // pointer; anything else that is not one exact commit:sha256 pair still refuses.
  const all = outcomeRecords(log, ARTIFACT_MARKER).filter((record) => !/^[A-Za-z]+\.?$/.test(record)),
    found = all.length === 1 && /^([0-9a-f]{40}):([0-9a-f]{64})$/.exec(all[0]);
  if (!all.length) return { path: request.resultArtifact.path, branch: request.resultArtifact.branch };
  if (!found) fail("has no unique complete result artifact pointer for " + outcomeArtifactTarget(request.resultArtifact));
  return {
    path: request.resultArtifact.path,
    branch: request.resultArtifact.branch,
    commit: found[1],
    sha256: found[2],
  };
}
/** Bounded, redacted ref and path for both preflight and publication errors. */
export function outcomeArtifactTarget({ branch, path } = {}) {
  const secrets = diagnosticSecrets();
  return `branch=${outcomeDiagnosticValue(branch, secrets)} path=${outcomeDiagnosticValue(path, secrets)}`;
}

/** Validate the exact result ref and path before Git can write anything. */
export function checkOutcomeArtifact({ resultArtifact }, { required = false } = {}) {
  if (!outcomeArtifact({ resultArtifact })) {
    if (required || resultArtifact?.kind !== undefined)
      fail("has an unsupported resultArtifact kind " + outcomeDiagnosticValue(resultArtifact?.kind) +
        " for " + outcomeArtifactTarget(resultArtifact ?? undefined));
    return;
  }
  const { branch, path } = resultArtifact;
  if (
    typeof path !== "string" || !/^\.vibe-validation-outcomes-[a-f0-9]{8,64}\.json$/.test(path) ||
    typeof branch !== "string" || !/^vibe-validation-results\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,119}$/.test(branch)
  )
    fail("received " + outcomeArtifactTarget(resultArtifact) +
      "; needs an owned vibe-validation-results/<fresh-name> branch and .vibe-validation-outcomes-<8–64 hex digits>.json path");
}
/** The report file a main sync leaves in its cloud checkout, and the message of every commit that holds one result file. */
export const MAIN_SYNC_ARTIFACT = "vibe-main-sync-report.json";
export const resultMessage = (requestKey) => ["chore(vibe): record cloud eval result", `Vibe-Publication: ${requestKey}`];
export const outcomeArtifact = (request) => request.resultArtifact?.kind === "validation-outcomes";

/** Some published machine outcomes use the full validation request key as their JSON filename. */
export function matchesOutcomePath(requested, published, requestKey) {
  return typeof published === "string" && (published === requested || (HEX.test(requestKey ?? "") && published === `${requestKey}.json`));
}

/** Read records of the expected width, discarding prose and clipped copies before identity verification. */
export function inlineOutcomeRecords(log, laneCount) {
  const size = outcomeTransportBytes(laneCount) - MARKER.length;
  return outcomeRecords(log, OUTCOMES_MARKER).filter((record) => record.length === size);
}

function inlineOutcome(log, context, limit = LIMIT) {
  const records = inlineOutcomeRecords(log, context?.names?.length ?? 0);
  if (!records.length) return null;
  if (records.length !== 1 || MARKER.length + records[0].length > limit) fail("has conflicting or oversized inline evidence");
  return records[0];
}

/** A missing branch can use a complete inline outcome for this request. Other fetch and integrity errors still refuse. */
export function readOutcomeReport(log, request, context, artifactReader) {
  let encoded;
  if (outcomeArtifact(request)) {
    let artifact = artifactPointer(log, request);
    let fetched;
    try {
      fetched = artifactReader(request, artifact, { requestKey: context.key });
    } catch (error) {
      if (error.code !== MISSING_RESULT_BRANCH) throw error;
      encoded = outcomeTransportBytes(context.names.length) <= LIMIT ? inlineOutcome(log, context) : null;
      const publication = publicationFailure(log);
      const reason = {
        "push-denied": "the cloud session's Git push was denied",
        "push-failed": "the cloud session's Git push failed or could not be verified",
        "publication-failed": "the cloud session's reporter stopped while preparing the result branch",
      }[publication] ?? (artifact.commit ? "the cloud session reported publication, but the result branch is now missing"
        : "the cloud session returned no publication record. The publication step may have been skipped or interrupted");
      const detail = publicationDetail(log, publication);
      if (encoded) return { ...decodeOutcomes(encoded, context), diagnostics: readDiagnosticLine(log, encoded),
        testFailures: readInlineTestFailures(log, encoded), failureWindows: readInlineFailureWindows(log, encoded),
        publication: { code: publication ?? "publication-missing", detail: detail || reason, laneResults: "inline" } };
      throw Object.assign(new Error(`cloud validation result branch ${artifact.branch} is missing: ${detail || reason}. No complete inline outcome was returned.`),
        { code: MISSING_RESULT_BRANCH, missingPublication: !publication && !artifact.commit });
    }
    const stored = fetched?.result;
    artifact = {
      ...artifact,
      path: fetched?.path ?? artifact.path,
      commit: fetched?.commit ?? artifact.commit,
      sha256: fetched?.sha256 ?? artifact.sha256,
    };
    if (!stored || Object.keys(stored).some((key) => !["diagnostics", "encoded", "playwrightReports", "testFailures", "version", "streams", "stop"].includes(key)) || stored.version !== 1)
      fail("artifact is not an allowlisted versioned report for " + outcomeArtifactTarget(artifact));
    if (stored.stop && (!context.names.includes(stored.stop.lane) ||
      !["step", "reason"].every(key => typeof stored.stop[key] === "string" && stored.stop[key].length <= 150))) {
      fail("artifact stop does not identify a requested lane and step");
    }
    encoded = stored.encoded;
    return { ...decodeOutcomes(encoded, context), diagnostics: boundedDiagnostics(stored.diagnostics), failureWindows: boundedFailureWindows(stored.diagnostics),
      testFailures: boundedTestFailures(stored.testFailures), playwrightReports: boundedPlaywrightReports(stored.playwrightReports), streams: stored.streams, stop: stored.stop, artifact };
  } else {
    if (request.provider === "codex") {
      const lines = String(log ?? "").split(/\r?\n/);
      const start = lines.findIndex(line => line.startsWith(MARKER));
      if (start < 0) return null;
      const end = lines.findIndex((line, index) => index > start && line.startsWith(CHECKSUM_MARKER));
      if (end < 0) fail("inline outcome checksum or tree differs");
      log = lines.slice(start, end).join("\n");
      encoded = inlineOutcome(log, context, inlineOutcomeLimit(request));
      if (!encoded || !/^[a-f0-9]{40}$/.test(context.tree ?? "") ||
          lines[end] !== inlineOutcomeChecksum(encoded, context.tree, log)) fail("inline outcome checksum or tree differs");
    } else {
      encoded = inlineOutcome(log, context, inlineOutcomeLimit(request));
      if (!encoded) return null;
    }
  }
  return { ...decodeOutcomes(encoded, context), diagnostics: readDiagnosticLine(log, encoded),
    testFailures: readInlineTestFailures(log, encoded), failureWindows: readInlineFailureWindows(log, encoded),
    ...(request.provider === "codex" && request.streamMarkers?.length ? { markedStdout: readMarkedStdout(log) } : {}) };
}
