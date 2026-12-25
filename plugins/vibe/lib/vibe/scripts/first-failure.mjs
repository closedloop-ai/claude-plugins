import { redactSecrets } from "./cloud-redaction.mjs";

const FIELD_CHARS = 240;
const ERROR_LINE = /^\s*(?:[A-Za-z]*Error(?: \[[A-Z_]+\])?:|Error:|expect\(|E\s{2,}\S|AssertionError)/;
// node:test spec, Vitest, Playwright and pytest name the failing test or spec on these lines.
const TEST_LINE = [
  /^\s*✖ (?!failing tests:)(.+?)(?: \(\d+(?:\.\d+)?m?s\))?\s*$/,
  /^\s*(?:FAIL|×)\s+(.+?)\s*$/,
  /^\s*\d+\) (\[[^\]]+\] › .+?)\s*$/,
  /^FAILED (\S+(?:::\S+)+)(?: - (.*))?$/,
];

const bounded = (value) => redactSecrets(value).trim().slice(0, FIELD_CHARS);

/** The first failing test or spec a lane's output names and the first error line after it, or null. */
export function firstFailure(...texts) {
  const lines = texts.filter((text) => typeof text === "string").join("\n").split("\n");
  for (const [index, line] of lines.entries()) {
    for (const pattern of TEST_LINE) {
      const match = pattern.exec(line);
      if (!match) continue;
      const inline = match[2];
      const error = inline ?? lines.slice(index + 1, index + 40).find((next) => ERROR_LINE.test(next));
      return { test: bounded(match[1]), ...(error ? { error: bounded(error) } : {}) };
    }
  }
  return null;
}

/** The session's last non-empty output line, redacted and bounded, naming where a run stopped. */
export function lastOutputLine(log) {
  const last = String(log ?? "").split("\n").map((line) => line.trim()).filter(Boolean).at(-1);
  return last ? bounded(last) : null;
}

/** `error` with where the session stopped appended, for a refusal that otherwise names no step. */
export function withLastOutput(error, log) {
  const last = lastOutputLine(log);
  error.message += last ? ` The session's last output line: ${last}` : " The cause is unknown: the session printed nothing.";
  return error;
}

/** One readable line per failed lane of a validate result that names its first failing test. */
export function firstFailureLines(result) {
  const lanes = Array.isArray(result?.lanes) ? result.lanes : [];
  return lanes.filter((lane) => !lane?.passed && lane?.firstFailure?.test)
    .map((lane) => `FIRST-FAILURE ${lane.name}: ${lane.firstFailure.test}${lane.firstFailure.error ? `: ${lane.firstFailure.error}` : ""}`);
}
