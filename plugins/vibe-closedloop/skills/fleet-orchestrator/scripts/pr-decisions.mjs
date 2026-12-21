import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { acquireLedgerLock } from "../../../lib/fleet-orchestrator/scripts/helpers.mjs";
import { writeAtomic } from "../../../lib/vibe/scripts/owned-state.mjs";
import { repositoryKey } from "./ticket-units.mjs";

const STORE = "pr-decisions.json";
const LOCK = "pr-decisions.lock";
const DECISION_ID = /^[\w.:-]{1,40}$/;
const PR_NUMBER = /^[1-9]\d*$/;
const LINE_BREAK = /[\r\n]/;
const TERMINAL_STATES = new Set(["MERGED", "CLOSED"]);
const MINUTE_MS = 60_000;

export async function recordDecision(dir, { repo, pr, decisionId, question, recommendation, blocked, writer, now } = {}) {
  const identity = decisionIdentity({ repo, pr, decisionId });
  const fields = {
    question: line(question, "question"),
    recommendation: optionalLine(recommendation, "recommendation"),
    blocked: optionalLine(blocked, "blocked"),
    writer: optionalLine(writer, "writer"),
  };
  const at = isoTime(now);
  return mutateStore(dir, (store) => {
    const previous = store.decisions[identity.key];
    if (previous && previous.question !== fields.question) {
      throw new Error(`decision ${identity.key} already asks "${previous.question}"; record a different question under a new decision ID`);
    }
    const record = {
      ...previous,
      repo: identity.repo,
      pr: identity.pr,
      decisionId: identity.decisionId,
      question: fields.question,
      recommendation: fields.recommendation ?? previous?.recommendation,
      blocked: fields.blocked ?? previous?.blocked,
      writer: fields.writer ?? previous?.writer,
      firstPendingAt: previous?.firstPendingAt ?? at,
      updatedAt: at,
    };
    store.decisions[identity.key] = record;
    return { ...record };
  });
}

export async function answerDecision(dir, { repo, pr, decisionId, answer, source, now } = {}) {
  const identity = decisionIdentity({ repo, pr, decisionId });
  const recorded = { text: line(answer, "answer"), source: line(source, "source"), at: isoTime(now) };
  return mutateStore(dir, (store) => {
    const record = store.decisions[identity.key];
    if (!record) throw new Error(`no recorded decision ${identity.key} to answer`);
    record.answer = recorded;
    return { ...record };
  });
}

export async function closeDecisionsForPr(dir, { repo, pr, state, now } = {}) {
  const pull = pullIdentity({ repo, pr });
  if (!TERMINAL_STATES.has(state)) throw new Error(`state needs one of ${[...TERMINAL_STATES].join(", ")}`);
  const closed = { state, at: isoTime(now) };
  return mutateStore(dir, (store) => Object.entries(store.decisions)
    .filter(([, record]) => record.repo === pull.repo && record.pr === pull.pr && !record.closed)
    .map(([key, record]) => {
      record.closed = closed;
      return key;
    })
    .sort());
}

export function parkedFindings(dir, { now, ageMinutes = 30 } = {}) {
  if (typeof ageMinutes !== "number" || !Number.isFinite(ageMinutes) || ageMinutes < 0) {
    throw new Error("ageMinutes needs a nonnegative number of minutes");
  }
  const at = epoch(now);
  return openDecisions(dir)
    .filter((record) => at - Date.parse(record.firstPendingAt) >= ageMinutes * MINUTE_MS)
    .map((record) => `PARKED-PR ${record.repo}#${record.pr} ${record.decisionId} age=${ageOf(record, at)}m: ${record.question}`);
}

export function renderAttention(dir, { now } = {}) {
  const at = epoch(now);
  const items = openDecisions(dir).flatMap((record) => [
    `- ${record.repo}#${record.pr} ${record.decisionId} (age ${ageOf(record, at)}m): ${record.question}`,
    ...(record.recommendation ? [`  - Recommendation: ${record.recommendation}`] : []),
    ...(record.blocked ? [`  - Blocked: ${record.blocked}`] : []),
  ]);
  return ["# Attention", "", ...items, ""].join("\n");
}

async function mutateStore(dir, mutate) {
  const release = await acquireLedgerLock(dir, { file: LOCK });
  try {
    const store = readStore(dir);
    const result = mutate(store);
    writeAtomic(path.join(dir, STORE), store);
    return result;
  } finally {
    release();
  }
}

function readStore(dir) {
  const file = path.join(dir, STORE);
  if (!existsSync(file)) return { decisions: {} };
  let store;
  try {
    store = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${error.message}`);
  }
  if (!store || typeof store.decisions !== "object" || store.decisions === null || Array.isArray(store.decisions)) {
    throw new Error(`${file} has no decisions object`);
  }
  for (const [key, record] of Object.entries(store.decisions)) {
    if (!Number.isFinite(Date.parse(record?.firstPendingAt))) throw new Error(`${file} decision ${key} has no valid first pending time`);
  }
  return store;
}

function openDecisions(dir) {
  return Object.entries(readStore(dir).decisions)
    .filter(([, record]) => !record.answer && !record.closed)
    .sort(([leftKey, left], [rightKey, right]) =>
      Date.parse(left.firstPendingAt) - Date.parse(right.firstPendingAt) || leftKey.localeCompare(rightKey))
    .map(([, record]) => record);
}

function ageOf(record, at) {
  return Math.floor((at - Date.parse(record.firstPendingAt)) / MINUTE_MS);
}

function pullIdentity({ repo, pr }) {
  const name = repositoryKey(repo);
  if (!name) throw new Error("repo needs an owner/name repository");
  if (!PR_NUMBER.test(String(pr)) || !Number.isSafeInteger(Number(pr))) throw new Error("pr needs a positive pull request number");
  return { repo: name, pr: Number(pr) };
}

function decisionIdentity({ repo, pr, decisionId }) {
  const pull = pullIdentity({ repo, pr });
  if (typeof decisionId !== "string" || !DECISION_ID.test(decisionId)) {
    throw new Error("decisionId needs 1 to 40 letters, digits, dots, colons, dashes or underscores");
  }
  return { ...pull, decisionId, key: `${pull.repo}#${pull.pr}/${decisionId}` };
}

function line(value, name) {
  if (typeof value !== "string" || !value.trim() || LINE_BREAK.test(value)) throw new Error(`${name} needs a nonempty single line`);
  return value.trim();
}

function optionalLine(value, name) {
  return value === undefined ? undefined : line(value, name);
}

function epoch(now) {
  if (now === undefined) return Date.now();
  const ms = now instanceof Date || typeof now === "number" || typeof now === "string" ? new Date(now).getTime() : Number.NaN;
  if (!Number.isFinite(ms)) throw new Error("now needs a valid time");
  return ms;
}

function isoTime(now) {
  return new Date(epoch(now)).toISOString();
}
