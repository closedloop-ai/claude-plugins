import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync } from "node:fs";
import path from "node:path";
import { writeAtomic } from "../../vibe/scripts/owned-state.mjs";
import { redactSecrets } from "../../vibe/scripts/secret-redaction.mjs";
import { policyAdvisory } from "../../vibe/scripts/policy-advisory.mjs";

// Keep the same filename older experiment dispatchers and program records already use.
export const RUN_LEDGER = "experiments.md";
export const RESEARCH_INDEX = "research.md";
const ID = /^[a-z0-9][a-z0-9-]{0,80}$/i;
export const MEASUREMENT_BUDGET = "experiment-budget.json";
export const DEFAULT_MEASUREMENT_BUDGET = Object.freeze({ runs: 8, hours: 4 });
const MEASUREMENT_LOCK = "experiment-budget.lock";
const TICKET = /^[a-z0-9#][\w#.-]{0,80}$/i;
const HOUR_MS = 3_600_000;

/** Keep private host paths and secret-looking values out of the searchable summaries. */
function summary(value) {
  return redactSecrets(String(value ?? "unknown")).replace(/(^|[\s"'=:(])(?:~?\/|[a-z]:[\\])[^\s"'\x60)]+/gi, "$1<local path>")
    .replace(/[\r\n]+/g, " ").slice(0, 1600);
}

/** A checkout's commit, or unknown if the run used a non-repository directory. */
export function runCommit(cwd) {
  try {
    return execFileSync("git", ["-C", cwd, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000 }).trim();
  } catch { return null; }
}

/** Copy explicitly declared regular report files within the run's checkout. */
export function copyRunReports(cwd, files) {
  if (!files.length) return [];
  const root = realpathSync(cwd);
  return files.map(file => {
    try {
      const logical = path.resolve(root, file);
      const target = realpathSync(logical);
      const info = lstatSync(logical);
      if (path.isAbsolute(file) || !target.startsWith(root + path.sep) || !info.isFile() || info.size > 16 * 1024 * 1024) {
        return { file: summary(file), error: "report must be a regular file inside the run checkout and at most 16 MiB" };
      }
      return { file, content: readFileSync(target).toString("base64"), encoding: "base64" };
    } catch (error) { return { file: summary(file), error: error.code ?? "report could not be read" }; }
  });
}

/** Report the usual Node and Python test summaries when available, along with the exit result. */
export function slotResultNumbers(exitCode, output = "") {
  const counts = new Map();
  for (const [, key, count] of output.matchAll(/^(?:#|ℹ) (tests|pass|fail|skipped) (\d+)\r?$/gm)) counts.set(key, count);
  if (!counts.size) {
    for (const [, count, key] of output.matchAll(/\b(\d+) (passed|failed|skipped|errors?)\b/g)) counts.set(key, count);
  }
  return [`exit=${exitCode ?? "unknown"}`, ...Array.from(counts, ([key, count]) => `${key}=${count}`)].join(", ");
}

/** Record a run and its locally readable evidence. Polling the same run ID is idempotent. */
export function recordRun(dir, { id = randomUUID(), kind, date = new Date().toISOString(), commit, role, command, numbers, findings, report, replaceReport = false }) {
  if (!dir || !ID.test(id)) return null;
  const lock = path.join(dir, "evidence", `.${id}.lock`);
  const ledger = path.join(dir, RUN_LEDGER);
  const marker = `<!-- run:${id} -->`;
  let locked = false;
  try {
    mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
    try { mkdirSync(lock, { mode: 0o700 }); locked = true; }
    catch (error) { if (error.code === "EEXIST") return null; throw error; }
    const evidence = `evidence/${id}.json`;
    const row = `- ${[date, kind, commit, role, command, numbers, findings].map(summary).join(" | ")} | [evidence](${evidence}) ${marker}\n`;
    if (replaceReport || !existsSync(path.join(dir, evidence))) {
      writeAtomic(path.join(dir, evidence), report ?? { status: numbers, findings });
    }
    const previous = existsSync(ledger) ? readFileSync(ledger, "utf8") : "";
    if (!previous.includes(marker)) appendFileSync(ledger, `\n${row}`, { mode: 0o600 });
    if (kind === "research") {
      const index = path.join(dir, RESEARCH_INDEX);
      if (!(existsSync(index) && readFileSync(index, "utf8").includes(marker))) {
        appendFileSync(index, `\n- ${summary(date)} | ${summary(findings)} | [evidence](${evidence}) ${marker}\n`, { mode: 0o600 });
      }
    }
    return evidence;
  } catch (error) {
    policyAdvisory({ code: "RUN_LEDGER_UNAVAILABLE", directory: dir, found: `Could not record ${kind} evidence (${error.code ?? "write failed"})`,
      suggest: "restore access to the program ledger and evidence directory, then repeat the status or report command" });
    return null;
  } finally {
    if (locked) { try { rmdirSync(lock); } catch { /* Keep the original run result. */ } }
  }
}

/** Use stable identities for completion receipts that may be replayed. */
export function runIdentity(kind, value) {
  return kind + "-" + createHash("sha256").update(String(value)).digest("hex").slice(0, 24);
}

/** Find local references in handover and ledger text and surface each missing target once. */
export function missingRunFiles(dir, handover) {
  const missing = new Map();
  for (const [file, base] of [[handover, handover && path.dirname(handover)], [path.join(dir, RUN_LEDGER), dir]]) {
    if (!file) continue;
    let text;
    try { text = readFileSync(file, "utf8"); } catch { continue; }
    const references = [
      ...[...text.matchAll(/\]\((<[^>\r\n]+>|[^\s)#]+)(?:#[^)]*)?\)/g)].map(match => match[1].replace(/^<|>$/g, "")),
      ...[...text.matchAll(/^\s*(?:[-*]\s+)?READ\s+([^\r\n]+)$/gm)].map(match => match[1].trim().replace(/^\x60|\x60$/g, "")),
      ...(file === handover ? [
        ...[...text.matchAll(/\x60([^\x60\r\n]+\.(?:md|jsonl?|txt|ya?ml|csv|log))\x60/g)].map(match => match[1]),
        ...[...text.matchAll(/\b(?:read|open|load|see)\s+([\w./-]+\.(?:md|jsonl?|txt|ya?ml|csv|log))\b/gi)].map(match => match[1]),
      ] : []),
    ];
    for (const reference of references) {
      if (/^(?:[a-z][a-z0-9+.-]*:|#|<)/i.test(reference)) continue;
      let target;
      try { target = path.resolve(base, decodeURIComponent(reference.split("#", 1)[0])); }
      catch { continue; }
      try { if (lstatSync(target).isFile() || existsSync(target)) continue; } catch { /* Missing or inaccessible. */ }
      missing.set(target, `WARNING missing ${summary(reference)} (from ${path.basename(file)})`);
    }
  }
  return [...missing.values()];
}

/** Search the same ledger and research index shown on resume. */
export function programRunMatches(dir, query) {
  const keyword = query.toLowerCase();
  return [RUN_LEDGER, RESEARCH_INDEX].flatMap(file => {
    try {
      return readFileSync(path.join(dir, file), "utf8").split(/\r?\n/).flatMap((text, index) =>
        text.toLowerCase().includes(keyword) ? [{ source: file, line: index + 1, text }] : []);
    } catch { return []; }
  });
}

export async function setMeasurementBudget(dir, { runs, hours }) {
  if (!Number.isSafeInteger(runs) || runs < 1 || !Number.isFinite(hours) || hours <= 0) {
    throw new Error("a measurement budget needs a positive whole number of runs and a positive number of hours");
  }
  return withMeasurementState(dir, state => { state.budget = { runs, hours }; return { ...state.budget }; });
}

export async function admitMeasurement(dir, { ticket, attempt, executionId, now = Date.now(), warnAndContinue = false }) {
  measurementSubject(ticket, attempt);
  measurementExecution(executionId);
  measurementTime(now);
  return withMeasurementState(dir, state => {
    const known = owned(state.executions, executionId);
    if (known) {
      if (known.ticket !== ticket || known.attempt !== attempt) throw new Error(`execution ${executionId} already belongs to ${known.ticket} attempt ${known.attempt}`);
      return { admitted: true };
    }
    const limits = measurementLimits(state);
    const attempts = owned(state.tickets, ticket) ?? {};
    const current = owned(attempts, String(attempt));
    let finding = current?.verdict ? `EXPERIMENT-CLOSED ${ticket} attempt=${attempt}` : null;
    for (const [number, record] of sortedAttempts(attempts)) {
      if (finding) break;
      if (record.verdict) continue;
      const use = attemptUse(record, limits, now);
      const starting = warnAndContinue && Number(number) === attempt ? 1 : 0;
      const projected = { ...use, runs: use.runs + reservations(state, ticket, Number(number)) + starting };
      if (record.parked) finding = budgetLine("EXPERIMENT-PARKED", ticket, number, use, limits);
      else if (projected.runs > limits.runs || use.hours > limits.hours) finding = budgetLine("EXPERIMENT-BUDGET", ticket, number, projected, limits);
    }
    if (finding && !warnAndContinue) return { admitted: false, finding };
    state.tickets[ticket] = attempts;
    if (!current) attempts[attempt] = { charged: 0, windowBase: 0, windowStartedAt: null, parked: null, verdict: null, replans: [] };
    state.executions[executionId] = { ticket, attempt, status: "reserved", reservedAt: now, ...(finding ? { finding } : {}) };
    return { admitted: true, ...(finding ? { finding } : {}) };
  });
}

export async function recordMeasurementStart(dir, { executionId, now = Date.now() }) {
  measurementExecution(executionId);
  measurementTime(now);
  return withMeasurementState(dir, state => {
    const execution = owned(state.executions, executionId);
    if (!execution) throw new Error(`execution ${executionId} has no measurement reservation`);
    if (execution.status === "started") return { charged: false };
    const record = state.tickets[execution.ticket][execution.attempt];
    Object.assign(execution, { status: "started", startedAt: now });
    record.charged += 1;
    record.windowStartedAt ??= now;
    return { charged: true };
  });
}

export async function releaseMeasurement(dir, { executionId }) {
  measurementExecution(executionId);
  return withMeasurementState(dir, state => {
    if (owned(state.executions, executionId)?.status !== "reserved") return { released: false };
    delete state.executions[executionId];
    return { released: true };
  });
}

export async function recordVerdict(dir, { ticket, attempt, criterion, outcome, now = Date.now() }) {
  measurementSubject(ticket, attempt);
  measurementText(criterion, "verdict needs the acceptance criterion");
  measurementText(outcome, "verdict needs its outcome");
  measurementTime(now);
  return withMeasurementState(dir, state => {
    const record = measurementAttempt(state, ticket, attempt);
    record.verdict = { criterion, outcome, at: now };
    return { ...record.verdict };
  });
}

export async function recordReplan(dir, { ticket, attempt, decision, tradeoff, now = Date.now() }) {
  measurementSubject(ticket, attempt);
  if (!["park", "continue"].includes(decision)) throw new Error("a re-plan decision is park or continue");
  measurementText(tradeoff, "re-plan needs the tradeoff against the queue");
  measurementTime(now);
  return withMeasurementState(dir, state => {
    const record = measurementAttempt(state, ticket, attempt);
    if (record.verdict) throw new Error(`${ticket} attempt ${attempt} already has a verdict`);
    const use = attemptUse(record, measurementLimits(state), now);
    if (!use.over && !record.parked) throw new Error(`${ticket} attempt ${attempt} has not exceeded its measurement budget`);
    const entry = { decision, tradeoff, at: now, runs: use.runs, hours: use.hours };
    record.replans.push(entry);
    if (decision === "park") record.parked = { tradeoff, at: now };
    else Object.assign(record, { parked: null, windowBase: record.charged, windowStartedAt: null });
    return { ...entry };
  });
}

export function budgetFindings(dir, now = Date.now()) {
  measurementTime(now);
  const state = readMeasurementState(dir);
  const limits = measurementLimits(state);
  return Object.keys(state.tickets).sort().flatMap(ticket => sortedAttempts(state.tickets[ticket]).flatMap(([number, record]) => {
    if (record.verdict || record.parked) return [];
    const use = attemptUse(record, limits, now);
    return use.over ? [budgetLine("EXPERIMENT-BUDGET", ticket, number, use, limits)] : [];
  }));
}

function readMeasurementState(dir) {
  let state;
  try { state = JSON.parse(readFileSync(path.join(dir, MEASUREMENT_BUDGET), "utf8")); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    state = {};
  }
  if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error(`${MEASUREMENT_BUDGET} holds no object`);
  return { budget: state.budget ?? null, tickets: state.tickets ?? {}, executions: state.executions ?? {} };
}

async function withMeasurementState(dir, change) {
  const { acquireLedgerLock } = await import("./helpers.mjs");
  const release = await acquireLedgerLock(dir, { file: MEASUREMENT_LOCK });
  try {
    const state = readMeasurementState(dir);
    const before = JSON.stringify(state);
    const result = change(state);
    if (JSON.stringify(state) !== before) writeAtomic(path.join(dir, MEASUREMENT_BUDGET), state);
    return result;
  } finally { release(); }
}

function owned(map, key) {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

function measurementLimits(state) {
  return state.budget ?? DEFAULT_MEASUREMENT_BUDGET;
}

function measurementAttempt(state, ticket, attempt) {
  const record = owned(owned(state.tickets, ticket) ?? {}, String(attempt));
  if (!record) throw new Error(`${ticket} attempt ${attempt} has no admitted measurement`);
  return record;
}

function sortedAttempts(attempts) {
  return Object.entries(attempts).sort(([a], [b]) => Number(a) - Number(b));
}

function reservations(state, ticket, attempt) {
  return Object.values(state.executions).filter(entry => entry.ticket === ticket && entry.attempt === attempt && entry.status === "reserved").length;
}

function attemptUse(record, limits, now) {
  const runs = record.charged - record.windowBase;
  const hours = record.windowStartedAt === null ? 0 : Math.max(0, now - record.windowStartedAt) / HOUR_MS;
  return { runs, hours, over: runs > limits.runs || hours > limits.hours };
}

function budgetLine(kind, ticket, attempt, use, limits) {
  return `${kind} ${ticket} attempt=${attempt} runs=${use.runs}/${limits.runs} hours=${Math.ceil(use.hours * 100) / 100}/${limits.hours}`;
}

function measurementSubject(ticket, attempt) {
  if (!TICKET.test(ticket ?? "") || !Number.isSafeInteger(attempt) || attempt < 1) {
    throw new Error("a measurement needs a ticket and a positive whole attempt number");
  }
}

function measurementExecution(executionId) {
  if (!ID.test(executionId ?? "")) throw new Error("a measurement needs one execution ID per launch");
}

function measurementText(value, problem) {
  if (typeof value !== "string" || !value.trim() || /[\r\n]/.test(value)) throw new Error(`${problem} on one line`);
}

function measurementTime(now) {
  if (!Number.isFinite(now)) throw new Error("a measurement event needs a valid time");
}
