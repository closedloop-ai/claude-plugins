import path from "node:path";
import { readEvidence } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { testFailureCollector } from "../../../lib/vibe/scripts/cloud-outcome-artifact.mjs";

/** Read complete TAP diagnostics, retaining assertion fields and omitting runner location and stack. */
function tapAssertions(lines, failed, root) {
  const text = lines.join("\n");
  const diagnostics = [...text.matchAll(/^( *)not ok \d+ - ([^\n]+)\n\1[ \t]+---\n([\s\S]*?)^\1[ \t]+\.\.\.[ \t]*$/gm)];
  if (diagnostics.length !== failed || diagnostics.length > 96) return [];
  const failures = [];
  for (const [, , id, diagnostic] of diagnostics) {
    const indent = /^([ \t]+)\w+:/m.exec(diagnostic)?.[1];
    if (!indent) return [];
    const diagnosticFields = diagnostic.split(new RegExp(`^${indent}(?=\\w+:)`, "m"));
    const location = diagnosticFields.find(part => part.startsWith("location:"))?.trim().slice("location:".length)
      .trim().replace(/^['"]|['"]$/g, "").replace(/:\d+:\d+$/, "");
    if (!location || (path.isAbsolute(location) && !root)) return [];
    const file = path.isAbsolute(location) ? path.relative(root, location) : location;
    if (!file || file.split(path.sep).includes("..")) return [];
    const fields = diagnosticFields.filter(part => /^(?:error|name|code|expected|actual|operator):/.test(part));
    if (!fields.some(part => /^error:\s+\S/.test(part)) || !fields.some(part => /^code:\s+['"]?ERR_ASSERTION['"]?\s*$/.test(part))) return [];
    const assertion = fields.map(part => part.trimEnd()).join("\n");
    if (Buffer.byteLength(assertion) > 4096) return [];
    failures.push({ id: `${file} > ${id.trim()}`, assertion });
  }
  return failures;
}

const ERROR_LINE = /^([\w.$-]+(?:\s+\[[^\]]+\])?:\s*\S.*)$/;
const LOCATION = /^(.+?)(?:\((\d+),\d+\)|:(\d+)(?::\d+)?)/;
const TURBO_PREFIX = /^([\w@./-]+):(?:[\w@./-]+:)+ /;
const FAILURE_LINE = /^(?:[│┃\s]*[✖×⨯✗]|\[?(?:error|fatal|panic|fail(?:ed)?|failure|violation)\b|[\w.$-]*(?:Error|Exception)(?::|\s+\[))|\b(?:error\s+[\w/-]+:|(?:gate|rule)\b.*\b(?:failed|exceeded|violation)|exceed(?:s|ed)\b.*\bbudget)|^[\w-]+:\s+.*\b(?:exceeded|failed|violation)\b/i;
const SUMMARY_LINE = /^(?:[ℹ#]\s*)?(?:(?:ELIFECYCLE\b|Command failed\b|ERROR\s+(?:run failed|command finished|process exited)\b)|(?:Found\s+)?\d+\s+(?:errors?|failures?|violations?)\b|(?:Test Files|Tests)\s+|(?:fail|tests)\s+\d+\b)/i;
// Attach unread lines for comparison without changing the array or its serialized receipt.
const diagnosticLines = new WeakMap();

const CODE = /^(?:[-–]\s*)?(?:error\s+)?((?:TS|TSLint|TSX)\d+|(?:lint|assist)\/[\w/-]+|format|organizeImports)\s*:?\s*(.*)$/i;

function normalizedMessage(text, root) {
  return (root ? text.replaceAll(root + path.sep, "") : text)
    .replace(/\b(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/gi, "<hash>")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|sec(?:onds?)?)\b/gi, "<duration>")
    .replace(/(?<=\.[\w]{1,8})(?::\d+(?::\d+)?\b|\(\d+,\s*\d+\))/g, "")
    .replace(/\s+/g, " ").trim();
}

function packageId(packageName, id) {
  return packageName ? `${packageName}: ${id}` : id;
}

function retainUnread(failures, lines, parsed, root, headers = parsed) {
  const candidates = [], unread = [];
  for (const [index, { text, packageName }] of lines.entries()) {
    if (!headers.has(index) && (!FAILURE_LINE.test(text) || SUMMARY_LINE.test(text))) continue;
    const line = packageId(packageName, normalizedMessage(text, root));
    candidates.push(line);
    if (!parsed.has(index)) unread.push(line);
  }
  if (candidates.length) diagnosticLines.set(failures, { candidates, unread });
  return failures;
}

function diagnosticFailures(lines, root) {
  const failures = [];
  const parsed = new Set(), headers = new Set();
  for (const [index, { text: line, packageName }] of lines.entries()) {
    const gate = /^([\w-]+):\s+(.+)$/.exec(line);
    const gateLocation = gate && LOCATION.exec(gate[2]);
    const location = gateLocation ?? LOCATION.exec(line);
    if (!location) continue;
    const file = location[1];
    if (!/\.[\w]+$/.test(file)) continue;
    const rest = (gateLocation ? gate[2] : line).slice(location[0].length).replace(/^[:\s]+/, "");
    const code = gateLocation ? [null, gate[1], rest] : CODE.exec(rest);
    if (!code) continue;
    headers.add(index);
    const [symbol, suffix] = code.slice(1);
    let message = suffix.replace(/[━─]+.*$/, "").trim();
    let detailIndex;
    if (!message) {
      for (const [offset, detail] of lines.slice(index + 1, index + 5).entries()) {
        if (detail.packageName !== packageName || LOCATION.test(detail.text)) break;
        const detailMessage = /^[│┃ ]*[✖×!]\s+(.+)$/.exec(detail.text)?.[1];
        if (detailMessage) {
          message = detailMessage;
          detailIndex = index + 1 + offset;
          break;
        }
      }
    }
    if (!message) continue;
    const relative = path.isAbsolute(file) && root ? path.relative(root, file) : file;
    if (path.isAbsolute(relative) || relative.split(path.sep).includes("..")) continue;
    failures.push({ id: packageId(packageName, `${relative} > ${symbol}`), assertion: normalizedMessage(message, root) });
    parsed.add(index);
    if (detailIndex !== undefined) parsed.add(detailIndex);
  }
  const reported = lines.flatMap(({ text }) => {
    const count = /^(?:Found\s+)?(\d+)\s+(?:violations?|errors?)\b/i.exec(text)?.[1];
    return count ? [Number(count)] : [];
  });
  const complete = failures.length <= 96 && reported.every(count => count <= failures.length);
  return retainUnread(complete ? failures : [], lines, parsed, root, headers);
}

/** Read a complete test failure set or the file, rule and message from a check's diagnostics. */
export function laneFailures(output, root) {
  const lines = output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").split(/\r?\n/).map(raw => {
    const match = TURBO_PREFIX.exec(raw);
    const prefix = /^(?:error|fatal|panic|fail(?:ed)?|failure|violation)$/i.test(match?.[1] ?? "") ? null : match;
    const body = raw.slice(prefix?.[0].length ?? 0);
    return { packageName: prefix?.[1], text: body.trim(), raw: body };
  });
  const totals = lines.filter(({ text }) => /^(?:(?:ℹ|#)\s+)?(?:fail \d+|Tests\s+.+\(\d+\))$/.test(text));
  if (totals.length > 1) return retainUnread([], lines, new Set(), root);
  if (!totals.length) return diagnosticFailures(lines, root);
  const collector = testFailureCollector();
  for (const { raw } of lines) collector.add(raw);
  const { failed, truncated, failures } = collector.report();
  if (!failed) return retainUnread([], lines, new Set(), root);
  const reportedPackages = new Set(lines.filter(({ text, packageName }) => packageName && /^(?:TAP version|not ok\b|[✖×]|FAIL\s)/.test(text))
    .map(({ packageName }) => packageName));
  const testPackage = totals[0].packageName ?? (reportedPackages.size === 1 ? [...reportedPackages][0] : undefined);
  if (lines.some(({ text }) => /^TAP version \d+$/.test(text))) {
    const rows = reportedPackages.size > 1 ? [] : tapAssertions(lines.map(({ raw }) => raw), failed, root);
    const parsed = new Set();
    let diagnostic = false;
    for (const [index, { text }] of lines.entries()) {
      if (text === "---") diagnostic = true;
      else if (text === "...") diagnostic = false;
      else if (diagnostic && rows.length) parsed.add(index);
    }
    return retainUnread(rows.map(({ id, assertion }) => ({ id: packageId(testPackage, id), assertion })), lines, parsed, root);
  }
  const named = [];
  const parsed = new Set();
  let test;
  for (const [index, { text: line, packageName }] of lines.entries()) {
    const match = /^FAIL\s+(.+\s>\s.+)$/.exec(line);
    if (match) test = { id: match[1], packageName, index };
    else if (test && test.packageName === packageName && ERROR_LINE.test(line)) {
      named.push({ id: packageId(packageName, test.id), assertion: line });
      parsed.add(test.index);
      parsed.add(index);
      test = undefined;
    }
  }
  const rows = named.length ? named : failures.map(({ test, error }) => ({ id: packageId(testPackage, test), assertion: error }));
  if ((!named.length && (truncated || reportedPackages.size > 1)) || rows.length !== failed || rows.length > 96
    || rows.some(row => !ERROR_LINE.test(row.assertion ?? "") || Buffer.byteLength(row.assertion) > 4096)) {
    return retainUnread([], lines, parsed, root);
  }
  const relative = text => root ? text.replaceAll(root + path.sep, "") : text;
  return retainUnread(rows.map(({ id, assertion }) => ({ id: relative(id), assertion: relative(assertion) })), lines, parsed, root);
}

function firstExcess(branch, main, key) {
  const available = new Map();
  for (const row of main) {
    const identity = key(row);
    available.set(identity, (available.get(identity) ?? 0) + 1);
  }
  return branch.find(row => {
    const identity = key(row);
    const count = available.get(identity) ?? 0;
    if (count === 0) return true;
    available.set(identity, count - 1);
    return false;
  });
}

/** Match every branch occurrence, and report any extra unread failure as unverified. */
export function compareLaneFailures(branch, main) {
  if (branch.length && main.length) {
    const difference = firstExcess(branch, main, ({ id, assertion }) => JSON.stringify([id, assertion]));
    if (difference) return { classification: "session-caused", reason: `${difference.id} does not fail on main with the same assertion or diagnostic and occurrence count: ${difference.assertion}` };
  }
  const unread = firstExcess(diagnosticLines.get(branch)?.unread ?? [], diagnosticLines.get(main)?.candidates ?? [], line => line);
  if (unread) return { classification: "unverified", reason: `Could not read branch failure: ${unread}` };
  if (!branch.length || !main.length) return { classification: "unverified", reason: `Could not read complete failures from ${!branch.length && !main.length ? "both runs" : !branch.length ? "the branch run" : "the captured main run"}` };
  return { classification: "main-preexisting", failures: branch };
}

/** Accept earlier receipts that stored unqualified IDs after the live comparison confirms package and count. */
export function matchesRecordedMainFailures(actual, recorded) {
  return Array.isArray(recorded) && actual.length === recorded.length && actual.every(({ id, assertion }, index) => {
    const previous = recorded[index];
    return previous?.assertion === assertion && (previous.id === id || previous.id === id.replace(/^[\w@./-]+: /, ""));
  });
}

/**
 * The branch failures from `--failures {branch: [{id, assertion}], main: [{id, assertion}]}`, when every one fails on
 * main with the same test id and assertion text; otherwise an error naming the first that does not.
 */
export function sharedMainFailures(input) {
  const valid = (list) => Array.isArray(list) && list.length > 0
    && list.every((item) => item && typeof item.id === "string" && item.id.trim() && typeof item.assertion === "string" && item.assertion.trim());
  if (!valid(input?.branch) || !valid(input?.main)) throw new Error("--failures needs nonempty branch and main lists of {id, assertion}");
  const compared = compareLaneFailures(input.branch, input.main);
  if (compared.classification !== "main-preexisting") throw new Error(compared.reason);
  return compared.failures.map(({ id, assertion }) => ({ id, assertion }));
}

/** Read the log identified by the recorded lane witness. */
export function witnessedLog(recorded) {
  const receipt = JSON.parse(readEvidence(recorded.witness.path, recorded.witness).text);
  return readEvidence(receipt.log.path, receipt.log).text;
}

/** Compares the exact recorded failure IDs and assertions from both lane runs. */
export function verifiedMainFailureEvidence(record) {
  if (!/^[a-f0-9]{40}$/.test(record?.mainSha ?? "")) return false;
  try {
    const compared = sharedMainFailures({ branch: record.failures, main: record.mainFailures });
    if (record.recordedBy === "run") {
      const fromLogs = sharedMainFailures({ branch: laneFailures(witnessedLog(record), record.comparisonRoots?.branch),
        main: laneFailures(witnessedLog(record.mainWitness), record.comparisonRoots?.main) });
      return matchesRecordedMainFailures(fromLogs, compared);
    }
    return compared.length > 0;
  }
  catch { return false; }
}
