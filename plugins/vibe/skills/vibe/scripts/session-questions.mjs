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
// that says it holds a merge, a push or the PR.
// Every command prints one JSON object; errors print {"ok":false,"error":...}.

import { captureRulingSkillIds, readMigratedRulingSkillIds } from "../../../lib/fleet-orchestrator/scripts/ruling-skill-ids.mjs";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { nativeSessionTranscript } from "../../../lib/vibe/scripts/native-session-transcript.mjs";
import { writeAtomic } from "../../../lib/vibe/scripts/owned-state.mjs";
import { deferredPolicyAdvisory } from "../../../lib/vibe/scripts/policy-advisory-deferred.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { boundProgramRulings, boundProgramRulingsFile, currentTrackerBody } from "../../handoff/scripts/ruling-evidence.mjs";
import { questionRulings, recordAnswer, rulingNamesScope } from "../../handoff/scripts/rulings-check.mjs";
import { parseRulingRecords, unreadRulings } from "../../../lib/fleet-orchestrator/scripts/ruling-records.mjs";
import { waitsForPerson } from "./question-wait-policy.mjs";
import { sessionPlanEvidencePaths } from "./session-plan.mjs";
import { transcriptLines, transcriptPosition, userReplies } from "../../../hooks/skill-transcript.mjs";

export { waitsForPerson };

const { escalation, isSandboxRefusal } = await vibeCore("lib/vibe/scripts/sandbox-refusal.mjs");
const { readSessionRecord, recordedOperatorName, sessionLiveTicket, writeSessionRecord } = await vibeCore("lib/vibe/scripts/session-record.mjs");
const { commandChat } = await vibeCore("lib/fleet-orchestrator/scripts/chat-binding.mjs");
const { harnessActor } = await vibeCore("lib/vibe/scripts/harness-identity.mjs");

const KEY_PATTERN = /^[a-z0-9]+(?:[-:][a-z0-9]+)*$/;
const MAX_TEXT = 4000;
const ASKS_LEAVE = /\b(?:may|can|shall|should) i\b|\b(?:ok|okay|fine) (?:for me )?to\b|\bpermission\b|\bauthori[sz](?:e|ation)\b|\bapprov(?:e|al)\b|\bgo-?ahead\b/i;
const IN_SCOPE_WORK = /\b(?:tests?|fixtures?|specs?|snapshots?|merge (?:main|the base)|main merge|rebase|push|commit|rerun|re-run|lint|typecheck|fix(?:es)?|repair)\b/i;
const HUMAN_ONLY = /\b(?:flags?|feature flag|switch(?:es)?|toggles?|credentials?|password|token|sign(?:ed)?[ -]?in|log ?in|delete|discard|destroy|drop|force|wording|copy|say|says|label|product|skip|narrow|defer|exclude|descope|obsolete|out of scope)\b/i;
const MAX_DEADLINE_MINUTES = 30;
const HOLDS_PR = /\b(?:hold(?:s|ing)?|block(?:s|ing)?|paus(?:e|es|ing)|park(?:ed|ing)?)\b[^.?!\n]{0,40}\b(?:auto-?merge|merge|pr|pull request|push)\b|\b(?:auto-?merge|merge|pr|pull request|push)\b[^.?!\n]{0,20}\b(?:on hold|held|until you answer|pending your answer)\b/i;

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
export function askQuestion(questions, { key, question, product = false, codeEvidence, fallback, deadlineMinutes, newFact, rulings, ticketRecord, chat, now = new Date().toISOString() }) {
  requireKey(key);
  requireText("--question", question);
  if (asksLeaveForInScopeWork(question)) {
    throw new Error("in-scope work never waits for authorization: repairing tests the change broke, a main merge, a push, a rerun or an in-scope fix goes ahead now and is reported afterwards; only a flag key, a product question, dropping or narrowing scope, a destructive action or a credential waits");
  }
  if (HOLDS_PR.test(question)) {
    throw new Error("a question never holds a pull request: ship what is done, arm auto-merge, put the part that depends on the answer in a follow-up, and ask without holding anything");
  }
  const evidenceMissing = product && !/^\S.*:\d+(?:-\d+)?$/.test(codeEvidence ?? "");
  const existing = questions.find((entry) => entry.key === key);
  if (existing) {
    return { questions, result: { ask: false, ...existing } };
  }
  const waits = waitsForPerson(question);
  const minutes = Number(deadlineMinutes);
  if (!waits && (!fallback?.trim() || !Number.isInteger(minutes) || minutes < 1 || minutes > MAX_DEADLINE_MINUTES)) {
    throw new Error(`a question carries --default <what you do without an answer> and --deadline-minutes <1 to ${MAX_DEADLINE_MINUTES}>; only a flag, copy, destructive, credential or scope-narrowing question waits for the person with no deadline`);
  }
  const deadlineAt = waits ? null : new Date(Date.parse(now) + minutes * 60_000).toISOString();
  const entry = {
    key, question, ...(product ? { product: true, codeEvidence: evidenceMissing ? null : codeEvidence } : {}),
    ...(evidenceMissing ? { codeEvidenceMissing: true } : {}),
    ...(newFact ? { newFact, rulings } : {}), ...(ticketRecord ? { ticketRecord } : {}), ...(chat ? { chat } : {}),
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

/** Keep previously recorded PR decisions when resetting startup questions. */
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

/** Read only the program of this chat or this checkout, and the checkout's recorded ticket. Both delivery paths use these sources. */
export function checkQuestionRulings(question, { chat, cwd, home = os.homedir(), newFact, ticketRecord }) {
  const program = boundProgramRulings(chat, home, cwd);
  const { records: programRulings, unread } = parseRulingRecords(program ?? "", { operator: recordedOperatorName(cwd) });
  const records = [];
  const evidenceGaps = [];
  if (unread.length) evidenceGaps.push(unreadRulings("rulings.md", unread));
  if (cwd && existsSync(cwd)) {
    const cached = sessionPlanEvidencePaths(cwd, home).liveTicket;
    if (existsSync(cached)) records.push(readFileSync(cached, "utf8"));
    else if (!ticketRecord && existsSync(path.join(cwd, ".git")) && sessionLiveTicket(readSessionRecord(cwd) ?? {})) {
      evidenceGaps.push("this session's live ticket evidence is not cached and no --ticket-record was given");
    }
  }
  if (ticketRecord) {
    const snapshot = JSON.parse(readFileSync(ticketRecord, "utf8"));
    const ticket = cwd && existsSync(path.join(cwd, ".git")) && sessionLiveTicket(readSessionRecord(cwd) ?? {});
    const body = currentTrackerBody(snapshot, ticket);
    if (body) records.push(body);
    else evidenceGaps.push("--ticket-record is not the full latest tracker response for the current ticket");
  }
  return { ...questionRulings(question, records, newFact, programRulings), ...(evidenceGaps.length ? { evidenceGaps } : {}) };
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
  const answer = values.answer.trim();
  const { problem, current, program } = rulingReplyEvidence(question, values.ticket, answer, home);
  if (problem) {
    deferredPolicyAdvisory({ code: "RULING_REPLY_UNVERIFIED", worktree: worktree ?? process.cwd(),
      found: `the answer to ${values.key} for ${values.ticket} has no verified operator reply: ${problem}`,
      suggest: `have the operator reply "Question: ${values.key}" with the answer on the next line in the chat that asked it; the answer is kept on the question, not written to rulings.md, and authorizes nothing` });
    if (question && !question.prCi && question.answer !== answer) store(worktree, home, answerQuestion(questions, { key: values.key, answer }).questions);
    return { recorded: false, key: values.key, answer, unverified: problem };
  }
  const pathAuthorization = /^Authorize path: (\S+) (AC-\d+) (`[^`]+`|[^\s]+)$/u.exec(answer);
  const verifiedAuthorization = answer === `Authorize writer: ${values.ticket}` || pathAuthorization?.[1] === values.ticket;
  readMigratedRulingSkillIds(program);
  const result = recordAnswer({ program, date: question.askedAt.slice(0, 10),
    source: `operator message: chat ${question.askedAt.slice(11, 19)} UTC`, question: question.question, answer, verifiedAuthorization });
  const skillIds = values["skill-id"] ?? [];
  try { captureRulingSkillIds(program, result.line, answer, skillIds); }
  catch (error) {
    deferredPolicyAdvisory({ code: "RULING_SKILLS_WRITE", directory: path.dirname(program),
      found: `the ruling was written without its skill IDs (${error.code ?? "write failed"})`,
      suggest: "restore write access and record the same verified answer with its approved skill IDs" });
  }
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

/** Whether the native operator chat that registered `question` holds its keyed reply; the problem when it does not. */
function rulingReplyEvidence(question, ticket, answer, home) {
  const saved = question?.rulingTranscript;
  if (!saved || question.prCi) return { problem: "the question was not registered with its native transcript" };
  let current;
  try { current = rulingTranscript(saved.file); } catch (error) { return { problem: error.message }; }
  if (question.chat !== current.id || saved.runtime !== current.runtime || !rulingNamesScope(question.question, [ticket], { exact: true })) {
    return { problem: "the registered question belongs to a different chat or work item" };
  }
  if (!hasOperatorReply(current, saved.position, question.key, answer)) {
    return { problem: `no operator reply starting "Question: ${question.key}" gives this answer` };
  }
  const program = boundProgramRulingsFile(current.id, home);
  if (!program) return { problem: "the operator chat is not bound to a fleet program" };
  return { current, program };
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
    "skill-id": { type: "string", multiple: true },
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
      const { allowed, rulings, evidenceGaps } = checkQuestionRulings(values.question, { cwd: worktree ?? process.cwd(), home, chat: commandChat(), newFact, ticketRecord });
      if (evidenceGaps) {
        deferredPolicyAdvisory({ code: "QUESTION_TICKET_EVIDENCE_MISSING", worktree: worktree ?? process.cwd(),
          found: `question ${values.key ?? ""} has an incomplete rulings lookup: ${evidenceGaps.join("; ")}`,
          suggest: "refresh the session's live ticket evidence or pass the full tracker response with --ticket-record" });
      }
      if (!allowed) return { ask: false, rulings, reason: "Apply the recorded ruling. Ask only if the question names a specific uncovered new fact." };
      let transcript;
      if (values.transcript) {
        try { transcript = rulingTranscript(values.transcript); }
        catch (error) {
          deferredPolicyAdvisory({ code: "QUESTION_TRANSCRIPT_UNVERIFIED", worktree: worktree ?? process.cwd(),
            found: `question ${values.key ?? ""} is saved without its operator chat transcript: ${error.message}`,
            suggest: "pass the native transcript of the current operator chat; until then its answer can be kept but not recorded as a ruling" });
        }
      }
      const { questions, result } = askQuestion(load(worktree, home), {
        key: values.key, question: values.question, product: values.product, codeEvidence: values["code-evidence"],
        newFact: rulings.length ? newFact : undefined, rulings, ticketRecord, chat: commandChat(),
        fallback: values.default, deadlineMinutes: values["deadline-minutes"],
      });
      if (result.ask) {
        if (transcript) questions.at(-1).rulingTranscript = transcript;
        store(worktree, home, questions);
        if (result.codeEvidenceMissing) {
          deferredPolicyAdvisory({ code: "QUESTION_CODE_EVIDENCE_MISSING", worktree: worktree ?? process.cwd(),
            found: `product question ${values.key} is asked without --code-evidence <file:line>`,
            suggest: "check the code and data model first and cite the file and line in the question" });
        }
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
    process.exitCode = 1;
  }
}
