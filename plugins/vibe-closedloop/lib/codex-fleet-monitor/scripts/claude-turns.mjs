// A fleet Claude writer (fleet-orchestrator's claude-session.mjs) keeps the same <stateDir>/<name>.json record as a
// Codex writer, with runtime "claude" and its Claude session id as threadId. Its turns live under
// <stateDir>/<name>.claude/: the queued prompts (inbox/), the runner's lock and owner record (run.lock/), and one
// stream-json log per `claude -p` process (turns/<epoch ms>-<turn id>.jsonl) with that process's exit record beside it.
// This module reads them into the thread and turn shape liveness.mjs summarizes, so the watcher, `session last` and
// the turn-end checks read a Claude writer the same way they read a Codex one. It needs no Claude process.
import { existsSync, readdirSync, readFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { processIdentityStatus } from '../../../shared/process-identity.mjs';

export const CLAUDE_RUNTIME = 'claude';
const TURN_LOG = /^(\d{13})-([A-Za-z0-9-]+)\.jsonl$/;

/** The writer's private Claude directory. */
export function claudeDir(stateDir, name) {
  return path.join(stateDir, `${name}.claude`);
}

/** Retain queued briefs, logs and runner evidence beside the archived session record. */
export function archiveClaudeDirectory(stateDir, name, recordFile) {
  const source = claudeDir(stateDir, name);
  if (existsSync(source)) renameSync(source, recordFile.replace(/\.json$/, '.claude'));
}

export function isClaudeState(state) {
  return state?.runtime === CLAUDE_RUNTIME;
}

/** The saved record for `name`, or null when it is missing or unreadable. */
export function readState(stateDir, name) {
  return readJson(path.join(stateDir, `${name}.json`));
}

const ARCHIVED = /^[0-9a-f-]{36}\.json$/;

/**
 * True when `id` is a thread this writer left: the Codex thread a takeover moved it off, the thread a fresh replaced,
 * or the thread of one of its archived records. A `<name>=<id>` watch line still naming one follows the current record.
 */
export function retiredThread(stateDir, name, id, state = readState(stateDir, name), runtime) {
  if (!id || !state || id === state.threadId) return false;
  if (!runtime && (state.takeover?.fromThreadId === id || state.replaces?.threadId === id)) return true;
  let entries;
  try { entries = readdirSync(path.join(stateDir, 'archive')); } catch { return false; }
  return entries.some((entry) => {
    if (!entry.startsWith(`${name}.`) || !ARCHIVED.test(entry.slice(name.length + 1))) return false;
    const saved = readJson(path.join(stateDir, 'archive', entry));
    return saved?.threadId === id && (!runtime || saved.runtime === runtime);
  });
}

/** Each `claude -p` process log, oldest first: `{ id, at, file, exit }`. */
export function turnLogs(stateDir, name) {
  const dir = path.join(claudeDir(stateDir, name), 'turns');
  let names;
  try { names = readdirSync(dir); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return names.filter((entry) => TURN_LOG.test(entry)).sort().map((entry) => {
    const [, at, id] = TURN_LOG.exec(entry);
    return { id, at: Number(at), file: path.join(dir, entry), exit: path.join(dir, entry.replace(/\.jsonl$/, '.exit.json')) };
  });
}

const INBOX_ENTRY = /^(\d{13})-[A-Za-z0-9-]+\.json$/;

export function claudeInbox(stateDir, name) {
  return path.join(claudeDir(stateDir, name), 'inbox');
}

/** The file names of this writer's queued messages, oldest first. */
export function inboxEntries(stateDir, name) {
  try { return readdirSync(claudeInbox(stateDir, name)).filter((entry) => INBOX_ENTRY.test(entry)).sort(); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

/** The messages the writer has not received yet, oldest first: `{ kind, at, text }`. */
export function waitingMessages(stateDir, name) {
  return inboxEntries(stateDir, name).flatMap((entry) => {
    const saved = readJson(path.join(claudeInbox(stateDir, name), entry));
    if (typeof saved?.text !== 'string') return [];
    return [{ kind: saved.kind ?? 'turn', at: saved.at ?? new Date(Number(INBOX_ENTRY.exec(entry)[1])).toISOString(), text: saved.text }];
  });
}

/** The runner that owns this writer's turns: `{ owner, status }`, status `live`, `dead`, `unknown` or `none`. */
export function runnerState(stateDir, name, identityStatus = processIdentityStatus) {
  const owner = readJson(path.join(claudeDir(stateDir, name), 'run.lock', 'owner.json'));
  if (!owner) return { owner: null, status: 'none' };
  return { owner, status: identityStatus(owner.pid, owner.identity) };
}

/** Read the process recorded before a turn received its brief, even when the runner has exited. */
export function activeClaudeProcess(stateDir, name) {
  return readJson(path.join(claudeDir(stateDir, name), 'active-child.json'));
}

/** Refuse a runtime move while either process still owns the previous writer. */
export function claudeWriterBusy(stateDir, name) {
  const child = activeClaudeProcess(stateDir, name);
  return ['live', 'unknown'].includes(runnerState(stateDir, name).status)
    || Boolean(child && processIdentityStatus(child.pid, child.identity) !== 'dead');
}

/** Every parsable stream-json event in a log; a torn last line is skipped. */
export function readEvents(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return []; }
  return text.split('\n').flatMap((line) => {
    if (!line.trim()) return [];
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

/** The text of each assistant message in a log, oldest first. */
export function assistantTexts(events) {
  return events.filter((event) => event?.type === 'assistant').flatMap((event) => {
    const text = (event.message?.content ?? []).filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text).join('\n');
    return text.trim() ? [text] : [];
  });
}

/**
 * One process log as liveness.mjs's turn: `inProgress` while its runner lives (or its identity cannot be read) and it
 * has no exit record, `completed` on a successful final result, `interrupted` when the runner recorded a stop, else
 * `failed` with an error message classifyTurnError reads (a rejected rate limit reads as a usage limit).
 */
export function claudeTurn(log, runner, interrupt) {
  const events = readEvents(log.file);
  const exit = readJson(log.exit);
  const result = events.filter((event) => event?.type === 'result').at(-1);
  const messages = assistantTexts(events);
  const limited = events.some((event) => event?.type === 'rate_limit_event' && event.rate_limit_info?.status === 'rejected');
  let status;
  let error;
  if (exit?.status === 'interrupted' || interrupt?.completedAt && interrupt.turnId === log.id) status = 'interrupted';
  else if (!exit && ['live', 'unknown'].includes(runner)) status = 'inProgress';
  else if (result && result.subtype === 'success' && !result.is_error && (exit?.exitCode ?? 0) === 0) status = 'completed';
  else {
    status = 'failed';
    const reason = limited ? 'Claude usage limit reached'
      : (typeof result?.result === 'string' && result.result.trim()) || result?.subtype
        || (exit ? `claude exited ${exit.exitCode ?? exit.signal ?? 'without a result'}` : 'the runner ended without recording an exit');
    error = { message: reason };
  }
  const text = (typeof result?.result === 'string' && result.result.trim() ? result.result : null) ?? messages.at(-1) ?? null;
  return {
    turn: { id: log.id, status, ...(error ? { error } : {}) },
    progress: String(events.length),
    lastItem: text ? { type: 'agentMessage', text } : null,
    messages,
  };
}

/**
 * The newest turn of a Claude writer as `{ thread, turn, progress, lastItem }`, the shape liveness.mjs's
 * summarize() takes. A writer with no turn yet reads `none`.
 */
export function claudeThreadState(stateDir, name, identityStatus = processIdentityStatus) {
  const logs = turnLogs(stateDir, name);
  const runner = runnerState(stateDir, name, identityStatus).status;
  const queued = runner === 'live' && !logs.length;
  if (!logs.length) {
    return { thread: { status: { type: queued ? 'active' : 'idle' } }, turn: queued ? { id: 'queued', status: 'inProgress' } : null, progress: '-', lastItem: null };
  }
  const newest = claudeTurn(logs.at(-1), runner, readState(stateDir, name)?.interrupt);
  return { thread: { status: { type: newest.turn.status === 'inProgress' ? 'active' : 'idle' } }, ...newest };
}

/** The newest `count` assistant messages across this writer's logs, oldest first, each with its turn. */
export function claudeMessages(stateDir, name, count, identityStatus = processIdentityStatus) {
  const logs = turnLogs(stateDir, name);
  const runner = runnerState(stateDir, name, identityStatus).status;
  const interrupt = readState(stateDir, name)?.interrupt;
  const found = [];
  for (let index = logs.length - 1; index >= 0 && found.length < count; index -= 1) {
    const read = claudeTurn(logs[index], index === logs.length - 1 ? runner : 'dead', interrupt);
    for (let message = read.messages.length - 1; message >= 0 && found.length < count; message -= 1) {
      found.push({ turn: read.turn, item: { type: 'agentMessage', text: read.messages[message] } });
    }
  }
  return found.reverse();
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}
