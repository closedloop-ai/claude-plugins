#!/usr/bin/env node
// Remembers every question the vibe orchestrator asks the person, and the
// answer, so no question is asked twice: not in a later message, not after a
// worker relaunch, and not when the conversation resumes (operator ruling,
// 2026-10-15). In the session that prompted this, the page-wording question
// was repeated in three messages while it waited for one answer.
//
// Usage:
//   session-questions.mjs reset                                   (start of a new session)
//   session-questions.mjs ask    --key <key> --question <text> --default <what you do without an answer> --deadline-minutes <n>
//                                [--product --code-evidence <file:line>] [--worktree <path>] [--ticket-record <tracker.json>] [--new-fact <specific words in question>]
//   session-questions.mjs answer --key <key> --answer <text>   [--worktree <path>]
//   session-questions.mjs record-ruling --key <key> --ticket <id> --answer <verbatim answer> [--worktree <path>]
//     Register that question with ask and the native session file via --transcript before the operator replies.
//   session-questions.mjs list   [--worktree <path>]
//
// With --worktree the questions live on that session's private record. Before
// the session exists they live in ~/.codex/vibe/startup-questions.json, which
// `reset` clears and `vibe-sessions.mjs new` moves onto the new session.
// Plain fleet PR decisions stay with their recorded chat and checkout.
//
// `ask` answers whether to ask: {"ask":true} only for a key never asked. A key
// already asked returns {"ask":false} with its pending question or its answer,
// so the caller uses the answer or keeps waiting, and never repeats it.
// `ask` also refuses a request for permission to do in-scope engineering work
// (repair a test the change broke, merge main, push, rerun a check, fix a
// finding): that work never waits, so the writer does it and reports it. A
// writer once sat idle for an hour "pending authorization" to repair tests.
// Only a flag key, a product question, dropping or narrowing scope, a
// destructive action or a credential waits for the person.
// Every other question carries `--default` and `--deadline-minutes`, and `ask`
// returns `ifNoAnswer`, the line `If no answer by <ISO time>: <default>` that
// ends the message asking it; with no answer by then the writer proceeds on
// the default and says so, and codex-fleet-monitor's recovery pass resumes an
// idle Codex writer with it. Writers' questions once sat unanswered for seven
// hours overnight while their writers waited on stated defaults. The deadline
// is at most 30 minutes, and a question never holds a pull request: the
// writer ships what is done, arms auto-merge and puts the answer-dependent
// part in a follow-up (operator ruling, 2026-10-22), so `ask` refuses one
// that says it holds a merge, a push or the PR. The PR-create hook records
// its required CI decision directly and verifies the user's chat reply.
// Every command prints one JSON object; errors print {"ok":false,"error":...}.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { nativeReplyTranscripts, nativeSessionTranscript } from "../../../lib/vibe/scripts/native-session-transcript.mjs";
import { writeAtomic } from "../../../lib/vibe/scripts/owned-state.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { boundProgramRulings, boundProgramRulingsFile, currentTrackerBody } from "../../handoff/scripts/ruling-evidence.mjs";
import { questionRulings, readOperatorRuling, recordAnswer, rulingNamesScope } from "../../handoff/scripts/rulings-check.mjs";
import { waitsForPerson } from "./question-wait-policy.mjs";
import { sessionPlanEvidencePaths } from "./session-plan.mjs";
import { transcriptLines, transcriptPosition, userReplies, userReplyRecords } from "../../../hooks/skill-transcript.mjs";

export { waitsForPerson };

const { escalation, isSandboxRefusal } = await vibeCore("lib/vibe/scripts/sandbox-refusal.mjs");
const { readSessionRecord, sessionLiveTicket, writeSessionRecord } = await vibeCore("lib/vibe/scripts/session-record.mjs");
const { boundWriterProgram, commandChat } = await vibeCore("lib/fleet-orchestrator/scripts/chat-binding.mjs");
const { harnessActor } = await vibeCore("lib/vibe/scripts/harness-identity.mjs");

const KEY_PATTERN = /^[a-z0-9]+(?:[-:][a-z0-9]+)*$/;
const MAX_TEXT = 4000;
const ASKS_LEAVE = /\b(?:may|can|shall|should) i\b|\b(?:ok|okay|fine) (?:for me )?to\b|\bpermission\b|\bauthori[sz](?:e|ation)\b|\bapprov(?:e|al)\b|\bgo-?ahead\b/i;
const IN_SCOPE_WORK = /\b(?:tests?|fixtures?|specs?|snapshots?|merge (?:main|the base)|main merge|rebase|push|commit|rerun|re-run|lint|typecheck|fix(?:es)?|repair)\b/i;
const HUMAN_ONLY = /\b(?:flags?|feature flag|switch(?:es)?|toggles?|credentials?|password|token|sign(?:ed)?[ -]?in|log ?in|delete|discard|destroy|drop|force|wording|copy|say|says|label|product|skip|narrow|defer|exclude|descope|obsolete|out of scope)\b/i;
const MAX_DEADLINE_MINUTES = 30;
const HOLDS_PR = /\b(?:hold(?:s|ing)?|block(?:s|ing)?|paus(?:e|es|ing)|park(?:ed|ing)?)\b[^.?!\n]{0,40}\b(?:auto-?merge|merge|pr|pull request|push)\b|\b(?:auto-?merge|merge|pr|pull request|push)\b[^.?!\n]{0,20}\b(?:on hold|held|until you answer|pending your answer)\b/i;
const PR_CI_QUESTION = "Should I run the missing checks or open the pull request without these results?";

/** In-scope engineering work asked as permission; it never waits for the person. */
export function asksLeaveForInScopeWork(question) {
  return ASKS_LEAVE.test(question) && IN_SCOPE_WORK.test(question) && !HUMAN_ONLY.test(question);
}

/** The line that ends a question message: what happens, and when, if nobody answers. */
export function ifNoAnswerLine(deadlineAt, fallback) {
  return `If no answer by ${deadlineAt}: ${fallback}`;
}

/** Where questions asked before the session exists are kept. */
export function startupFile(home = os.homedir()) {
  return path.join(home, ".codex", "vibe", "startup-questions.json");
}

/** Records a question once; a repeated key returns the existing entry instead. */
export function askQuestion(questions, { key, question, product = false, codeEvidence, fallback, deadlineMinutes, newFact, rulings, ticketRecord, chat, prCi, now = new Date().toISOString() }) {
  requireKey(key);
  requireText("--question", question);
  if (asksLeaveForInScopeWork(question)) {
    throw new Error("in-scope work never waits for authorization: repairing tests the change broke, a main merge, a push, a rerun or an in-scope fix goes ahead now and is reported afterwards; only a flag key, a product question, dropping or narrowing scope, a destructive action or a credential waits");
  }
  if (HOLDS_PR.test(question)) {
    throw new Error("a question never holds a pull request: ship what is done, arm auto-merge, put the part that depends on the answer in a follow-up, and ask without holding anything");
  }
  if (product && !/^\S.*:\d+(?:-\d+)?$/.test(codeEvidence ?? "")) {
    throw new Error("a product question needs --code-evidence <file:line> proving the code and data model were checked first");
  }
  const existing = questions.find((entry) => entry.key === key);
  if (existing) {
    return { questions, result: { ask: false, ...existing } };
  }
  const waits = Boolean(prCi) || waitsForPerson(question);
  const minutes = Number(deadlineMinutes);
  if (!waits && (!fallback?.trim() || !Number.isInteger(minutes) || minutes < 1 || minutes > MAX_DEADLINE_MINUTES)) {
    throw new Error(`a question carries --default <what you do without an answer> and --deadline-minutes <1 to ${MAX_DEADLINE_MINUTES}>; only a flag, copy, destructive, credential or scope-narrowing question waits for the person with no deadline`);
  }
  const deadlineAt = waits ? null : new Date(Date.parse(now) + minutes * 60_000).toISOString();
  const entry = {
    key, question, ...(product ? { product: true, codeEvidence } : {}),
    ...(newFact ? { newFact, rulings } : {}), ...(ticketRecord ? { ticketRecord } : {}), ...(chat ? { chat } : {}), ...(prCi ? { prCi } : {}),
    ...(waits ? { waitsForPerson: true } : { default: fallback.trim(), deadlineAt, ifNoAnswer: ifNoAnswerLine(deadlineAt, fallback.trim()) }),
    askedAt: now, answer: null, answeredAt: null,
  };
  return { questions: [...questions, entry], result: { ask: true, ...entry } };
}

/** Saves the person's answer to a question that was asked. */
export function answerQuestion(questions, { key, answer, now = new Date().toISOString() }) {
  requireKey(key);
  requireText("--answer", answer);
  const existing = questions.find((entry) => entry.key === key);
  if (!existing) {
    throw new Error(`No question was recorded under ${key}; record it with ask first.`);
  }
  const updated = { ...existing, answer, answeredAt: now };
  return { questions: questions.map((entry) => (entry.key === key ? updated : entry)), result: updated };
}

/** A program ruling may locate a native user reply. Its quote alone carries no authority. */
function programCiSources(bound, replies) {
  const sources = new Map([bound.chat, bound.writer].map(chat => [chat, new Set(replies)]));
  let rules;
  try { rules = readFileSync(path.join(bound.dir, "rulings.md"), "utf8"); }
  catch { return sources; }
  for (const line of rules.split(/\r?\n/)) {
    const locator = /\(operator message:\s*(chat\s+([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}))\s*\):/i.exec(line);
    const chat = locator?.[2];
    if (!chat) continue;
    const { ruling } = readOperatorRuling(line.replace(locator[1], "chat"));
    if (!ruling || !replies.includes(ruling.quote)) continue;
    if (!sources.has(chat)) sources.set(chat, new Set());
    sources.get(chat).add(ruling.quote);
  }
  return sources;
}

/** Compare the current chat's recorded reply with verified replies from the bound program. */
function programCiReply(bound, existing, replies, home, latest) {
  const before = Date.parse(existing.askedAt);
  if (!bound || !Number.isFinite(before)) return latest?.text ?? null;
  for (const [chat, choices] of programCiSources(bound, replies)) {
    for (const { file, runtime } of nativeReplyTranscripts({ home, env: {}, chat, notBefore: before - 2000 })) {
      for (const record of userReplyRecords(file, undefined, chat, runtime, { interactiveOnly: true })) {
        const when = Date.parse(record.timestamp);
        if (!(when > before) || !choices.has(record.text)) continue;
        const last = Date.parse(latest?.timestamp);
        // Prefer running checks when differently worded decisions share a timestamp.
        if (!Number.isFinite(last) || when > last || when === last && record.text === replies[0]) latest = record;
      }
    }
  }
  return latest?.text ?? null;
}

/** Record a PR's required decision with the usual question ledger and verify it against a native user reply. */
export function prCiDecision({ worktree, head, lanes, chat, transcript, runtime, localLimitation, home = os.homedir() }) {
  const root = realpathSync(worktree);
  const scope = lanes.map(({ kind, name, command }) => ({
    kind, name, fingerprint: createHash("sha256").update(command).digest("hex"),
  }));
  const keyFor = (checks, actor = chat) => "pr-ci:" + createHash("sha256").update(JSON.stringify([actor, root, head, checks])).digest("hex").slice(0, 20);
  const choiceText = (key) => ({
    run: `Run the missing checks ${key.slice("pr-ci:".length)}`,
    open: `Open without these results ${key.slice("pr-ci:".length)}`,
  });
  const copy = ({ run, open }) => [
    "This pull request is missing results for the following checks:",
    "",
    ...lanes.map((lane) => {
      const limitation = localLimitation(lane);
      return `- ${lane.name}${limitation ? ` (can’t run on this machine, ${limitation})` : ""}`;
    }),
    "",
    PR_CI_QUESTION,
    `Reply with “${run}” or “${open}”.`,
  ].join("\n");
  const position = transcriptPosition(transcript);
  const key = keyFor(scope);
  if (!chat) return { choice: null, transcriptUnavailable: true };
  const bound = boundWriterProgram(root, chat, { ...process.env, HOME: home });
  // Plain fleet worktrees use the existing startup record, scoped by chat and worktree in the key.
  const owner = readSessionRecord(worktree) ? worktree : null;
  const questions = load(owner, home);
  const [device, inode, length] = (position ?? "").split("-");
  const localPosition = (entry) => {
    const [savedDevice, savedInode, start] = /^(\d+)-(\d+)-(\d+)$/.exec(entry.prCi?.position ?? "")?.slice(1) ?? [];
    return entry.chat === chat && savedDevice === device && savedInode === inode && Number(start) <= Number(length);
  };
  const existing = questions.findLast((entry) => {
    const saved = entry.prCi;
    if (saved?.head !== head || !Array.isArray(saved.lanes) || entry.key !== keyFor(saved.lanes, entry.chat)) return false;
    if (!localPosition(entry) && (!bound || ![bound.chat, bound.writer].includes(entry.chat))) return false;
    // Passing a check after asking does not invalidate the decision for the others.
    return scope.every(({ kind, name, fingerprint }) => saved.lanes.some((lane) =>
      lane.kind === kind && lane.name === name && lane.fingerprint === fingerprint));
  });
  if (!existing) {
    if (!position) return { choice: null, transcriptUnavailable: true };
    const result = askQuestion(questions.filter((entry) => entry.key !== key), {
      key, question: PR_CI_QUESTION, chat, prCi: { head, lanes: scope, position },
    });
    const question = copy(choiceText(key));
    store(owner, home, result.questions);
    return { choice: null, question };
  }
  const { run, open } = choiceText(existing.key);
  let latest;
  if (localPosition(existing)) {
    for (const record of userReplyRecords(transcript, existing.prCi.position, chat, runtime)) {
      if (record.text === run || record.text === open) latest = record;
    }
  }
  const answer = programCiReply(bound, existing, [run, open], home, latest);
  if (!answer) return { choice: null };
  if (existing.answer !== answer || !existing.prCi.confirmedInTranscript) {
    const updated = answerQuestion(questions, { key: existing.key, answer });
    updated.result.prCi = { ...existing.prCi, confirmedInTranscript: true };
    store(owner, home, updated.questions);
  }
  return { choice: answer === open ? "open" : "run" };
}

/** Moves startup questions onto a new session record and clears the startup file. */
export function adoptStartupQuestions(worktree, home = os.homedir()) {
  const saved = readStartup(home);
  const startup = saved.filter((entry) => !entry.prCi);
  if (!startup.length) {
    return [];
  }
  const record = readSessionRecord(worktree);
  if (!record) {
    throw new Error(`No vibe session record in ${worktree}.`);
  }
  const merged = [...(record.questions ?? [])];
  for (const entry of startup) {
    if (!merged.some((item) => item.key === entry.key)) {
      merged.push(entry);
    }
  }
  writeSessionRecord(worktree, { ...record, questions: merged });
  clearStartupQuestions(home, saved);
  return merged;
}

function readStartup(home) {
  const file = startupFile(home);
  if (!existsSync(file)) {
    return [];
  }
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  return Array.isArray(parsed?.questions) ? parsed.questions : [];
}

function writeStartup(home, questions) {
  const file = startupFile(home);
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ questions }, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}

/** Startup resets and adoption leave other chats' head-bound PR decisions available. */
function clearStartupQuestions(home, questions) {
  const decisions = questions.filter((entry) => entry.prCi);
  if (decisions.length) writeStartup(home, decisions);
  else rmSync(startupFile(home), { force: true });
}

function load(worktree, home) {
  if (!worktree) {
    return readStartup(home);
  }
  const record = readSessionRecord(worktree);
  if (!record) {
    throw new Error(`No vibe session record in ${worktree}.`);
  }
  return record.questions ?? [];
}

function store(worktree, home, questions) {
  if (!worktree) {
    writeStartup(home, questions);
    return;
  }
  writeSessionRecord(worktree, { ...readSessionRecord(worktree), questions });
}

function requireKey(key) {
  if (!key || !KEY_PATTERN.test(key) || key.length > 80) {
    throw new Error("--key must be lowercase words joined by hyphens or colons, such as page-wording or sample-data.");
  }
}

function requireText(name, text) {
  if (!text || !text.trim() || text.length > MAX_TEXT) {
    throw new Error(`${name} is required and must be at most ${MAX_TEXT} characters.`);
  }
}

/** Read only this chat's program and this checkout's recorded ticket. Both delivery paths use these sources. */
export function checkQuestionRulings(question, { chat, cwd, home = os.homedir(), newFact, ticketRecord }) {
  const program = boundProgramRulings(chat, home);
  const records = program ? [program] : [];
  if (cwd && existsSync(cwd)) {
    const cached = sessionPlanEvidencePaths(cwd, home).liveTicket;
    if (existsSync(cached)) records.push(readFileSync(cached, "utf8"));
    else if (!ticketRecord && existsSync(path.join(cwd, ".git")) && sessionLiveTicket(readSessionRecord(cwd) ?? {})) {
      throw new Error("Refresh this session's live ticket evidence or supply its full tracker response with --ticket-record before asking.");
    }
  }
  if (ticketRecord) {
    const snapshot = JSON.parse(readFileSync(ticketRecord, "utf8"));
    const ticket = cwd && existsSync(path.join(cwd, ".git")) && sessionLiveTicket(readSessionRecord(cwd) ?? {});
    const body = currentTrackerBody(snapshot, ticket);
    if (!body) {
      throw new Error("--ticket-record requires the full latest tracker response for the current ticket.");
    }
    records.push(body);
  }
  return questionRulings(question, records, newFact);
}

/**
 * Bind a transcript to its own native store and the current question chat. Capturing its append
 * position at registration excludes assistant text, earlier operator messages, and copies.
 */
function rulingTranscript(file, actor = harnessActor()) {
  if (!actor) throw new Error("Record the question in the operator chat so its reply can be verified.");
  const source = nativeSessionTranscript(file, actor);
  if (!source) throw new Error("Use the native transcript of the current operator chat under the account home.");
  let index = 0;
  for (const line of transcriptLines(source)) {
    if (++index > 64) break;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const id = actor.runtime === "codex" ? (row.type === "session_meta" && row.payload?.id) : row.sessionId;
    if (id && id !== actor.id) break;
    if (id === actor.id) {
      const position = transcriptPosition(source);
      if (position) return { ...actor, file: source, position };
      break;
    }
  }
  throw new Error("The native transcript does not identify this operator chat.");
}

/** Append a ruling only when the operator actually wrote the quoted answer after that question was registered. */
function recordQuestionRuling(values, worktree, home) {
  requireKey(values.key);
  requireText("--answer", values.answer);
  if (!/^(?:[A-Z][A-Z0-9]*-\d+|#\d+)$/u.test(values.ticket ?? "")) {
    throw new Error("Name the work item this operator answer covers.");
  }
  const questions = load(worktree, home);
  const question = questions.find(entry => entry.key === values.key);
  const saved = question?.rulingTranscript;
  if (!saved || question.prCi) throw new Error("Register the operator question with its native transcript first.");
  const current = rulingTranscript(saved.file);
  if (question.chat !== current.id || saved.runtime !== current.runtime ||
      !rulingNamesScope(question.question, [values.ticket], { exact: true })) {
    throw new Error("The registered question belongs to a different chat or work item.");
  }
  const answer = values.answer.trim();
  if (!hasOperatorReply(current, saved.position, question.key, answer)) {
    throw new Error(`No operator reply identifies this question. The native reply must start with "Question: ${question.key}" and give the answer on the next line.`);
  }
  const program = boundProgramRulingsFile(current.id, home);
  if (!program) throw new Error("The operator chat must be bound to the fleet program whose rulings are recorded.");
  const pathAuthorization = /^Authorize path: (\S+) (AC-\d+) (`[^`]+`|[^\s]+)$/u.exec(answer);
  const verifiedAuthorization = answer === `Authorize writer: ${values.ticket}` || pathAuthorization?.[1] === values.ticket;
  const result = recordAnswer({ program, date: question.askedAt.slice(0, 10),
    source: `operator message: chat ${question.askedAt.slice(11, 19)} UTC`, question: question.question, answer, verifiedAuthorization });
  if (question.answer !== answer) store(worktree, home, answerQuestion(questions, { key: values.key, answer }).questions);
  if (verifiedAuthorization && pathAuthorization) {
    const [, ticket, criterion, quoted] = pathAuthorization;
    const candidate = quoted.replace(/^`|`$/g, "");
    writeAtomic(pathReceipt(program, ticket, criterion, candidate), {
      key: question.key, question: question.question, askedAt: question.askedAt, ticket, criterion, candidate, answer,
      worktree: worktree ? realpathSync(worktree) : null, chat: current.id, runtime: current.runtime,
      file: current.file, position: saved.position,
    });
  }
  return result;
}

function hasOperatorReply(transcript, position, key, answer) {
  for (const reply of userReplies(transcript.file, position, transcript.id, transcript.runtime)) {
    if (reply.replaceAll("\r\n", "\n") === `Question: ${key}\n${answer.replaceAll("\r\n", "\n")}`) return true;
  }
  return false;
}

function pathReceipt(program, ticket, criterion, file) {
  const key = createHash("sha256").update(JSON.stringify([ticket, criterion, file])).digest("hex");
  return path.join(path.dirname(program), "verified-path-rulings", `${key}.json`);
}

/** Recheck a protected-path ruling against the CLI's registered question and the native reply. */
export function verifiedPathRuling(worktree, program, ticket, criterion, file, read, home = os.homedir()) {
  const receipt = JSON.parse(read(pathReceipt(program, ticket, criterion, file)));
  if (receipt.ticket !== ticket || receipt.criterion !== criterion || receipt.candidate !== file ||
    ![`Authorize path: ${ticket} ${criterion} ${file}`, `Authorize path: ${ticket} ${criterion} \`${file}\``].includes(receipt.answer) ||
    (receipt.worktree !== null && receipt.worktree !== realpathSync(worktree)) ||
    !["codex", "claude"].includes(receipt.runtime) || commandChatForRuling(receipt.chat, home, worktree) !== program) return null;
  const question = load(receipt.worktree, home).find(entry => entry.key === receipt.key);
  const saved = question?.rulingTranscript;
  if (!saved || question.chat !== receipt.chat || question.question !== receipt.question || question.askedAt !== receipt.askedAt ||
    question.answer !== receipt.answer || saved.runtime !== receipt.runtime || saved.file !== receipt.file ||
    saved.position !== receipt.position || !rulingNamesScope(question.question, [ticket], { exact: true })) return null;
  const transcript = rulingTranscript(receipt.file, { id: receipt.chat, runtime: receipt.runtime });
  if (!hasOperatorReply(transcript, receipt.position, receipt.key, receipt.answer)) return null;
  return { date: receipt.askedAt.slice(0, 10), channel: "operator message", source: `chat ${receipt.askedAt.slice(11, 19)} UTC` };
}

function commandChatForRuling(chat, home, worktree) {
  if (typeof chat !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(chat)) return null;
  return boundProgramRulingsFile(chat, home, worktree);
}

function run(argv, home = os.homedir()) {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      worktree: { type: "string" },
      key: { type: "string" },
      question: { type: "string" },
      answer: { type: "string" },
      ticket: { type: "string" },
      transcript: { type: "string" },
      product: { type: "boolean" },
      "code-evidence": { type: "string" },
      "new-fact": { type: "string" },
      "ticket-record": { type: "string" },
      default: { type: "string" },
      "deadline-minutes": { type: "string" },
    },
  });
  const worktree = values.worktree;
  switch (positionals[0]) {
    case "reset":
      if (worktree) {
        throw new Error("reset clears only the questions kept before a session exists; it takes no --worktree.");
      }
      clearStartupQuestions(home, readStartup(home));
      return { questions: [] };
    case "ask": {
      requireText("--question", values.question);
      const newFact = values["new-fact"]?.trim();
      const ticketRecord = values["ticket-record"] && path.resolve(values["ticket-record"]);
      const { allowed, rulings } = checkQuestionRulings(values.question, { cwd: worktree ?? process.cwd(), home, chat: commandChat(), newFact, ticketRecord });
      if (!allowed) return { ask: false, rulings, reason: "Apply the recorded ruling. Ask only if the question names a specific uncovered new fact." };
      const transcript = values.transcript && rulingTranscript(values.transcript);
      const { questions, result } = askQuestion(load(worktree, home), {
        key: values.key, question: values.question, product: values.product, codeEvidence: values["code-evidence"],
        newFact: rulings.length ? newFact : undefined, rulings, ticketRecord, chat: commandChat(),
        fallback: values.default, deadlineMinutes: values["deadline-minutes"],
      });
      if (result.ask) {
        if (transcript) questions.at(-1).rulingTranscript = transcript;
        store(worktree, home, questions);
      }
      return result;
    }
    case "answer": {
      const saved = load(worktree, home);
      if (saved.some((entry) => entry.key === values.key && entry.prCi)) throw new Error("The new-PR decision is recorded from the user's chat reply.");
      const { questions, result } = answerQuestion(saved, { key: values.key, answer: values.answer });
      store(worktree, home, questions);
      return result;
    }
    case "record-ruling":
      return recordQuestionRuling(values, worktree, home);
    case "list":
      return { questions: load(worktree, home) };
    default:
      throw new Error("Unknown command. Use one of: reset, ask, answer, record-ruling, list.");
  }
}

export const ESCALATION_JUSTIFICATION = "Save the questions for this vibe session";

if (isEntryPoint(import.meta.url)) {
  try {
    process.stdout.write(`${JSON.stringify({ ok: true, ...run(process.argv.slice(2)) })}\n`);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, ...(isSandboxRefusal(error) ? escalation(error, ESCALATION_JUSTIFICATION)
      : { error: error instanceof Error ? error.message : String(error) }) })}\n`);
    process.exit(1);
  }
}
