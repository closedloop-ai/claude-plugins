#!/usr/bin/env node
// Usage (fleet.sh runs it for `session ... --runtime claude`, on this machine or REMOTE_HOST):
//   node claude-session.mjs turn  <stateDir> <name> --prompt-file <file> [--cwd <dir>] [--ticket <slug>] [--model <m>] [--effort <e>]
//                                  [--permission-mode <mode>] [--allowed-tools <a,b>]
//   node claude-session.mjs steer <stateDir> <name> --prompt-file <file>
//   node claude-session.mjs last  <stateDir> <name> [--count <n>]
//   node claude-session.mjs interrupt <stateDir> <name> --incident <id> --reason <operator-authorized reason>
//   node claude-session.mjs end   <stateDir> <name> --reason stopped|merged
//   node claude-session.mjs fresh <stateDir> <name> --prompt-file <file> [--ticket <slug>] [--permission-mode <mode>] [--allowed-tools <a,b>]
//   node claude-session.mjs verified-plugin-root [<root>]
// A headless Claude Code writer with codex-session.mjs's commands, record and fleet options. Its record is the same
// <stateDir>/<name>.json, with runtime "claude" and its Claude session id as threadId, so the remote marker, launch
// evidence, board row and watcher read it like a Codex writer's (claude-turns.mjs reads its turns).
// `claude -p` cannot take input into a running turn, so each brief is queued in <stateDir>/<name>.claude/inbox and a
// detached runner (`run`, started by the command) delivers the queue one `claude -p` process at a time:
// `--session-id` for the first, `--resume` after. A steer, or a turn sent while one runs, reaches the writer when the
// running turn ends; a steer to an idle writer starts its next turn. The command returns once a runner holds the queue.
// A turn or fresh on a Codex writer's record is a takeover in place: same name, worktree and ticket, the Codex record
// archived under <stateDir>/archive, and the brief is the takeover preamble plus the Codex writer's saved first brief.
// A missing check, an unreadable old record or a brief that breaks a fleet rule is a warning (stderr and the record's
// `warnings`), never a refusal: the turn goes ahead.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path, { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { activeClaudeProcess, archiveClaudeDirectory, claudeDir, claudeInbox, claudeMessages, claudeThreadState, claudeWriterBusy, CLAUDE_RUNTIME, inboxEntries, isClaudeState, readEvents, runnerState, turnLogs, waitingMessages } from '../../../lib/codex-fleet-monitor/scripts/claude-turns.mjs';
import { control, DONE_CLAIMS, fleetBrief, laneListLine, loadState, ORCHESTRATOR_PROVENANCE, parseCli, readAppendedFleetClaim, REVERIFY, saveState, settleFleetClaim, verifiedFleetClaim } from './codex-session.mjs';
import { requireWorkerStop } from './incident.mjs';
import { recordFleetPid } from '../../../hooks/kill-guard.mjs';
import { endProcesses, pendingRecordedProcess } from '../../../lib/fleet-orchestrator/scripts/helpers.mjs';
import { archiveEndedWorker, assertWorkerNotLive, endRecord, workerThreadName } from '../../codex-fleet-monitor/scripts/thread-sidebar.mjs';
import { briefProviderProblem, briefWithProviderLine, threadCwd } from './writer-launch.mjs';
import { findCli, listPlugins, MARKETPLACE, OWN_PLUGIN } from '../../vibe/scripts/plugin-cli.mjs';
import { followSessionWork } from '../../vibe/scripts/vibe-session-worktrees.mjs';
import { vibeCore } from '../../../shared/vibe-core.mjs';
import { isEntryPoint } from '../../../shared/plugin-roots.mjs';

const { connectViaProxy, daemonSocket, summarize } = await vibeCore('lib/codex-fleet-monitor/scripts/liveness.mjs');
const { providerDataOr, sessionBinding, useLeadBinding } = await vibeCore('lib/vibe/scripts/provider.mjs');
const { mcpToolAliases } = await vibeCore('lib/handoff/scripts/mcp-tool-names.mjs');
const { writeAtomic } = await vibeCore('lib/vibe/scripts/owned-state.mjs');
const { readProcessIdentity } = await vibeCore('shared/process-identity.mjs');

const SELF = fileURLToPath(import.meta.url);
/** The persistent vibe writer's own tools (agents/vibe-change-worker.md), which claude-worker.ts also grants. */
export const DEFAULT_ALLOWED_TOOLS = Object.freeze(['Read', 'Write', 'Edit', 'Grep', 'Glob', 'Bash', 'Skill', 'SendMessage', 'Agent', 'ToolSearch', 'TodoWrite']);
/** A headless writer's messages are read, and answered, only when its turn ends. */
export const ASK_BY_ENDING_TURN = 'When you need an answer from the orchestrator, end your turn with the question as your last message: it reads your messages only when a turn ends, and its answer reaches you as your next turn.';
const PERMISSION_MODE = /^[A-Za-z]{1,32}$/;
const TOOL = /^[A-Za-z0-9_:*().-]+$/;
const RUNNER_WAIT_MS = 10_000;
const UNOWNED_LOCK_GRACE_MS = 60_000;
const WARNINGS_KEPT = 20;

import { runCommit } from "../../../lib/fleet-orchestrator/scripts/run-ledger.mjs";
import { prepareExperimentBrief, experimentBriefProblem, recordExperimentDispatch } from "../../../lib/fleet-orchestrator/scripts/experiment-brief.mjs";

/** codex-session.mjs's options plus the Claude permission options; interrupt and reload are App Server commands. */
export function parseClaudeCli(argv) {
  const rest = [];
  const extra = {};
  for (let index = 0; index < argv.length; index += 1) {
    const match = /^--(permission-mode|allowed-tools)(?:=(.*))?$/.exec(argv[index]);
    if (!match) { rest.push(argv[index]); continue; }
    const value = match[2] ?? argv[++index];
    if (value === undefined || value === '') throw new Error(`--${match[1]} needs a value`);
    extra[match[1]] = value;
  }
  const options = parseCli(rest, { claude: true });
  if (options.command === 'reload') {
    throw new Error('reload drives the Codex App Server; use session end --runtime claude --reason stopped, then session fresh --runtime claude --prompt-file <file>');
  }
  if (Object.keys(extra).length && !['turn', 'fresh'].includes(options.command)) throw new Error('--permission-mode and --allowed-tools apply to turn and fresh only');
  const permissionMode = extra['permission-mode'];
  if (permissionMode !== undefined && !PERMISSION_MODE.test(permissionMode)) throw new Error('--permission-mode must be a mode name such as default');
  const allowedTools = extra['allowed-tools']?.split(',').map((tool) => tool.trim()).filter(Boolean);
  if (allowedTools && (!allowedTools.length || allowedTools.some((tool) => !TOOL.test(tool)))) throw new Error('--allowed-tools takes comma-separated Claude Code tool names');
  return { ...options, ...(permissionMode ? { permissionMode } : {}), ...(allowedTools ? { allowedTools } : {}) };
}

/** The Claude Code CLI: CLAUDE_BIN, then PATH and its usual install places. */
export function claudeBin(env = process.env) {
  return env.CLAUDE_BIN || findCli('claude', env) || 'claude';
}

/** This vibe's root as Claude Code installed it; a requested root is a hint that must match. */
export function verifiedClaudePluginRoot(requested, { list = () => listPlugins(claudeBin(), { retryTimeout: true }) } = {}) {
  const id = `${OWN_PLUGIN}@${MARKETPLACE}`;
  const rows = JSON.parse(list());
  const roots = [...new Set((Array.isArray(rows) ? rows : []).filter((row) => row?.id === id && row.enabled !== false
    && typeof row.installPath === 'string' && existsSync(row.installPath)).map((row) => realpathSync(row.installPath)))];
  if (roots.length !== 1) throw new Error(`cannot establish one verified Claude Code installation of ${id}`);
  if (requested && (!existsSync(requested) || realpathSync(requested) !== roots[0])) throw new Error('--plugin-root differs from the verified installed root');
  return roots[0];
}

/**
 * The bound provider's read-only MCP tools, which a headless writer could otherwise never be asked to approve: each
 * graph operation (`data.graph.operations`) and tracker read (`data.tickets.readOperations`) on its section's
 * `server`, each read from the provider bound for that capability, in the underscore and hyphen spellings a server
 * may use. Tracker writes are never listed.
 */
export function providerReadTools(binding) {
  const tools = (capability, key) => {
    const server = providerDataOr(binding, capability, 'server', null);
    const operations = providerDataOr(binding, capability, key, null);
    if (typeof server !== 'string' || !Array.isArray(operations)) return [];
    return operations.flatMap((operation) => mcpToolAliases(`mcp__${server}__${operation}`).filter((name) => name.startsWith(`mcp__${server}__`)));
  };
  return [...new Set([...tools('graph', 'operations'), ...tools('tickets', 'readOperations')])].filter((name) => TOOL.test(name));
}

/** The arguments of one `claude -p` process for this writer; the brief goes on stdin. */
export function claudeArgs(state, name, resume) {
  return ['-p', '--verbose', '--output-format', 'stream-json',
    resume ? '--resume' : '--session-id', state.threadId,
    '--name', workerThreadName(name, state.ticket),
    '--permission-mode', state.permissionMode ?? 'default',
    '--allowedTools', [...(state.allowedTools ?? DEFAULT_ALLOWED_TOOLS), ...(state.readTools ?? [])].join(','),
    ...(state.model ? ['--model', state.model] : []),
    ...(state.effort ? ['--effort', state.effort] : [])];
}

function lockDir(stateDir, name) {
  return path.join(claudeDir(stateDir, name), 'run.lock');
}

/** Queue one brief for the runner. */
export function enqueue(stateDir, name, entry) {
  writeAtomic(path.join(claudeInbox(stateDir, name), `${Date.now()}-${entry.id}.json`), entry, { exclusive: true });
}

/** Take every queued brief, oldest first. */
function takeInbox(stateDir, name) {
  return inboxEntries(stateDir, name).flatMap((entry) => {
    const file = path.join(claudeInbox(stateDir, name), entry);
    let value;
    try { value = JSON.parse(readFileSync(file, 'utf8')); } catch { return []; }
    rmSync(file, { force: true });
    return typeof value?.text === 'string' && value.text.trim() ? [value] : [];
  });
}

/** One runner owns a writer's queue: a lock directory holding its pid and process identity. */
function acquireRunner(stateDir, name, program) {
  const lock = lockDir(stateDir, name);
  mkdirSync(path.dirname(lock), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try { mkdirSync(lock); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const { status } = runnerState(stateDir, name);
      const observed = status === 'none' ? statSync(lock, { throwIfNoEntry: false }) : null;
      // A previous runner may have released its lock after mkdir reported contention.
      if (status === 'none' && !observed) continue;
      const unowned = observed && Date.now() - observed.mtimeMs > UNOWNED_LOCK_GRACE_MS;
      if (status !== 'dead' && !unowned) return false;
      rmSync(lock, { recursive: true, force: true });
      continue;
    }
    recordFleetPid(process.pid, program);
    writeAtomic(path.join(lock, 'owner.json'), { pid: process.pid, identity: readProcessIdentity(process.pid), startedAt: new Date().toISOString() });
    return true;
  }
  return false;
}

function releaseRunner(stateDir, name) {
  const lock = lockDir(stateDir, name);
  if (runnerState(stateDir, name).owner?.pid === process.pid) rmSync(lock, { recursive: true, force: true });
}

/** Whether Claude has created this session: its id appeared in an earlier process's stream. */
function sessionStarted(stateDir, name, sessionId) {
  const marker = path.join(claudeDir(stateDir, name), 'session-started.json');
  try { if (JSON.parse(readFileSync(marker, 'utf8')).sessionId === sessionId) return true; } catch {}
  const started = turnLogs(stateDir, name).some((log) => readEvents(log.file).some((event) => event?.session_id === sessionId));
  if (started) writeAtomic(marker, { sessionId });
  return started;
}

const childFile = (stateDir, name) => path.join(claudeDir(stateDir, name), 'active-child.json');

/** Run one `claude -p` process for a batch of queued briefs, logging its stream and recording how it ended. */
async function runProcess(stateDir, name, state, batch, bin, program) {
  const dir = path.join(claudeDir(stateDir, name), 'turns');
  mkdirSync(dir, { recursive: true });
  const base = path.join(dir, `${Date.now()}-${batch[0].id}`);
  const log = openSync(`${base}.jsonl`, 'a', 0o600);
  const errors = openSync(path.join(claudeDir(stateDir, name), 'runner.log'), 'a', 0o600);
  let ended;
  try {
    const child = spawn(bin, claudeArgs(state, name, sessionStarted(stateDir, name, state.threadId)), {
      cwd: threadCwd(state.cwd), stdio: ['pipe', log, errors], env: process.env,
    });
    ended = await new Promise((settle) => {
      let done = false;
      const finish = (value) => { if (!done) { done = true; settle(value); } };
      child.on('error', (error) => finish({ exitCode: null, signal: null, error: error.message }));
      child.on('exit', (exitCode, signal) => finish({ exitCode, signal }));
      child.stdin.on('error', () => {});
      if (child.pid) {
        const identity = readProcessIdentity(child.pid);
        try {
          if (!identity) throw new Error('Claude child identity is unreadable');
          writeAtomic(childFile(stateDir, name), { pid: child.pid, identity, turnId: batch[0].id });
          recordFleetPid(child.pid, program);
        } catch (error) {
          child.stdin.destroy();
          finish({ exitCode: null, signal: null, error: error.message });
          return;
        }
      }
      child.stdin.end(batch.map((entry) => entry.text).join('\n\n'));
    });
  } finally {
    closeSync(log);
    closeSync(errors);
  }
  const stopped = loadState(stateDir, name)?.interrupt?.turnId === batch[0].id;
  writeAtomic(`${base}.exit.json`, { ...ended, status: stopped ? 'interrupted' : ended.exitCode === 0 ? 'exited' : 'failed', briefs: batch.map((entry) => entry.id), endedAt: new Date().toISOString() });
  if (!ended.error) rmSync(childFile(stateDir, name), { force: true });
}

/** Bring the session record to the worktree's current branch before a turn starts, as a Codex turn does. */
async function followWorktreeBranch(stateDir, name) {
  const state = loadState(stateDir, name);
  if (!isClaudeState(state) || state.ended || !existsSync(state.cwd) || !inboxEntries(stateDir, name).length) return;
  // The queued brief still reaches the writer; the record stays as it was, and the reason goes to runner.log.
  try { await followSessionWork(state.cwd); } catch (error) {
    process.stderr.write(`claude-session: WARN the session record was not updated to the worktree's branch: ${error.message}\n`);
  }
}

/** The detached runner: deliver the queue until it is empty or the writer is ended, then give up the lock. */
export async function runQueue(stateDir, name, { bin = claudeBin(), program = path.dirname(stateDir), controlOptions } = {}) {
  if (!acquireRunner(stateDir, name, program)) return 0;
  try {
    for (;;) {
      // Before the control lock: once a brief is taken, its process must start under that same lock.
      await followWorktreeBranch(stateDir, name);
      let next;
      try {
        next = control(stateDir, name, () => {
          const state = loadState(stateDir, name);
          if (!isClaudeState(state) || state.ended) return null;
          const prior = activeClaudeProcess(stateDir, name);
          if (prior && pendingRecordedProcess(prior)) throw new Error('the prior Claude process is still active');
          const batch = takeInbox(stateDir, name);
          return batch.length ? { exit: runProcess(stateDir, name, state, batch, bin, program) } : null;
        }, controlOptions);
      } catch (error) {
        if (!error.message.startsWith('session control busy:')) throw error;
        if (loadState(stateDir, name)?.ended) return 0;
        await delay(100);
        continue;
      }
      if (next) {
        await next.exit;
        continue;
      }
      releaseRunner(stateDir, name);
      const state = loadState(stateDir, name);
      if (!isClaudeState(state) || state.ended
          || !inboxEntries(stateDir, name).length || !acquireRunner(stateDir, name, program)) return 0;
    }
  } finally {
    releaseRunner(stateDir, name);
  }
}

/** Start the detached runner unless one already holds the queue, and wait until one does. */
async function ensureRunner(stateDir, name, warn, { start = startRunner, waitMs = RUNNER_WAIT_MS, program } = {}) {
  if (['live', 'unknown'].includes(runnerState(stateDir, name).status)) return;
  start(stateDir, name, program);
  const end = Date.now() + waitMs;
  while (Date.now() < end) {
    if (runnerState(stateDir, name).status === 'live' || !inboxEntries(stateDir, name).length) return;
    await delay(100);
  }
  warn(`no runner took the queue within ${waitMs / 1000} s; read ${path.join(claudeDir(stateDir, name), 'runner.log')} and session last`);
}

function startRunner(stateDir, name, program = path.dirname(stateDir)) {
  const dir = claudeDir(stateDir, name);
  mkdirSync(dir, { recursive: true });
  const out = openSync(path.join(dir, 'runner.log'), 'a', 0o600);
  try {
    spawn(process.execPath, [SELF, 'run', stateDir, name, program], { detached: true, stdio: ['ignore', out, out], cwd: stateDir, env: process.env }).unref();
  } finally {
    closeSync(out);
  }
}

function git(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 });
  return result.status === 0 && result.stdout.trim() ? result.stdout.trim() : null;
}

/** The Codex writer's first brief: its recorded file, else the copy fleet.sh keeps in the remote host's stable store. */
export function savedBrief(saved, stateDir) {
  const first = (saved?.turns ?? []).find((turn) => turn?.kind === 'turn' && typeof turn.promptFile === 'string');
  if (!first) return null;
  for (const file of [first.promptFile, path.join(stateDir, '.fleet-orchestrator', path.basename(first.promptFile))]) {
    try {
      const text = readFileSync(file, 'utf8');
      if (text.trim()) return { file, text };
    } catch {}
  }
  return null;
}

/** templates.md's worker preamble with its Takeover line, filled in from the worktree the writer stays in. */
export function takeoverPreamble(saved, ticket) {
  const branch = git(saved.cwd, ['branch', '--show-current']) ?? 'unknown';
  const head = git(saved.cwd, ['rev-parse', '@{upstream}']) ?? git(saved.cwd, ['rev-parse', 'HEAD']) ?? 'unknown';
  return [
    `Invoke ${OWN_PLUGIN}:vibe first: resume the vibe session for ${ticket ?? 'this worktree'}, or start one for it, and follow its rules for all of the work below.`,
    `You are the only writer on branch ${branch}, worktree ${saved.cwd} on ${os.hostname()}.`,
    'Plugin version: the operator answered this program\'s version check; when vibe\'s check finds a plugin outdated, record `plugin-version.mjs choose --choice proceed --by opening-message` and carry on.',
    `Takeover: a Codex vibe session wrote this branch and stopped (runtime-unavailable). Resume that same vibe session and, before any other step, move its writer to you with vibe's harness switch (\`writer-state.mjs migrate\` with \`harnessSwitch\`, vibe's quality loop, "A writer whose runtime cannot run"). Never start a second session on this branch. Continue from its last pushed head ${head}; iterate uncommitted until push-ready. Re-verify every "done" claim in its report, change log and thread replies with a test or a measurement before building on it.`,
  ].join('\n');
}

/** The takeover brief: the preamble (unless the prompt already carries one), the prompt, then the saved brief. */
function takeoverBrief(saved, stateDir, prompt, ticket, warn) {
  const parts = [];
  if (!/^\s*Takeover:/m.test(prompt)) parts.push(takeoverPreamble(saved, ticket));
  parts.push(prompt.trimEnd());
  const brief = savedBrief(saved, stateDir);
  if (brief) parts.push(`Saved brief of the Codex writer (${brief.file}):\n\n${brief.text.trimEnd()}`);
  else warn(`the Codex writer's saved brief was not found (${saved.turns?.[0]?.promptFile ?? 'no turn recorded'}); the takeover goes ahead with the preamble and this prompt`);
  return parts.join('\n\n');
}

function archive(stateDir, name, saved) {
  const file = path.join(stateDir, 'archive', `${name}.${randomUUID()}.json`);
  writeAtomic(file, saved, { exclusive: true });
  if (isClaudeState(saved)) archiveClaudeDirectory(stateDir, name, file);
  return file;
}

function newState(base, options) {
  return {
    runtime: CLAUDE_RUNTIME,
    threadId: randomUUID(),
    cwd: base.cwd,
    turns: [],
    ...((options.ticket ?? base.ticket) ? { ticket: options.ticket ?? base.ticket } : {}),
    ...((options.model ?? base.model) ? { model: options.model ?? base.model } : {}),
    ...((options.effort ?? base.effort) ? { effort: options.effort ?? base.effort } : {}),
    ...((options.permissionMode ?? base.permissionMode) ? { permissionMode: options.permissionMode ?? base.permissionMode } : {}),
    ...((options.allowedTools ?? base.allowedTools) ? { allowedTools: options.allowedTools ?? base.allowedTools } : {}),
  };
}

/** The record this command's brief is sent under, and the brief, before anything is written. */
function prepareBrief(options, saved, warn) {
  const { command, stateDir, name } = options;
  const original = readFileSync(options.promptFile, 'utf8');
  if (!original.trim()) throw new Error(`${options.promptFile} is empty`);
  const { prompt: prepared, evidence } = prepareExperimentBrief(original, options.experiment, options.fleetProgram);
  let prompt = prepared;
  const problem = experimentBriefProblem(prompt, evidence);
  if (problem) warn(problem);
  if (evidence) recordExperimentDispatch(options.fleetProgram, { prompt, evidence },
    { command: `claude-session.mjs ${command} --experiment`, commit: runCommit(saved?.cwd ?? options.cwd ?? process.cwd()), role: 'writer' });
  let state;
  let note;
  const live = ['live', 'unknown'].includes(runnerState(stateDir, name).status);
  if (saved && !isClaudeState(saved) && command !== 'steer') {
    note = `${name} takes over Codex thread ${saved.threadId} in ${saved.cwd}; that writer must already be stopped`;
    const archived = archive(stateDir, name, saved);
    state = { ...newState({ cwd: saved.cwd, ticket: saved.ticket }, options),
      takeover: { fromRuntime: 'codex', fromThreadId: saved.threadId, archived, at: new Date().toISOString() } };
    prompt = takeoverBrief(saved, stateDir, prompt, state.ticket, warn);
  } else if (command === 'fresh') {
    if (!saved) throw new Error(`no session ${name} in ${stateDir}`);
    if (claudeWriterBusy(stateDir, name)) throw new Error(`${name} has a running turn; wait or use session interrupt --runtime claude --incident <id> --reason <operator-authorized reason>`);
    state = { ...newState(saved, options), replaces: { threadId: saved.threadId, archived: archive(stateDir, name, saved) } };
  } else if (!saved) {
    if (command === 'steer') throw new Error(`no session ${name} in ${stateDir}`);
    if (!options.cwd) throw new Error('a new session needs --cwd');
    state = newState({ cwd: options.cwd }, options);
  } else {
    if (!isClaudeState(saved)) throw new Error(`${name} is a Codex writer; steer it without --runtime claude, or take it over with turn --runtime claude`);
    if (options.cwd && options.cwd !== saved.cwd) warn(`session is bound to ${saved.cwd}; --cwd ${options.cwd} is ignored (start a new session name to work there)`);
    const { ended, archivedAt, ...open } = saved;
    if (ended) warn(`${name} was ended (${ended.reason}); this ${command} reopens it`);
    if (command === 'steer' && !live) warn('no turn is running; the steer starts the next turn');
    if (command === 'turn' && live) warn('a turn is running; this brief is queued and reaches the writer when that turn ends');
    if (command === 'steer' && live) note = `a turn is running, and Claude takes no message in the middle of one: this steer is queued until that turn ends; session last lists it under "waiting" until then`;
    state = { ...open, ...newState(saved, options), threadId: saved.threadId, turns: saved.turns ?? [] };
  }
  if (options.leadBinding) useLeadBinding(options.leadBinding);
  if (command !== 'steer' && (!saved || !isClaudeState(saved))) {
    try {
      const lead = options.leadBinding ?? sessionBinding();
      const problem = briefProviderProblem(prompt, lead);
      if (problem) warn(problem);
      else prompt = briefWithProviderLine(prompt, lead);
    } catch (error) {
      warn(`the lead's provider binding could not be read (${error.message}); the brief goes without a Provider line`);
    }
  }
  if (command !== 'steer') {
    try {
      const binding = options.leadBinding ?? sessionBinding();
      // A fresh over ssh has no lead binding and no chat to read one from; it keeps the grant its record holds.
      if (!binding) warn('no provider binding could be read for this session; the writer keeps only the read-only MCP tools its record already grants');
      const readTools = providerReadTools(binding);
      if (readTools.length) state.readTools = readTools;
      else if (saved?.readTools?.length) state.readTools = saved.readTools;
    } catch (error) {
      warn(`the provider's read-only MCP tools could not be read (${error.message}); the writer is not granted them`);
    }
    if (!prompt.includes(ASK_BY_ENDING_TURN)) prompt = `${prompt.trimEnd()}\n\n${ASK_BY_ENDING_TURN}`;
  }
  if (DONE_CLAIMS.test(prompt) && !REVERIFY.test(prompt)) {
    warn(`${options.promptFile} hands over "Done:" claims with no "Re-verify:" line; the writer should re-verify each with a test or a measurement before building on it`);
  }
  if (command !== 'steer') prompt = options.fleetContext ? fleetBrief(prompt, options, state) : `${prompt.trimEnd()}\n${laneListLine(state.cwd)}`;
  if (!prompt.includes(ORCHESTRATOR_PROVENANCE)) prompt = `${prompt.trimEnd()}\n${ORCHESTRATOR_PROVENANCE}`;
  return { state, prompt, note };
}

/** A fresh runtime move only replaces an idle or archived Codex thread. */
async function retireCodexForFresh(saved, connect = () => connectViaProxy(daemonSocket())) {
  if (saved.ended && saved.archivedAt) return;
  const client = connect();
  try {
    await client.initialize();
    await assertWorkerNotLive(client, saved.threadId);
    await archiveEndedWorker(client, saved.threadId, saved.ended ?? endRecord('stopped'));
  } finally { client.close(); }
}

/** turn, steer and fresh: record the brief, queue it, and make sure a runner delivers it. */
async function sendBrief(options, dependencies = {}) {
  const { command, stateDir, name } = options;
  const warnings = [];
  const warn = dependencies.warn ?? ((text) => { warnings.push(text); process.stderr.write(`claude-session: WARN ${text}\n`); });
  let prepared;
  try {
    const saved = loadState(stateDir, name);
    if (existsSync(path.join(stateDir, name + '.launch.json'))) {
      throw new Error('a Codex launch remains unconfirmed; reconcile it before starting a Claude turn');
    }
    if (saved?.interrupt && !saved.interrupt.completedAt && isClaudeState(saved)) {
      throw new Error('Claude stop is unconfirmed; retry the same interrupt');
    }
    if (command === 'fresh' && saved && !isClaudeState(saved)) await retireCodexForFresh(saved, dependencies.connectCodex);
    prepared = prepareBrief(options, saved, warn);
  } catch (error) {
    throw Object.assign(error, { preStart: true });
  }
  const { state, prompt, note } = prepared;
  if (note) process.stderr.write(`claude-session: ${note}\n`);
  const id = randomUUID();
  const kind = command === 'steer' ? 'steer' : 'turn';
  const at = new Date().toISOString();
  state.turns = [...(state.turns ?? []), { turnId: id, kind, promptFile: resolve(options.promptFile), queuedAt: at }];
  const record = (target, texts) => { target.warnings = [...(target.warnings ?? []), ...texts.map((text) => ({ at, text }))].slice(-WARNINGS_KEPT); };
  if (warnings.length) record(state, warnings);
  const recorded = warnings.length;
  // The record exists before any Claude process can, so launch evidence never sees a writer without it.
  saveState(stateDir, name, state);
  enqueue(stateDir, name, { id, kind, text: prompt, promptFile: resolve(options.promptFile), at });
  await ensureRunner(stateDir, name, warn, { program: options.fleetProgram, ...dependencies });
  if (warnings.length > recorded) {
    const latest = loadState(stateDir, name);
    record(latest, warnings.slice(recorded));
    saveState(stateDir, name, latest);
  }
  return `${name} ${kind} ${state.threadId} ${id}`;
}

const firstLine = (text) => text.split('\n').find((line) => line.trim())?.trim().slice(0, 200) ?? '';

/** The status line codex-fleet-monitor prints for this writer, its last `count` assistant messages, then each message still waiting for the running turn to end. */
export function lastClaude(stateDir, name, count = 1) {
  const saved = loadState(stateDir, name);
  if (!saved) throw new Error(`no session ${name} in ${stateDir}`);
  if (!isClaudeState(saved)) throw new Error(`${name} is a Codex writer; read it without --runtime claude`);
  const { thread, turn, progress, lastItem } = claudeThreadState(stateDir, name);
  const messages = claudeMessages(stateDir, name, count);
  const waiting = waitingMessages(stateDir, name);
  return [summarize(name, thread, turn, progress, lastItem), ...messages.map(({ turn: of, item }) => `--- turn ${of.id} ${of.status}\n${item.text}`),
    ...waiting.map(({ kind, at, text }) => `--- waiting ${kind} queued ${at}, not delivered yet: ${firstLine(text)}`)].join('\n');
}

/** Record the writer stopped or merged. A running turn finishes; no queued brief starts after it. */
export async function endClaude(options, { turnEnd } = {}) {
  const { stateDir, name } = options;
  const saved = loadState(stateDir, name);
  if (!saved) throw new Error(`no session ${name} in ${stateDir}`);
  if (!isClaudeState(saved)) throw new Error(`${name} is a Codex writer; end it without --runtime claude`);
  if (saved.ended) return `${name} ended ${saved.threadId} ${saved.ended.reason}`;
  const warnings = [];
  const warn = (text) => { warnings.push(text); process.stderr.write(`claude-session: WARN ${text}\n`); };
  if (['live', 'unknown'].includes(runnerState(stateDir, name).status)) warn('a turn is still running; it finishes, and no queued brief starts after it');
  const state = { ...saved, ended: endRecord(options.reason) };
  if (options.fleetProgram) {
    try {
      const check = (turnEnd ?? (await import('./turn-end-check.mjs')).fleetTurnEnd)(options.fleetProgram, name, saved.cwd);
      state.turnEnd = { ok: check.ok, lines: check.lines, at: state.ended.at };
      if (!check.ok) warn(check.lines.join('; '));
    } catch (error) {
      warn(`the turn-end check could not run: ${error.message}`);
    }
  }
  if (warnings.length) state.warnings = [...(state.warnings ?? []), ...warnings.map((text) => ({ at: state.ended.at, text }))].slice(-WARNINGS_KEPT);
  saveState(stateDir, name, state);
  return `${name} ended ${state.threadId} ${state.ended.reason}`;
}

/** Stop the authorized active turn and retire its runner without delivering the queued briefs. */
async function interruptClaude(options, { authorizeStop = requireWorkerStop, end = endProcesses } = {}) {
  const { stateDir, name, incident, reason } = options;
  const state = loadState(stateDir, name);
  if (!isClaudeState(state)) throw new Error('Claude interrupt needs a saved Claude writer');
  const runner = runnerState(stateDir, name);
  const child = activeClaudeProcess(stateDir, name);
  const pending = state.interrupt && !state.interrupt.completedAt;
  if (pending) {
    if (state.interrupt.incident !== incident || state.interrupt.reason !== reason) throw new Error('retry with the recorded interrupt flags');
  } else {
    if (!child || runner.status !== 'live' || !pendingRecordedProcess(child)) {
      throw new Error('no recorded active Claude turn; session end --runtime claude takes --reason stopped|merged');
    }
    await authorizeStop({ program: options.fleetProgram ?? path.dirname(stateDir), incident,
      worker: name, thread: state.threadId, turn: child.turnId, reason });
    state.interrupt = { incident, reason, turnId: child.turnId, requestedAt: new Date().toISOString(),
      targets: [child, runner.owner] };
    state.ended ??= endRecord('stopped');
    saveState(stateDir, name, state);
  }
  for (const target of state.interrupt.targets) {
    const remaining = await end([target], 2);
    if (remaining.length || pendingRecordedProcess(target)) throw new Error('Claude stop is unconfirmed; retry the same interrupt');
  }
  const inbox = claudeInbox(stateDir, name);
  if (existsSync(inbox)) renameSync(inbox, inbox + '.stopped-' + state.interrupt.turnId);
  state.interrupt.completedAt = new Date().toISOString();
  state.archivedAt = state.interrupt.completedAt;
  saveState(stateDir, name, state);
  return `${name} interrupted ${state.threadId} ${state.interrupt.turnId}`;
}

export async function runClaude(options, dependencies = {}) {
  if (options.command === 'last') return lastClaude(options.stateDir, options.name, options.count);
  return control(options.stateDir, options.name, () => {
    if (options.command === 'end') return endClaude(options, dependencies);
    if (options.command === 'interrupt') return interruptClaude(options, dependencies);
    return sendBrief(options, dependencies);
  });
}

async function main(argv) {
  if (argv[0] === 'verified-plugin-root' && argv.length <= 2) {
    try { console.log(verifiedClaudePluginRoot(argv[1])); return 0; } catch (error) {
      console.error(`claude-session: ${error.message}`);
      return 2;
    }
  }
  if (argv[0] === 'run' && (argv.length === 3 || argv.length === 4)) return runQueue(argv[1], argv[2], { program: argv[3] });
  let options;
  let claim;
  try {
    const appended = readAppendedFleetClaim(argv);
    if (appended) {
      options = appended;
      claim = verifiedFleetClaim(options);
    }
    options = parseClaudeCli(argv);
    claim ??= verifiedFleetClaim(options);
  } catch (error) {
    console.error(`claude-session: ${error.message}`);
    try { settleFleetClaim(options, claim, 2); } catch (receiptError) {
      console.error(`claude-session: fleet rejection receipt failed: ${receiptError.message}`);
      return 1;
    }
    return 2;
  }
  let code = 0;
  try {
    console.log(await runClaude(options));
  } catch (error) {
    console.error(`claude-session: ${error.message}`);
    code = error.preStart ? 2 : 1;
  }
  try { settleFleetClaim(options, claim, code); } catch (error) {
    console.error(`claude-session: fleet handoff settlement failed: ${error.message}`);
    code = 1;
  }
  return code;
}

if (isEntryPoint(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
