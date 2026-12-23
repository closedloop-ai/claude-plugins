// Usage:
//   node codex-session.mjs turn  <stateDir> <name> --prompt-file <file> [--cwd <dir>] [--ticket <slug>] [--model <m>] [--effort <e>] [--sandbox <mode>]
//   node codex-session.mjs steer <stateDir> <name> --prompt-file <file>
//   node codex-session.mjs last  <stateDir> <name> [--count <n>]
//   node codex-session.mjs end   <stateDir> <name> --reason stopped|merged
//   node codex-session.mjs interrupt <stateDir> <name> --incident <id> --reason <operator-authorized reason>
//   node codex-session.mjs reload <stateDir> <name> [--retry] (pump actor-acknowledged pages and retained work)
// `turn` starts a thread bound to --cwd when <stateDir>/<name>.json does not exist (a new session also needs
// --model, --effort and a prompt that starts with `$vibe`, since every writer is a vibe session), otherwise resumes the thread it names, then starts a turn with the prompt file's text. `steer` adds the prompt to the active turn.
// A missing --cwd must be `<checkout>/.claude/worktrees/<name>`: the thread runs in that checkout until vibe new
// creates the worktree, and a saved thread with no session record yet takes only a `$vibe` recovery
// turn. Every `turn` is refused while vibe's Codex hooks are not approved (writer-launch.mjs).
// A new thread is named `<name> · <ticket>` (`<name>` without --ticket) and moved into the Codex app's "Fleet workers" sidebar section.
// `end` records the writer stopped or merged in its state file, then archives its thread; it refuses a thread
// with a running turn. A later `turn` on an ended session unarchives the thread first.
// A prompt that hands over another writer's work (a `Done:` line) also needs a `Re-verify:` line: takeover
// writers found a half-fixed thread, six broken tests and a 10 s per insert trigger behind "done" claims.
// `last` prints the thread's status line and its last <n> agent messages (default 1).
// The state file is the one codex-fleet-monitor reads for a `local|remote <name>` session line.
import { localPlanFiles } from "../../vibe/scripts/session-plan.mjs";
import { fencedLineRanges } from "../../../lib/vibe/scripts/markdown-blocks.mjs";
import { capturedJson } from "../../../lib/vibe/scripts/captured-json.mjs";
import { assertRecoveryWorktree, followSessionWork } from "../../vibe/scripts/vibe-session-worktrees.mjs";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import path, { resolve } from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  archiveEndedWorker, assertWorkerNotLive, END_REASONS, endRecord, labelWorkerThread, WORKER_THREAD_SOURCE,
  workerThreadName,
} from '../../codex-fleet-monitor/scripts/thread-sidebar.mjs';
import { briefProviderProblem, briefTicket, briefWithProviderLine, launchCwd, recoveryTurnProblem, threadCwd, VIBE_PROMPT, vibeHookTrustProblem, worktreeOwnerCheckout } from './writer-launch.mjs';
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { archiveClaudeDirectory, claudeWriterBusy, isClaudeState } from '../../../lib/codex-fleet-monitor/scripts/claude-turns.mjs';
import { requireWorkerStop } from "./incident.mjs";
import { leadWorkerBrief } from "./lead-worker-advisory.mjs";
import { reloadBlockers } from "./codex-session-reload-blockers.mjs";
import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";
export { reloadBlockers };
import { listPlugins, OWN_PLUGIN } from "../../vibe/scripts/plugin-cli.mjs";

const { connectViaProxy, daemonSocket, exitAfterTotalTimeout, newestTurnItems, newestTurns, readThreadState, summarize, UNKNOWN_THREAD_METHOD } =
  await vibeCore("lib/codex-fleet-monitor/scripts/liveness.mjs");
const { assertVibeCreatedWorktree, git, readSessionRecord, sessionLiveTicket } = await vibeCore("lib/vibe/scripts/session-record.mjs");
const { compareSkillVersions, isSkillReload, LoadBasis, loadedSkillEvidence, loadedSkillEvidenceProblem, reloadableSkill, skillReloadPage, SKILL_RELOAD } = await vibeCore("lib/vibe/scripts/loaded-skill.mjs");
import { runCommit } from "../../../lib/fleet-orchestrator/scripts/run-ledger.mjs";
const { experimentBriefProblem, prepareExperimentBrief, recordExperimentDispatch } = await vibeCore("lib/fleet-orchestrator/scripts/experiment-brief.mjs");
const { promptProblems } = await vibeCore("lib/fleet-orchestrator/scripts/skill-freshness.mjs");
const { recordWorkerScope } = await vibeCore("lib/vibe/scripts/worker-scope.mjs");
const { parseLeadBinding, providerProbeProblem, sessionBinding, useLeadBinding } = await vibeCore("lib/vibe/scripts/provider.mjs");
const { canonicalWorktree, ensureReloadFence, regularJson, releaseReloadFence, writeAtomic } = await vibeCore("lib/vibe/scripts/owned-state.mjs");
const { processIdentityStatus, readProcessIdentity, readProcessStart } = await vibeCore("shared/process-identity.mjs");

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const COMMANDS = new Set(['turn', 'steer', 'last', 'end', 'interrupt', 'reload', 'fresh']);
const SANDBOXES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const SANDBOX_POLICIES = {
  'read-only': { type: 'readOnly' },
  'workspace-write': { type: 'workspaceWrite' },
  'danger-full-access': { type: 'dangerFullAccess' },
};
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const EFFORT_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
export const DONE_CLAIMS = /^\s*Done:/m;
export const REVERIFY = /^\s*Re-verify:\s*\S/m;
const RELOAD_BRIEF_WAIT_MS = 90_000; // Leave room within the CLI's total deadline to report a retained brief.

/** A root hint is transport data, never authority: verify it against this host's enabled installation. */
export function verifiedPluginRoot(requested, { list = () => capturedJson(listPlugins('codex', { retryTimeout: true })) } = {}) {
  const installed = list().installed?.filter(row => row.name === OWN_PLUGIN && row.installed === true && row.enabled === true);
  if (installed?.length !== 1 || typeof installed[0].source?.path !== 'string') throw new Error('cannot establish one verified installed root for vibe');
  const root = realpathSync(installed[0].source.path);
  if (requested && (!existsSync(requested) || realpathSync(requested) !== root)) throw new Error('--plugin-root differs from the verified installed root');
  return root;
}

export function parseCli(argv, { claude = false } = {}) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'prompt-file': { type: 'string' },
      cwd: { type: 'string' },
      ticket: { type: 'string' },
      reason: { type: 'string' },
      incident: { type: 'string' },
      model: { type: 'string' },
      effort: { type: 'string' },
      sandbox: { type: 'string' },
      count: { type: 'string' },
      'plugin-root': { type: 'string' },
      'fleet-claim': { type: 'string' },
      'lead-provider': { type: 'string' },
      retry: { type: 'boolean' },
      'discard-brief': { type: 'boolean' },
      'fleet-program': { type: 'string' },
      'fleet-context': { type: 'string' },
      experiment: { type: 'string' },
    },
  });
  const [command, stateDir, name, ...extra] = positionals;
  if (!COMMANDS.has(command)) throw new Error(`command must be one of: ${[...COMMANDS].join(', ')}`);
  if (!stateDir || !name || extra.length) throw new Error('expected <stateDir> <name>');
  if (!NAME_PATTERN.test(name)) throw new Error('name must be letters, digits, dot, dash or underscore');
  const sendsBrief = ['turn', 'steer', 'fresh'].includes(command);
  if (sendsBrief) {
    if (!values['prompt-file']) throw new Error(`${command} needs --prompt-file`);
  } else if (values['prompt-file'] !== undefined) throw new Error(`--prompt-file applies to turn, steer and fresh only`);
  if (values.experiment !== undefined && !sendsBrief) throw new Error('--experiment needs a writer brief');
  if (!['end', 'interrupt'].includes(command) && !(claude && sendsBrief) && values['fleet-program'] !== undefined && values.experiment === undefined) {
    throw new Error('--fleet-program applies to end, interrupt or experiment dispatch only');
  }
  if (command === 'interrupt' && !values.incident) throw new Error('interrupt requires --incident <id> --reason <operator-authorized reason>');
  if (command !== 'interrupt' && values.incident !== undefined) throw new Error('--incident applies to interrupt only (end takes --reason stopped|merged)');
  if (!sendsBrief && values['fleet-context'] !== undefined) throw new Error('--fleet-context applies to turn, steer and fresh only');
  if (command === 'end' && !END_REASONS.includes(values.reason)) throw new Error(`end needs --reason ${END_REASONS.join('|')}`);
  if (command === 'interrupt' && (!values.reason?.trim() || values.reason.length > 1000)) throw new Error('interrupt needs a nonempty --reason (at most 1000 characters)');
  if (!['end', 'interrupt'].includes(command) && values.reason !== undefined) throw new Error('--reason applies to end only or interrupt');
  if (command !== 'turn') {
    for (const key of ['cwd', 'model', 'effort', 'sandbox']) {
      if (values[key] !== undefined) throw new Error(`--${key} applies to turn only`);
    }
  }
  if (!["turn", "fresh"].includes(command) && values.ticket !== undefined) throw new Error('--ticket applies to turn and fresh only');
  if (!['turn', 'steer', 'reload', 'fresh'].includes(command) && values['plugin-root'] !== undefined) throw new Error('--plugin-root applies to turn, steer, reload and fresh only');
  if (command !== 'turn' && values['fleet-claim'] !== undefined) throw new Error('--fleet-claim applies to turn only');
  if (command !== 'turn' && values['lead-provider'] !== undefined) throw new Error('--lead-provider applies to turn only');
  if (values.retry && command !== 'reload') throw new Error('--retry applies to reload only');
  if (values['discard-brief'] && (command !== 'reload' || values.retry)) throw new Error('--discard-brief applies to reload without --retry');
  if (command !== 'last' && values.count !== undefined) throw new Error('--count applies to last only');
  if (values.effort !== undefined && !EFFORT_PATTERN.test(values.effort)) throw new Error('effort must be an identifier such as high');
  if (values.sandbox !== undefined && !SANDBOXES.has(values.sandbox)) throw new Error(`sandbox must be one of: ${[...SANDBOXES].join(', ')}`);
  const count = values.count === undefined ? 1 : Number(values.count);
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('count must be a positive integer');
  return {
    command,
    stateDir,
    name,
    promptFile: values['prompt-file'],
    cwd: values.cwd === undefined ? undefined : resolve(values.cwd),
    ticket: values.ticket,
    reason: values.reason,
    incident: values.incident,
    ...(values['fleet-program'] === undefined ? {} : { fleetProgram: resolve(values['fleet-program']) }),
    ...(values['fleet-context'] === undefined ? {} : { fleetContext: parseFleetContext(values['fleet-context']) }),
    ...(values.experiment === undefined ? {} : { experiment: values.experiment }),
    model: values.model,
    effort: values.effort,
    sandbox: values.sandbox,
    count,
    ...(values['plugin-root'] === undefined ? {} : { pluginRoot: resolve(values['plugin-root']) }),
    ...(values['fleet-claim'] === undefined ? {} : { fleetClaim: resolve(values['fleet-claim']) }),
    ...(values['lead-provider'] === undefined ? {} : { leadBinding: parseLeadBinding(values['lead-provider']) }),
    ...(values.retry ? { retry: true } : {}),
    ...(values['discard-brief'] ? { discardBrief: true } : {}),
  };
}

/** Accept only identifiers from the program binding. Shell credentials and arbitrary brief text do not belong here. */
function parseFleetContext(value) {
  const { program, remoteHost, codeModel, explorerModel } = JSON.parse(value) ?? {};
  if (typeof program !== 'string' || !NAME_PATTERN.test(program) || typeof remoteHost !== 'string' || !/^[A-Za-z0-9._:\[\]-]*$/.test(remoteHost)) {
    throw new Error('invalid fleet program or configured remote host');
  }
  return { program, remoteHost, codeModel, explorerModel };
}

export function statePath(stateDir, name) {
  return `${stateDir}/${name}.json`;
}

/** Read the session record, with optional recovery when the writer has yet to create one. */
export function assertVibeSession(worktree, recover = null) {
  if (!worktree) throw new Error('a vibe writer needs a session worktree');
  let record;
  try {
    record = readSessionRecord(worktree);
  } catch {
    throw new Error(`vibe session record cannot be read in ${worktree}`);
  }
  if (!record) {
    if (recover) return recover();
    throw new Error(`no vibe session record in ${worktree}; the first $vibe turn must create it before any resume`);
  }
  if (!['active', 'handed-off'].includes(record.status) || typeof record.branch !== 'string' || !record.branch
    || typeof record.slug !== 'string' || !record.slug || typeof record.summary !== 'string' || !record.summary
    || typeof record.operator !== 'object' || !record.operator || !/^[a-f0-9]{40}$/.test(record.baseCommit ?? '')
    || !Number.isFinite(Date.parse(record.createdAt ?? ''))) {
    throw new Error(`no active vibe session record in ${worktree}`);
  }
  return record;
}

/**
 * A new `$vibe` turn creates its record; every saved thread must resume that exact session. A
 * thread whose first turn ended before `vibe new` created it takes only a `$vibe` recovery turn
 * in its own worktree (writer-launch.mjs), so it is never stranded.
 */
export function requireResumeSession(saved, requestedCwd, prompt) {
  if (!saved) return null;
  if (requestedCwd && saved.cwd && requestedCwd !== saved.cwd) {
    throw new Error(`session is bound to ${saved.cwd}; start a new session name for ${requestedCwd}`);
  }
  const worktree = saved.cwd ?? requestedCwd;
  const checkRecoveryPrompt = () => {
    const problem = recoveryTurnProblem({ ...saved, cwd: worktree }, prompt);
    if (problem) throw new Error(problem);
    return null;
  };
  if (worktree && !existsSync(worktree)) return checkRecoveryPrompt();
  const recoverExisting = saved.cwd ? () => {
    checkRecoveryPrompt();
    const slug = /^vibe-(.+)$/.exec(path.basename(worktree))?.[1];
    try { assertRecoveryWorktree(worktree, slug); }
    catch (error) { throw new Error(`no vibe session record in ${worktree}; ${error.message}`); }
    return null;
  } : null;
  return assertVibeSession(worktree, recoverExisting);
}

/** An existing checkout must prove this is a Vibe-created worktree before it gets a writer. */
function requireNewSessionWorktree(saved, worktree) {
  if (saved || !worktree) return null;
  try {
    lstatSync(worktree);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`cannot inspect --cwd ${worktree}: ${error.message}`);
  }
  try {
    return assertVibeCreatedWorktree(worktree, assertVibeSession(worktree));
  } catch (error) {
    throw new Error(`existing --cwd ${worktree} needs an owned Vibe-created session: ${error.message}. Use pr-takeover for a branch with a pull request. Otherwise use vibe-sessions.mjs new --adopt-branch for a matching handoff branch, or add the branch at the session worktree path and run new --recover.`);
  }
}

/** Returns the saved state, or null when the session has none yet. */
export function loadState(stateDir, name) {
  let text;
  try {
    text = readFileSync(statePath(stateDir, name), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const state = JSON.parse(text);
  if (typeof state?.threadId !== 'string' || !state.threadId || typeof state.cwd !== 'string' || !state.cwd) {
    throw new Error(`${statePath(stateDir, name)} has no threadId and cwd`);
  }
  return state;
}

/** Write through a temp file and rename, so a crash never leaves the monitor a half-written state file. */
export function saveState(stateDir, name, state) {
  const target = statePath(stateDir, name);
  const temp = `${target}.${process.pid}.tmp`;
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(temp, target);
}

/**
 * Merges the options into the saved state for the next turn. A session stays bound to the worktree it
 * started in, so a different --cwd on an existing session is refused rather than silently moved.
 */
export function nextState(saved, options) {
  if (saved && options.cwd && options.cwd !== saved.cwd) {
    throw new Error(`session is bound to ${saved.cwd}; start a new session name for ${options.cwd}`);
  }
  if (!saved && !options.cwd) throw new Error('a new session needs --cwd');
  if (!saved && !options.effort) throw new Error('a new session needs --effort');
  // Sessions started without a model once came up on a slower one and had to be restarted.
  if (!saved && !options.model) throw new Error('a new session needs --model (set CODEX_MODEL in config.env)');
  return {
    ...saved,
    threadId: saved?.threadId,
    cwd: saved?.cwd ?? options.cwd,
    model: options.model ?? saved?.model,
    effort: options.effort ?? saved?.effort,
    sandbox: options.sandbox ?? saved?.sandbox,
    turns: saved?.turns ?? [],
    ...((options.ticket ?? saved?.ticket) ? { ticket: options.ticket ?? saved?.ticket } : {}),
    ...(saved?.ended ? { ended: saved.ended } : {}),
    ...(saved?.archivedAt ? { archivedAt: saved.archivedAt } : {}),
    ...(saved?.loadedSkill ? { loadedSkill: saved.loadedSkill } : {}),
  };
}

/** Serialize control mutations against the actor's existing state; a live controller is never displaced. */
export function control(stateDir, name, operation, { identityOf = readProcessIdentity, writeOwner = writeAtomic, clock = Date.now } = {}) {
  mkdirSync(stateDir, { recursive: true });
  const lock = `${statePath(stateDir, name)}.control`;
  const busy = () => new Error(`session control busy: ${name}; retry after its current command completes`);
  const ownerOf = dir => { try { return regularJson(path.join(dir, 'owner.json')); } catch { return null; } };
  const orphan = dir => {
    // The current controller can release the directory while a contender inspects it.
    const stat = statSync(dir, { throwIfNoEntry: false });
    if (!stat) throw busy();
    const saved = ownerOf(dir);
    if (!saved && clock() - stat.mtimeMs < 60_000) throw busy(); // bounded grace for creation/legacy PID-only records
    if (saved && Number.isSafeInteger(saved.pid) && saved.pid > 1 && saved.identity && identityOf(saved.pid) === saved.identity) throw busy();
    const current = statSync(dir, { throwIfNoEntry: false });
    if (!current || current.ino !== stat.ino || current.mtimeMs !== stat.mtimeMs || JSON.stringify(ownerOf(dir)) !== JSON.stringify(saved)) throw busy();
    rmSync(dir, { recursive: true, force: true }); // only the proven orphan; never signal any PID
  };
  const owner = { pid: process.pid, identity: identityOf(process.pid), token: randomUUID() };
  if (!owner.identity) throw new Error('session control process identity is unreadable');
  const take = dir => {
    mkdirSync(dir);
    try { writeOwner(path.join(dir, 'owner.json'), owner); }
    catch (error) { rmSync(dir, { recursive: true }); throw error; }
  };
  const retake = dir => {
    orphan(dir);
    try { take(dir); }
    catch (error) { if (error.code === 'EEXIST') throw busy(); throw error; }
  };
  try { take(lock); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const reclaim = `${lock}.reclaim`;
    try { take(reclaim); }
    catch (failure) {
      if (failure.code !== 'EEXIST') throw failure;
      retake(reclaim);
    }
    try { retake(lock); }
    finally { if (ownerOf(reclaim)?.token === owner.token) rmSync(reclaim, { recursive: true }); }
  }
  const release = () => { if (ownerOf(lock)?.token === owner.token) rmSync(lock, { recursive: true }); };
  try {
    const result = operation();
    if (result?.then) return result.finally(release);
    release(); return result;
  } catch (error) { release(); throw error; }
}

/** A broken reload can be replaced through the same fleet identity and checkout. */
function recoveryCommand(name) {
  return `fleet.sh <program> <local|remote> session fresh ${name} --prompt-file <brief>`;
}

function reloadTarget(state, pluginRoot) {
  if (state.loadedSkill?.actorId !== state.threadId) throw new Error('target actor has no recorded loaded skill evidence');
  return loadedSkillEvidence(state.threadId, 'codex', pluginRoot, state.loadedSkill.skill, LoadBasis.ReloadAcknowledged);
}

/** Look only at bounded items on the exact recorded turn, never shell stdout or another actor's claim. */
async function reloadItems(client, threadId, turnId, matches, scan, checkpoint) {
  if (!turnId) throw new Error('receipt scan has no bound turn');
  if (scan && (scan.turnId !== turnId || typeof scan.cursor !== 'string' || !scan.cursor)) throw new Error('invalid receipt scan binding');
  const items = []; let cursor = scan?.cursor; let probeHead = Boolean(cursor);
  for (let page = 0; page < 5; page += 1) {
    const result = await client.request('thread/items/list', { threadId, turnId, limit: 100, sortDirection: 'desc', ...(!probeHead && cursor ? { cursor } : {}) });
    if (!Array.isArray(result.data)) throw new Error('unreadable receipt page');
    const batch = result.data.map(row => row.item);
    items.push(...batch);
    if (batch.some(matches)) { checkpoint(null); return { items, more: false }; }
    // A resumed pump first notices a newly arrived ACK, then continues its durable older-history cursor.
    if (probeHead) { probeHead = false; continue; }
    if (result.nextCursor != null && (typeof result.nextCursor !== 'string' || !result.nextCursor)) throw new Error('invalid receipt continuation cursor');
    checkpoint(result.nextCursor ? { turnId, cursor: result.nextCursor } : null);
    if (!result.nextCursor) return { items, more: false };
    cursor = result.nextCursor;
  }
  return { items, more: true };
}

/** Identify an invalid ACK without quoting the reply or its nonce in a diagnostic. */
function reloadAckProblem(item, nonce) {
  if (item?.type !== 'agentMessage' || typeof item.text !== 'string') return undefined;
  const [first, ...rest] = item.text.split(/\r?\n/);
  if (first === `VIBE_SKILL_RELOAD_ACK v1 ${nonce}`) return null;
  if (rest.some(line => line.startsWith('VIBE_SKILL_RELOAD_ACK v1 '))) return 'text before the acknowledgement line';
  if (first.startsWith('VIBE_SKILL_RELOAD_ACK v1 ')) return 'wrong acknowledgement nonce';
  return undefined;
}

/** Only the first line acknowledges the page. The actor can add status below it. */
export function isReloadAck(item, nonce) {
  return reloadAckProblem(item, nonce) === null;
}

function userText(item) {
  return item?.type === 'userMessage' ? (item.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n') : null;
}

/** Pump one bound page/replay. A recovery shell can request delivery, but only the actor can acknowledge it. */
export async function deliverReload(options, { client, ...dependencies } = {}) {
  if (!client?.request) throw new Error('reload needs the bound App Server client; stdout is not actor delivery');
  return control(options.stateDir, options.name, () => deliverReloadControlled(client, options, dependencies), dependencies.control);
}

/** Drive the same durable reload protocol until the requested brief has reached the writer. */
async function reloadBeforeBrief(client, options, dependencies) {
  const end = performance.now() + RELOAD_BRIEF_WAIT_MS;
  for (;;) {
    const result = await deliverReloadControlled(client, options, dependencies);
    if (result.complete) return result;
    if (result.waitingFor === 'manual retry') {
      const reason = result.ackProblem ? ` (${result.ackProblem})` : '';
      throw Object.assign(new Error(`reload turn ended without acknowledgement${reason}; the brief is retained, retry with session reload ${options.name} --retry`), { briefRetained: true });
    }
    if (performance.now() >= end) {
      throw Object.assign(new Error(`skill reload is waiting for ${result.waitingFor}; the brief is retained in writer state`), { briefRetained: true });
    }
    await (dependencies.wait ?? delay)(500);
  }
}

/** The thread may still report the checkout where it started before vibe new created its worktree. */
function reloadCwdMatches(thread, saved) {
  if (typeof thread?.cwd !== 'string' || !path.isAbsolute(thread.cwd)) return false;
  try {
    const actual = realpathSync(thread.cwd);
    if (actual === realpathSync(threadCwd(saved.cwd))) return true;
    const owner = worktreeOwnerCheckout(saved.cwd);
    if (!owner || actual !== realpathSync(owner)) return false;
    return Boolean(assertVibeCreatedWorktree(saved.cwd));
  } catch { return false; }
}

async function deliverReloadControlled(client, options, dependencies = {}) {
  const queued = loadState(options.stateDir, options.name);
  if (!queued) throw new Error(`no session ${options.name} in ${options.stateDir}`);
  if (queued.ended) throw new Error('session ended; use turn to reopen before reloading');
  if (!queued.reload || !Object.hasOwn(queued.reload, 'turnId')) {
    const pluginRoot = options.pluginRoot ?? PLUGIN_ROOT;
    const binding = { actorId: queued.threadId, pluginRoot };
    const problem = loadedSkillEvidenceProblem(queued.loadedSkill, binding);
    if (!problem && !queued.reload) return { complete: true, threadId: queued.threadId };
    if (!reloadableSkill(queued.loadedSkill, binding)) throw new Error(`${problem}; use ${recoveryCommand(options.name)}`);
    let { thread, turn } = await readThreadState(client, queued.threadId);
    if (thread?.id === queued.threadId && thread?.status?.type === 'notLoaded') {
      // An App Server restart (a vibe update) unloads the thread; load it before checking it.
      await client.request('thread/resume', { threadId: queued.threadId,
        ...defined({ cwd: threadCwd(queued.cwd), model: queued.model, sandbox: queued.sandbox, approvalPolicy: 'never' }) });
      ({ thread, turn } = await readThreadState(client, queued.threadId));
    }
    const idle = thread?.status?.type === 'idle' && (turn ? ['completed', 'interrupted', 'failed'].includes(turn.status) : !queued.turns.length);
    const active = thread?.status?.type === 'active' && turn?.status === 'inProgress';
    if (thread?.id !== queued.threadId || !reloadCwdMatches(thread, queued) || (!idle && !active)) {
      return skipUnverifiedReload(options, queued, { thread, turn }, dependencies);
    }
    queued.reload ??= { target: reloadTarget(queued, pluginRoot), cursor: 0, queuedAt: new Date().toISOString() };
    queued.reload.turnId = turn?.id ?? null;
  }
  queued.reload.id ??= queued.reload.fence?.reloadId ?? randomUUID();
  const proposed = queued.reload.fence ?? { token: randomUUID(), reloadId: queued.reload.id, worktree: canonicalWorktree(queued.cwd),
    stateFile: realpathSync(statePath(options.stateDir, options.name)), threadId: queued.threadId,
    started: Boolean(queued.reload.cursor || queued.reload.delivery?.sent) };
  queued.reload.fence = proposed;
  saveState(options.stateDir, options.name, queued); // durable actor ownership precedes fence publication
  let fence;
  try {
    fence = ensureReloadFence(proposed, { slotRoot: dependencies.slotRoot, identityOf: dependencies.identityOf });
    queued.reload.fence = fence; saveState(options.stateDir, options.name, queued);
    return await deliverReloadFenced(client, options, { ...dependencies, reloadFence: fence });
  } catch (error) {
    throw new Error(`${error.message}; if reload cannot complete, use ${recoveryCommand(options.name)}`, { cause: error });
  } finally {
    const latest = loadState(options.stateDir, options.name);
    if (!latest?.reload || !(latest.reload.fence?.started ?? proposed.started)) {
      if (fence) releaseReloadFence(fence);
      if (latest?.reload?.fence?.token === (fence?.token ?? proposed.token)) {
        delete latest.reload.fence; saveState(options.stateDir, options.name, latest);
      }
    }
  }
}

/**
 * Operator ruling (2026-12-11): vibe never blocks work. An unverified reload actor skips the reload, records
 * why, and lets the brief go out; the writer may keep running the older skill until a later reload lands.
 */
function skipUnverifiedReload(options, queued, { thread, turn }, dependencies) {
  const seen = `thread ${thread?.id ?? 'none'} (saved ${queued.threadId}), cwd ${thread?.cwd ?? 'none'} (saved ${queued.cwd}), `
    + `status ${thread?.status?.type ?? 'none'}/${turn?.status ?? 'no turn'}`;
  const retained = queued.reload?.pendingPrompt
    ? { prompt: queued.reload.pendingPrompt, promptFile: queued.reload.pendingPromptFile, ticket: queued.reload.pendingTicket } : null;
  (dependencies.advisory ?? policyAdvisory)({ code: 'RELOAD_ACTOR_UNVERIFIED', directory: options.stateDir,
    found: `App Server reload actor or working directory is unverified for ${options.name} (${seen}); the skill reload was skipped, `
      + 'so the writer may run the older skill',
    suggest: retained && options.command !== 'turn'
      ? `send the retained brief with session turn ${options.name} --prompt-file ${retained.promptFile ?? '<brief>'}; reload later with session reload ${options.name}`
      : `reload later with session reload ${options.name}; if the writer is on the wrong thread, use ${recoveryCommand(options.name)}` });
  // A fence from an earlier attempt that never started delivery would otherwise hold later reloads and E2E admission.
  if (queued.reload?.fence && !queued.reload.fence.started) releaseReloadFence(queued.reload.fence);
  delete queued.reload;
  saveState(options.stateDir, options.name, queued);
  return { complete: true, skipped: true, threadId: queued.threadId, ...(retained ? { retained } : {}) };
}

/** Replace undelivered work while preserving any delivery that may already have reached the actor. */
function setRetainedBrief(reload, brief = {}) {
  const { prompt, promptFile, ticket } = brief;
  if (reload.delivery?.kind === 'brief'
      && (reload.pendingPrompt !== prompt || reload.pendingPromptFile !== promptFile || reload.pendingTicket !== ticket)) {
    reload.delivery.superseded = true;
  }
  Object.assign(reload, { pendingPrompt: prompt, pendingPromptFile: promptFile, pendingTicket: ticket });
}

async function deliverReloadFenced(client, options, dependencies) {
  let state = loadState(options.stateDir, options.name);
  if (!state?.reload) throw new Error('no queued skill reload');
  const blockers = reloadBlockers({ ...state, name: options.name }, dependencies);
  if (blockers.length) throw new Error(`reload queued until safe point: release ${blockers.join(', ')} first`);
  const target = reloadTarget(state, options.pluginRoot ?? PLUGIN_ROOT);
  const live = await readThreadState(client, state.threadId);
  const liveTurnId = live.turn?.id ?? null;
  const idleWithoutTurn = liveTurnId === null && state.reload.turnId === null && live.thread?.status?.type === 'idle';
  if (live.thread?.id !== state.threadId || (!liveTurnId && !idleWithoutTurn) || live.thread.status?.type === 'systemError') throw new Error('App Server reload actor is unverified');
  const persist = () => saveState(options.stateDir, options.name, state);
  if (JSON.stringify(target) !== JSON.stringify(state.reload.target)) {
    const previous = state.reload.target;
    if (previous?.actorId !== state.threadId || compareSkillVersions(previous.version, target.version) !== -1
      || state.reload.delivery?.kind === 'brief'
      || ![state.reload.turnId, state.reload.delivery?.baselineTurnId].includes(liveTurnId)) {
      throw new Error('installed reload target changed and the old delivery cannot be safely replaced');
    }
    // Discard old page receipts. Keep the ownership fence and pending work until the updated bytes are acknowledged.
    state.reload = { ...state.reload, target, cursor: 0, turnId: liveTurnId };
    delete state.reload.delivery;
    persist();
  }
  const pending = state.reload.delivery;
  if (pending) {
    const turnId = pending.turnId ?? pending.scan?.turnId ?? liveTurnId;
    let receipt;
    const checkpoint = scan => { if (scan) pending.scan = scan; else delete pending.scan; persist(); };
    try {
      receipt = turnId === null ? { items: [], more: false } : await reloadItems(client, state.threadId, turnId, item =>
        isReloadAck(item, pending.nonce)
        || ((!pending.turnId || pending.kind === 'brief') && userText(item) === pending.text), pending.scan, checkpoint);
    } catch (error) {
      if (!options.retry || !pending.scan) throw error;
      checkpoint(null); // explicit recovery from a failed cursor lookup; preserve the original nonce/text and work
      receipt = { items: [], more: false };
    }
    const { items } = receipt;
    let acknowledged = items.some(item => isReloadAck(item, pending.nonce));
    let ackProblem = pending.kind === 'page' ? items.map(item => reloadAckProblem(item, pending.nonce)).find(Boolean) : undefined;
    let ackTurn = turnId;
    // The writer may answer the page on a later turn of the same thread; its nonce is unique to this delivery.
    if (!acknowledged && pending.kind === 'page' && pending.sent && liveTurnId && liveTurnId !== turnId) {
      const later = await reloadItems(client, state.threadId, liveTurnId, item => isReloadAck(item, pending.nonce), undefined, () => {});
      if (later.items.some(item => isReloadAck(item, pending.nonce))) { acknowledged = true; ackTurn = liveTurnId; }
      ackProblem = later.items.map(item => reloadAckProblem(item, pending.nonce)).find(Boolean) ?? ackProblem;
    }
    const replayed = items.some(item => userText(item) === pending.text);
    if (!pending.turnId && (acknowledged || replayed)) {
      pending.turnId = turnId;
      pending.sent = true;
      state.reload.turnId = turnId;
      persist();
    }
    if (ackProblem && ackProblem !== pending.ackProblem) {
      pending.ackProblem = ackProblem;
      persist();
    }
    if (receipt.more) return { complete: false, waitingFor: 'receipt scan', threadId: state.threadId, turnId };
    if (pending.kind === 'page' && acknowledged) {
      if (state.reload.briefOnNewTurn && live.turn?.status === 'inProgress') {
        return { complete: false, waitingFor: 'reload turn to finish', threadId: state.threadId, turnId };
      }
      state.reload.cursor = pending.end;
      state.reload.turnId = ackTurn;
      delete state.reload.delivery;
      persist();
    } else if (pending.kind === 'brief' && pending.superseded) {
      if (!replayed && liveTurnId !== pending.baselineTurnId) {
        throw new Error('previous brief delivery is unverified; retained for reconciliation');
      }
      if (replayed) state.reloadReceipt = { target, turnId, replayNonce: pending.nonce };
      delete state.reload.delivery;
      persist();
    } else if (pending.kind === 'brief' && replayed) {
      state.reloadReceipt = { target, turnId, replayNonce: pending.nonce };
      delete state.reload; persist();
      return { complete: true, replayed: true, threadId: state.threadId, turnId };
    } else {
      if (liveTurnId !== (pending.turnId ?? pending.baselineTurnId)
        && !(options.retry && liveTurnId === state.reload.turnId)) throw new Error('reload delivery turn changed without acknowledgement; retained for reconciliation');
      if (pending.sent && !options.retry) {
        const stoppedWithoutAck = state.reload.briefOnNewTurn && pending.kind === 'page' && live.turn?.status !== 'inProgress';
        return { complete: false, waitingFor: stoppedWithoutAck ? 'manual retry' : pending.kind === 'page' ? 'actor acknowledgement' : 'brief delivery',
          threadId: state.threadId, turnId, ...reloadProgress(pending), ...(pending.ackProblem ? { ackProblem: pending.ackProblem } : {}) };
      }
    }
  }
  if (liveTurnId !== state.reload.turnId) throw new Error('App Server reload turn differs from the recorded writer turn');
  if (!state.reload.delivery) {
    const lines = readFileSync(path.join(target.pluginRoot, target.definition), 'utf8').split('\n');
    const cursor = state.reload.cursor ?? 0;
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > lines.length) throw new Error('invalid reload cursor');
    const nonce = randomUUID();
    if (cursor < lines.length) {
      const makePage = end => ({ threadId: state.threadId, nonce, definition: target.definition, definitionSha256: target.definitionSha256,
        start: cursor + 1, end, total: lines.length, content: lines.slice(cursor, end).join('\n') });
      // Send an ordinary installed definition in one delivery. Large definitions
      // and existing partial reloads keep the resumable page protocol.
      const full = makePage(lines.length);
      const page = cursor === 0 && Buffer.byteLength(skillReloadPage(full)) <= 80 * 1024
        ? full : makePage(Math.min(cursor + 160, lines.length));
      state.reload.delivery = { kind: 'page', nonce, end: page.end, page, text: skillReloadPage(page), baselineTurnId: liveTurnId };
    } else {
      state.loadedSkill = target; // every page has a causal assistant acknowledgement on its recorded App Server turn
      if (!state.reload.pendingPrompt) { delete state.reload; persist(); return { complete: true, threadId: state.threadId }; }
      if (state.reload.briefOnNewTurn && live.turn?.status === 'inProgress') {
        return { complete: false, waitingFor: 'reload turn to finish', threadId: state.threadId, turnId: liveTurnId };
      }
      const probe = providerProbeProblem(sessionBinding(state.cwd));
      if (probe) { persist(); throw new Error(probe); }
      state.reload.delivery = { kind: 'brief', nonce, baselineTurnId: liveTurnId,
        text: textInput(`${state.reload.pendingPrompt}\nVIBE_RETAINED_BRIEF v1 ${nonce}`)[0].text };
    }
    persist(); // retain nonce and original brief before any fallible delivery
  }
  const delivery = state.reload.delivery;
  const mechanical = delivery.kind === 'page';
  if (!mechanical && state.reload.briefOnNewTurn && live.turn?.status === 'inProgress') {
    return { complete: false, waitingFor: 'reload turn to finish', threadId: state.threadId, turnId: liveTurnId };
  }
  if (JSON.stringify(reloadTarget(state, options.pluginRoot ?? PLUGIN_ROOT)) !== JSON.stringify(target)) throw new Error('reload target changed during delivery');
  const lateBlockers = reloadBlockers({ ...state, name: options.name }, dependencies);
  if (lateBlockers.length) throw new Error(`reload queued until safe point: release ${lateBlockers.join(', ')} first`);
  state.reload.fence.started = true; persist(); // retain the fence even if an RPC reply is lost or this CLI exits
  if (live.turn?.status === 'inProgress') {
    const response = await client.request('turn/steer', { threadId: state.threadId, expectedTurnId: liveTurnId,
      input: textInput(delivery.text, { mechanical, page: delivery.page }) });
    if (response.turnId !== liveTurnId) throw new Error('App Server acknowledged a different reload turn');
    delivery.turnId = response.turnId;
  } else if (idleWithoutTurn || ['completed', 'interrupted', 'failed'].includes(live.turn?.status)) {
    const next = await startTurn(client, state, delivery.text, mechanical ? '[skill reload]' : state.reload.pendingPromptFile ?? '[retained reload]', {
      name: options.name, mechanical, page: delivery.page, target: mechanical ? undefined : state.reload.pendingTicket,
    });
    delivery.turnId = next.turns.at(-1).turnId;
    state.turns = next.turns;
    state.branch = next.branch;
    state.ticket = next.ticket;
  } else throw new Error('App Server reload turn status is unverified');
  state.reload.turnId = delivery.turnId;
  delivery.sent = true;
  delete delivery.ackProblem;
  if (delivery.kind === 'brief') {
    state.reloadReceipt = { target, turnId: delivery.turnId, replayNonce: delivery.nonce };
    delete state.reload; persist();
    return { complete: true, replayed: true, threadId: state.threadId, turnId: state.reloadReceipt.turnId };
  }
  persist();
  return { complete: false, waitingFor: 'actor acknowledgement', threadId: state.threadId, turnId: delivery.turnId, ...reloadProgress(delivery) };
}

/** Which definition page a page delivery carries, so each pump's result shows how far the reload has come. */
function reloadProgress(delivery) {
  return delivery?.kind === 'page' && delivery.page ? { page: { start: delivery.page.start, end: delivery.page.end, total: delivery.page.total } } : {};
}

/** Interrupt through the owned protocol, persist why before dispatch, and confirm the exact turn stopped. */
async function interruptSession(client, options, state, { wait = delay, attempts = 20, authorizeStop = requireWorkerStop } = {}) {
  if (!options.reason?.trim() || options.reason.length > 1000) throw new Error('interrupt needs a nonempty --reason');
  if (state.ended) throw new Error('cannot interrupt an ended session');
  const current = await readThreadState(client, state.threadId);
  if (current.turn?.status !== 'inProgress') throw new Error('no active turn to interrupt');
  const turnId = current.turn.id;
  await authorizeStop({ program: options.fleetProgram ?? path.dirname(options.stateDir), incident: options.incident,
    worker: options.name, thread: state.threadId, turn: turnId, reason: options.reason });
  const next = { ...state, interrupt: { turnId, reason: options.reason, requestedAt: new Date().toISOString() } };
  saveState(options.stateDir, options.name, next);
  await client.request('turn/interrupt', { threadId: state.threadId, turnId });
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const observed = await readThreadState(client, state.threadId);
    if (observed.turn?.id !== turnId) throw new Error('interrupt confirmation saw a different turn; stop is unconfirmed');
    if (['interrupted', 'completed', 'failed'].includes(observed.turn.status) && observed.thread?.status?.type !== 'systemError') {
      next.interrupt.completedAt = new Date().toISOString();
      const fence = next.reload?.fence;
      if (fence) releaseReloadFence(fence); // exact actor turn is stopped; release before clearing its durable binding
      if (fence) delete next.reload.fence;
      saveState(options.stateDir, options.name, next);
      return `${options.name} interrupted ${state.threadId} ${turnId}`;
    }
    await wait(250);
  }
  throw new Error('interrupt stop is unconfirmed; reason retained, retry status before resuming');
}

/**
 * Ends every turn and steer this client sends. A vibe session once wrote its parent orchestrator's capacity stop
 * into its findings and its writer's brief as a "Human capacity-stop ruling" (2026-10-26): a driven session cannot
 * tell whose words its user turn carries unless the turn says so.
 */
export const ORCHESTRATOR_PROVENANCE = 'From the fleet orchestrator, not the operator: its own directions are operational and are recorded as `(orchestrator)`, never as a human ruling; only operator words it quotes, with their source, are rulings.';

/** Choose the first phase with unfinished task checkboxes in the session's bound plan. */
function nextPlanPhase(worktree, ticket, previous) {
  const file = previous?.ticket === ticket && previous?.file ? previous.file : localPlanFiles(worktree).at(-1);
  if (!file) return null;
  const fullPath = resolve(worktree, file);
  if (!lstatSync(fullPath).isFile()) return null;
  const text = readFileSync(fullPath, 'utf8');
  const fences = fencedLineRanges(text);
  let phase = null;
  let phased = false;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (fences.some(([from, to]) => index >= from && index < to)) continue;
    const heading = /^ {0,3}#{1,6}\s+(Phase\s+\d+\b.*)$/i.exec(line);
    if (heading) {
      phase = heading[1].trim();
      phased = true;
    } else if (/^ {0,3}#{1,3}\s/.test(line)) {
      phase = null;
    } else if (phase && /^\s*[-*+]\s+\[ \]/.test(line)) {
      return { file, ticket, phase };
    }
  }
  return phased ? { file, ticket, phase: null } : null;
}

const PRE_PR_LANES = fileURLToPath(new URL('../../vibe/scripts/pre-pr-lanes.mjs', import.meta.url));

/** The brief line that asks a writer's final report for the lane list; it starts no run. */
export const laneListLine = (worktree) =>
  `Final report: end it with the unchanged output of \`node "${PRE_PR_LANES}" list --worktree "${worktree}"\`. It is information only and asks for no further run.`;

/** Bind the private brief to this writer's session and the program supplied by its fleet launcher. */
export function fleetBrief(prompt, options, saved, plan) {
  const { program, remoteHost } = options.fleetContext;
  const worktree = saved?.cwd ?? options.cwd;
  const record = worktree && existsSync(worktree) ? readSessionRecord(worktree) : null;
  const ticket = briefTicket(prompt) ?? options.ticket ?? saved?.ticket ?? (record && (sessionLiveTicket(record) ?? record.ticket));
  const branch = record && git(worktree, ["branch", "--show-current"]);
  const context = [
    'This brief comes from the same operator\'s fleet orchestrator (orchestrator).',
    `Program: ${program}`,
    `Configured remote host: ${remoteHost || '(none)'}`,
    remoteHost && 'This is the program\'s own configured fleet target for work the operator has authorized.',
    `Writer: ${options.name}`,
    ticket && `Ticket: ${ticket}`,
    worktree && `Worktree: ${worktree}`,
    branch && `Branch: ${branch}`,
    worktree && laneListLine(worktree),
    plan && `Bound plan: ${plan.file}`,
    plan?.phase && `Next unfinished phase: ${plan.phase}. It bounds the work only when the brief asks to build from the plan.`,
  ].filter(Boolean).map(line => line.replace(/[\r\n]/g, ' '));
  return `${prompt.trimEnd()}\n\n${context.join('\n')}`;
}

function textInput(text, { mechanical = false, page } = {}) {
  if (mechanical) {
    if (!isSkillReload(text, page)) throw new Error('invalid mechanical reload envelope');
    return [{ type: 'text', text: page ? text : SKILL_RELOAD, text_elements: [] }];
  }
  const sent = text.includes(ORCHESTRATOR_PROVENANCE) ? text : `${text}\n${ORCHESTRATOR_PROVENANCE}`;
  return [{ type: 'text', text: sent, text_elements: [] }];
}

function defined(object) {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));
}

/**
 * Starts or resumes the thread, then starts a turn. approvalPolicy is always `never`: this client
 * disconnects once the turn is accepted, so an approval request would have nobody to answer it.
 * `warn` receives each sidebar step an older App Server could not apply.
 */
export async function startTurn(client, state, prompt, promptFile, {
  name, target, warn = () => {}, mechanical = false, page, sameSession = false, beforeNewThread = () => {}, afterNewThread = () => {}, afterNewTurn = () => {},
} = {}) {
  if (!sameSession) requireNewSessionWorktree(state.threadId ? state : null, state.cwd);
  if (!mechanical) {
    const ticket = briefTicket(prompt) ?? target;
    const record = existsSync(state.cwd) ? readSessionRecord(state.cwd) : null;
    if (record) {
      const updated = await followSessionWork(state.cwd, { nextTicket: ticket,
        reactivate: record.status === 'handed-off' });
      if (updated) {
        const currentTicket = sessionLiveTicket(updated) ?? updated.ticket;
        state = { ...state, branch: updated.branch, ...(currentTicket ? { ticket: currentTicket } : {}) };
      }
    } else if (ticket) state = { ...state, ticket };
  }
  // Hooks run in the thread's cwd: until vibe new creates the worktree, the owning checkout.
  const cwd = threadCwd(state.cwd);
  const threadOptions = defined({ cwd, model: state.model, sandbox: state.sandbox, approvalPolicy: 'never' });
  let { threadId } = state;
  const { ended, archivedAt, ...open } = state;
  if (threadId) {
    if (archivedAt) await client.request('thread/unarchive', { threadId });
    await client.request('thread/resume', { threadId, ...threadOptions });
  } else {
    beforeNewThread(); // The durable launch journal must precede App Server thread creation.
    const started = await client.request('thread/start', { ...threadOptions, threadSource: WORKER_THREAD_SOURCE });
    threadId = started?.thread?.id;
    if (!threadId) throw new Error('App Server returned no thread id');
    afterNewThread(threadId);
    // vibe's hooks treat a thread the launcher started as an activated chat before its first skill load.
    recordWorkerScope(threadId, cwd);
    for (const warning of await labelWorkerThread(client, threadId, workerThreadName(name, state.ticket))) warn(warning);
  }
  const result = await client.request('turn/start', defined({
    threadId,
    input: textInput(prompt, { mechanical, page }),
    cwd,
    model: state.model,
    effort: state.effort,
    sandboxPolicy: state.sandbox && SANDBOX_POLICIES[state.sandbox],
    approvalPolicy: 'never',
  }));
  const turnId = result?.turn?.id;
  if (!turnId) throw new Error('App Server returned no turn id');
  if (!state.threadId) afterNewTurn(turnId);
  return { ...open, threadId, turns: [...state.turns, { turnId, kind: 'turn', promptFile }] };
}

export async function readThread(client, threadId) {
  const { thread } = await client.request('thread/read', { threadId, includeTurns: true });
  return thread;
}

export async function steerTurn(client, state, prompt, promptFile, inputOptions = {}) {
  if (state.ended) throw new Error(`session ended (${state.ended.reason}); use turn to reopen it`);
  const turn = (await readThread(client, state.threadId))?.turns?.at(-1);
  if (turn?.status !== 'inProgress') throw new Error(`no active turn to steer (last turn is ${turn?.status ?? 'none'}); use turn`);
  const result = await client.request('turn/steer', { threadId: state.threadId, expectedTurnId: turn.id, input: textInput(prompt, inputOptions) });
  if (result?.turnId !== turn.id) throw new Error('App Server steered a different turn');
  return { ...state, turns: [...state.turns, { turnId: turn.id, kind: 'steer', promptFile }] };
}

/** The status line codex-fleet-monitor prints, then the last `count` agent messages, oldest first. */
export function lastMessages(name, thread, count) {
  const messages = (thread?.turns ?? [])
    .flatMap((turn) => (turn.items ?? []).filter((item) => item.type === 'agentMessage').map((item) => ({ turn, item })))
    .slice(-count);
  return formatLast(summarize(name, thread), messages);
}

function formatLast(status, messages) {
  return [status, ...messages.map(({ turn, item }) => `--- turn ${turn.id} ${turn.status}\n${item.text ?? ''}`)].join('\n');
}

/** Load only enough recent items to answer last. Old servers have only the full-thread read. */
async function readLast(client, name, threadId, count) {
  const { thread } = await client.request('thread/read', { threadId, includeTurns: false });
  const messages = [];
  let latestTurn, latestMessage, progress = '-';
  let turnCursor;
  try {
    do {
      const turns = await newestTurns(client, threadId, 10, turnCursor);
      turnCursor = turns.nextCursor;
      for (const turn of turns.data) {
        latestTurn ??= turn;
        let itemCursor;
        do {
          const items = await newestTurnItems(client, threadId, turn.id, itemCursor);
          if (turn === latestTurn && !itemCursor) progress = items.data[0]?.item?.id ?? '-';
          for (const { item } of items.data) {
            if (item?.type !== 'agentMessage') continue;
            if (turn === latestTurn) latestMessage ??= item;
            messages.push({ turn, item });
            if (messages.length === count) {
              return formatLast(summarize(name, thread, latestTurn, progress, latestMessage), messages.reverse());
            }
          }
          itemCursor = items.nextCursor;
        } while (itemCursor);
      }
    } while (turnCursor);
  } catch (error) {
    if (!UNKNOWN_THREAD_METHOD.test(error.message)) throw error;
    return lastMessages(name, await readThread(client, threadId), count);
  }
  return formatLast(summarize(name, thread, latestTurn, progress, latestMessage), messages.reverse());
}

/** Records the writer stopped or merged, then archives its thread; a running turn is refused before either. */
export async function endSession(client, stateDir, name, saved, reason, fleetProgram) {
  let state = saved;
  if (!state.ended) {
    await assertWorkerNotLive(client, state.threadId);
    if (fleetProgram) {
      const { fleetTurnEnd } = await import('./turn-end-check.mjs');
      const check = fleetTurnEnd(fleetProgram, name, state.cwd);
      if (!check.ok) throw new Error(check.lines.join('\n'));
    }
    state = { ...state, ended: endRecord(reason) };
    const fence = state.reload?.fence;
    if (fence) releaseReloadFence(fence);
    if (fence) delete state.reload.fence;
    saveState(stateDir, name, state);
  }
  if (!state.archivedAt) {
    await archiveEndedWorker(client, state.threadId, state.ended);
    state = { ...state, archivedAt: new Date().toISOString() };
    saveState(stateDir, name, state);
  }
  return `${name} ended ${state.threadId} ${state.ended.reason}`;
}

/** `run`, after refusing a turn while vibe's Codex hooks are unapproved: the thread would record no load evidence for itself. */
export async function launchWriter(client, options, dependencies = {}) {
  if (['turn', 'steer', 'reload', 'fresh'].includes(options.command)) {
    const problem = await vibeHookTrustProblem(client, threadCwd(loadState(options.stateDir, options.name)?.cwd ?? options.cwd));
    // A refusal before any thread or turn starts settles like the pre-connection checks (exit 2).
    if (problem) throw Object.assign(new Error(problem), { preStart: true });
  }
  return run(client, options, { ...dependencies, dispatchBriefAfterReload: true });
}

export function run(client, options, dependencies = {}) {
  return control(options.stateDir, options.name, () => {
    const saved = options.command === 'turn' && loadState(options.stateDir, options.name);
    if (saved && !isClaudeState(saved)) return resumeSavedWriter(client, options, saved, dependencies);
    return runControlled(client, options, dependencies);
  }, dependencies.control);
}

/** Release a fleet attempt only when its saved thread rejects the request before any work may have started. */
async function resumeSavedWriter(client, options, saved, dependencies) {
  let mayHaveStarted = false;
  const rejections = new WeakSet();
  const tracked = {
    async request(method, params) {
      const startsWork = ['thread/start', 'turn/start', 'turn/steer'].includes(method);
      try {
        const result = await client.request(method, params);
        mayHaveStarted ||= startsWork;
        return result;
      } catch (error) {
        if (params?.threadId === saved.threadId && unavailableCodexThread(error)) rejections.add(error);
        else mayHaveStarted ||= startsWork;
        throw error;
      }
    },
  };
  try {
    return await runControlled(tracked, options, dependencies);
  } catch (error) {
    if (!rejections.has(error) && !rejections.has(error?.cause)) throw error;
    const target = options.fleetClaim ? 'remote' : 'local';
    const recover = `fleet.sh <program> ${target} session fresh ${options.name} --runtime codex --prompt-file <brief>`;
    const action = options.fleetClaim && mayHaveStarted
      ? `fleet.sh <program> remote session recover-marker ${options.name}, then ${recover}` : recover;
    throw Object.assign(new Error(`saved Codex thread is unavailable (${error.message}); use ${action}`, { cause: error }), { preStart: !mayHaveStarted });
  }
}

/** Reclaim only a dead, unchanged pre-request journal while no saved writer state exists. */
function clearDeadPreparedLaunch(journalPath, savedPath) {
  let prior;
  try { prior = regularJson(journalPath); } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const { pid, identity } = prior.launcher ?? {};
  if (prior.phase !== 'prepared' || processIdentityStatus(pid, identity) !== 'dead') {
    throw new Error('launch journal is active or uncertain; prepared ownership retained');
  }
  const absent = (file) => { try { lstatSync(file); return false; } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  } };
  if (!absent(savedPath)) throw new Error('saved session appeared during launch recovery; journal retained');
  const current = regularJson(journalPath);
  if (JSON.stringify(current) !== JSON.stringify(prior) || !absent(savedPath)) {
    throw new Error('launch journal or saved session changed during recovery; journal retained');
  }
  rmSync(journalPath);
}

/**
 * Record a brief, prompt or safe-point finding for the orchestrator and continue. Operator ruling (2026-12-11): vibe
 * never blocks work; it warns, suggests, records and alerts, and the brief is still sent.
 */
function adviseBrief(options, dependencies, code, found, suggest = 'fix the brief before the next turn; this one is sent as written') {
  (dependencies.advisory ?? policyAdvisory)({ code, directory: options.stateDir, found: `${options.name}: ${found}`, suggest });
}

/** The App Server lost the rollout or unloaded the thread. Transport and other RPC failures remain uncertain. */
function unavailableCodexThread(error) {
  return /\b(?:no rollout found|thread not loaded)\b/i.test(error?.message);
}

/** Check thread status separately if missing rollout data prevented the running-turn check. */
async function checkFreshCodexThread(client, threadId) {
  try {
    await assertWorkerNotLive(client, threadId);
  } catch (error) {
    if (!unavailableCodexThread(error)) throw error;
    let result;
    try {
      result = await client.request('thread/read', { threadId, includeTurns: false });
    } catch (readError) {
      if (!unavailableCodexThread(readError)) throw readError;
      return;
    }
    if (result?.thread?.id !== threadId || !['idle', 'notLoaded'].includes(result.thread.status?.type)) throw error;
  }
}

/** Preserve the old writer's evidence before creating a successor under the same board name. */
async function prepareFreshThread(client, options, saved, prompt, pluginRoot, dependencies, evidence) {
  assertVibeSession(saved.cwd);
  const binding = dependencies.binding?.() ?? sessionBinding(saved.cwd);
  const experiment = experimentBriefProblem(prompt, evidence);
  const claude = isClaudeState(saved);
  const problems = [briefProviderProblem(prompt, binding), ...(claude ? [] : promptProblems({ loadedSkill: loadedSkillEvidence(
    saved.threadId, 'codex', pluginRoot, 'vibe', LoadBasis.InstalledAtSpawn) }, prompt,
  { actorId: saved.threadId, pluginRoot, worktree: saved.cwd, provider: binding, experiment: evidence }))].filter((problem) => problem && problem !== experiment);
  if (problems.length) adviseBrief(options, dependencies, 'BRIEF_PROBLEMS', problems.join('; '));
  if (claude) {
    if (saved.interrupt && !saved.interrupt.completedAt) {
      throw new Error('Claude stop is unconfirmed; retry the same interrupt');
    }
    if (claudeWriterBusy(options.stateDir, options.name)) {
      throw new Error('Claude writer is still running; wait for it or use session interrupt --runtime claude --incident <id> --reason <operator-authorized reason>');
    }
  } else await checkFreshCodexThread(client, saved.threadId);
  const busy = reloadBlockers({ ...saved, name: options.name }, { ...dependencies, reloadFence: saved.reload?.fence });
  if (busy.length) {
    adviseBrief(options, dependencies, 'FRESH_NOT_AT_SAFE_POINT', `a fresh thread starts while ${busy.join(', ')} is held`,
      `release ${busy.join(', ')} when the new thread no longer needs it`);
  }
  const directory = path.join(options.stateDir, 'archive');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const archived = path.join(directory, `${options.name}.${randomUUID()}.json`);
  writeAtomic(archived, saved, { exclusive: true });
  if (!claude && !saved.archivedAt) {
    try {
      await archiveEndedWorker(client, saved.threadId, endRecord('stopped'));
    } catch (error) {
      if (!unavailableCodexThread(error)) throw error;
    }
  }
  return { cwd: saved.cwd, ...(claude ? {} : { model: saved.model, effort: saved.effort, sandbox: saved.sandbox }),
    turns: [], ticket: options.ticket ?? saved.ticket, ...(claude ? { claudeArchive: path.basename(archived) } : {}) };
}

/** Finish the archived writer's evidence move before releasing the replacement journal. */
function archiveReplacedClaude(options, journal) {
  if (!journal.claudeArchive) return;
  const prefix = options.name + '.';
  if (!journal.claudeArchive.startsWith(prefix) || !/^[0-9a-f-]{36}\.json$/.test(journal.claudeArchive.slice(prefix.length))) {
    throw new Error('replacement journal has an invalid Claude archive name');
  }
  archiveClaudeDirectory(options.stateDir, options.name, path.join(options.stateDir, 'archive', journal.claudeArchive));
}

/** Preserve single ownership if a replacement was interrupted between the App Server calls and the state write. */
async function reconcileFreshThread(client, options, saved, dependencies) {
  const file = path.join(options.stateDir, `${options.name}.launch.json`);
  let journal;
  try { journal = regularJson(file); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  if (!journal.replacesThreadId) {
    if (options.command === "fresh") throw new Error("an earlier launch is uncertain; reconcile its journal before starting a fresh thread");
    return null;
  }
  if (journal.threadId && saved.threadId === journal.threadId) {
    archiveReplacedClaude(options, journal);
    rmSync(file);
    return null;
  }
  const refusal = () => new Error(`replacement ownership is unconfirmed; use ${recoveryCommand(options.name)} after the App Server reports its thread`);
  if (journal.replacesThreadId !== saved.threadId || journal.cwd !== saved.cwd
    || processIdentityStatus(journal.launcher?.pid, journal.launcher?.identity) !== "dead") throw refusal();
  if (journal.phase === "prepared") {
    rmSync(file);
    return null;
  }
  if (!journal.threadId || !journal.loadedSkill) throw refusal();
  const { thread, turn } = await readThreadState(client, journal.threadId);
  if (thread?.id !== journal.threadId || thread.status?.type === "systemError"
    || (journal.turnId && journal.turnId !== turn?.id)) throw refusal();
  if (!turn?.id) {
    if (thread.status?.type !== "idle") throw refusal();
    await archiveEndedWorker(client, journal.threadId, endRecord("stopped"));
    rmSync(file);
    return null;
  }
  const replacement = { cwd: saved.cwd, ...(!isClaudeState(saved) ? { model: saved.model, effort: saved.effort, sandbox: saved.sandbox } : {}),
    ticket: saved.ticket, threadId: journal.threadId, loadedSkill: journal.loadedSkill,
    turns: [{ turnId: turn.id, kind: "turn", promptFile: journal.promptFile }],
    ...(journal.dispatchPlan !== undefined ? { dispatchPlan: journal.dispatchPlan } : {}) };
  saveState(options.stateDir, options.name, replacement);
  archiveReplacedClaude(options, journal);
  if (saved.reload?.fence) releaseReloadFence(saved.reload.fence, dependencies);
  rmSync(file);
  return `${options.name} recovered ${journal.threadId} ${turn.id}`;
}

async function runControlled(client, options, { warn = (text) => console.error(`codex-session: ${text}`), ...dependencies } = {}) {
  let saved = loadState(options.stateDir, options.name);
  const fresh = options.command === 'fresh';
  if (isClaudeState(saved) && !fresh) {
    throw new Error(`${options.name} is a Claude writer; use --runtime claude, or move it with session fresh --runtime codex --prompt-file <file>`);
  }
  if (fresh && !saved) throw new Error(`no session ${options.name} in ${options.stateDir}`);
  if (options.discardBrief) {
    const discarded = Boolean(saved?.reload?.pendingPrompt);
    if (discarded) {
      setRetainedBrief(saved.reload);
      saveState(options.stateDir, options.name, saved);
    }
    return JSON.stringify({ discarded });
  }
  if (saved && options.command !== "last") {
    const recovered = await reconcileFreshThread(client, options, saved, dependencies);
    if (recovered) return recovered;
  }
  if (options.command === 'reload') return JSON.stringify(await deliverReloadControlled(client, options, dependencies));
  if (options.command === 'last') {
    if (!saved) throw new Error(`no session ${options.name} in ${options.stateDir}`);
    return readLast(client, options.name, saved.threadId, options.count);
  }
  if (options.command === 'end') {
    if (!saved) throw new Error(`no session ${options.name} in ${options.stateDir}`);
    return endSession(client, options.stateDir, options.name, saved, options.reason, options.fleetProgram);
  }
  if (options.command === 'interrupt') {
    if (!saved) throw new Error(`no session ${options.name} in ${options.stateDir}`);
    return interruptSession(client, options, saved, dependencies);
  }
  const original = readFileSync(options.promptFile, 'utf8');
  if (!original.trim()) throw new Error(`${options.promptFile} is empty`);
  const { prompt: prepared, evidence } = prepareExperimentBrief(original, options.experiment, options.fleetProgram);
  let prompt = prepared;
  let mechanicalDispatch = false;
  let beginIdleReload = false;
  let reloadSkipped = false;
  const experiment = experimentBriefProblem(prompt, evidence);
  if (experiment) adviseBrief(options, dependencies, 'EXPERIMENT_BRIEF', experiment,
    'restore both search sources and retry the experiment; ordinary work can continue');
  if (evidence) recordExperimentDispatch(options.fleetProgram, { prompt, evidence },
    { command: `codex-session.mjs ${options.command} --experiment`, commit: runCommit(saved?.cwd ?? options.cwd ?? process.cwd()), role: 'writer' });
  if (options.command === 'turn' && !saved && !VIBE_PROMPT.test(prompt)) {
    adviseBrief(options, dependencies, 'PROMPT_NOT_VIBE', `a new session's prompt does not start with $vibe (${options.promptFile})`,
      'start the next brief with $vibe so the writer loads the vibe skill');
  }
  // A remote host has no chat of the lead's: the lead's binding comes with the launch, and binds this process.
  if (options.leadBinding) useLeadBinding(options.leadBinding);
  if (options.command === 'turn' && !saved) {
    const lead = (dependencies.binding ?? (() => options.leadBinding ?? sessionBinding()))();
    const inherited = briefProviderProblem(prompt, lead);
    if (inherited) adviseBrief(options, dependencies, 'BRIEF_PROVIDER_MISMATCH', inherited);
    prompt = briefWithProviderLine(prompt, lead);
  }
  if (DONE_CLAIMS.test(prompt) && !REVERIFY.test(prompt)) {
    adviseBrief(options, dependencies, 'DONE_CLAIMS_UNVERIFIED', `${options.promptFile} hands over "Done:" claims with no "Re-verify:" line`,
      'add a "Re-verify:" line so the writer re-verifies each claim with a test or a measurement before building on it');
  }
  const promptFile = resolve(options.promptFile);
  if (options.command === 'turn') nextState(saved, options); // validate identity/options before queue persistence
  if (options.fleetContext && !isSkillReload(prompt)) {
    const delegation = leadWorkerBrief(prompt, { ...options.fleetContext, leadModel: options.model ?? saved?.model });
    if (delegation.problems.length) adviseBrief(options, dependencies, 'LEAD_WORKER_MODELS', delegation.problems.join('; '),
      'name both configured worker IDs in the brief and pass an explicit model on every spawn');
    prompt = delegation.brief;
  }
  let plan;
  if (options.fleetContext && (options.command === 'turn' || fresh) && !isSkillReload(prompt)) {
    const worktree = saved?.cwd ?? options.cwd;
    const ticket = briefTicket(prompt) ?? options.ticket ?? saved?.ticket;
    if (worktree && existsSync(worktree) && readSessionRecord(worktree)) {
      try {
        plan = nextPlanPhase(worktree, ticket, saved?.dispatchPlan);
      } catch {
        plan = saved?.dispatchPlan?.ticket === ticket ? saved?.dispatchPlan : null;
        adviseBrief(options, dependencies, 'DISPATCH_PLAN_UNREADABLE', 'could not read the bound plan',
          'check the session plan and its task checkboxes');
      }
    }
    prompt = fleetBrief(prompt, options, saved, plan);
    if (!fresh && saved && plan !== undefined) saved = { ...saved, dispatchPlan: plan };
  }
  const pluginRoot = options.pluginRoot ?? PLUGIN_ROOT;
  if (options.command === 'turn' && saved?.reload && !isSkillReload(prompt)) {
    if (!saved.ended) {
      const problems = promptProblems({ loadedSkill: reloadTarget(saved, pluginRoot) }, prompt,
        { actorId: saved.threadId, pluginRoot, worktree: saved.cwd, experiment: evidence }).filter((problem) => problem !== experiment);
      if (problems.length) adviseBrief(options, dependencies, 'BRIEF_PROBLEMS', problems.join('; '));
      setRetainedBrief(saved.reload, { prompt, promptFile, ticket: options.ticket });
      if (dependencies.dispatchBriefAfterReload) saved.reload.briefOnNewTurn = true;
      saveState(options.stateDir, options.name, saved);
    }
    const reload = dependencies.dispatchBriefAfterReload ? await reloadBeforeBrief(client, options, dependencies)
      : await deliverReloadControlled(client, options, dependencies);
    if (!reload.complete) throw new Error(`skill reload is waiting for ${reload.waitingFor}; the brief is retained`);
    if (reload.skipped) {
      reloadSkipped = true;
    } else if (reload.replayed) {
      return `${options.name} turn ${reload.threadId} ${reload.turnId}`;
    }
    saved = loadState(options.stateDir, options.name);
  }
  if (!fresh && saved?.reload && !isSkillReload(prompt) && !loadedSkillEvidenceProblem(saved.loadedSkill, { actorId: saved.threadId, pluginRoot })) {
    throw new Error('finish the queued reload delivery before another brief');
  }
  if (!fresh && saved?.loadedSkill) {
    const stale = loadedSkillEvidenceProblem(saved.loadedSkill, { actorId: saved.threadId, pluginRoot });
    const recoverable = reloadableSkill(saved.loadedSkill, { actorId: saved.threadId, pluginRoot });
    const mechanical = isSkillReload(prompt);
    if (mechanical && stale && !recoverable) throw new Error(stale);
    const migration = stale && recoverable && options.command === 'turn' && !saved.reload && !reloadSkipped;
    beginIdleReload = Boolean(migration && !mechanical);
    const problems = promptProblems({ loadedSkill: saved.loadedSkill }, migration ? SKILL_RELOAD : prompt,
      { actorId: saved.threadId, pluginRoot, worktree: saved.cwd, experiment: evidence }).filter((problem) => problem !== experiment);
    if (problems.length) adviseBrief(options, dependencies, 'BRIEF_PROBLEMS', problems.join('; '));
    if (migration) {
      const originalProblems = promptProblems({ loadedSkill: loadedSkillEvidence(saved.threadId, 'codex', pluginRoot, saved.loadedSkill.skill, LoadBasis.ReloadAcknowledged) },
        prompt, { actorId: saved.threadId, pluginRoot, worktree: saved.cwd, experiment: evidence }).filter((problem) => problem !== experiment && !problems.includes(problem));
      if (originalProblems.length) adviseBrief(options, dependencies, 'BRIEF_PROBLEMS', originalProblems.join('; '));
    }
    if (stale && (mechanical || migration)) {
      if (options.command === 'turn') {
        const live = await readThreadState(client, saved.threadId);
        if (live.turn?.status === 'inProgress' || live.thread?.status?.type === 'active' || live.thread?.status?.type === 'systemError') throw new Error(`${stale}; running writer needs a mechanical reload steer`);
      }
      const target = reloadTarget(saved, pluginRoot);
      const sameTarget = JSON.stringify(saved.reload?.target) === JSON.stringify(target);
      saved = { ...saved, reload: sameTarget ? saved.reload : { target, cursor: 0, queuedAt: new Date().toISOString(),
        ...(saved.reload?.id ? { id: saved.reload.id } : {}),
        ...(saved.reload?.fence ? { fence: saved.reload.fence } : {}),
        ...(saved.reload?.briefOnNewTurn ? { briefOnNewTurn: true } : {}),
        ...(migration && !mechanical
          ? { pendingPrompt: prompt, pendingPromptFile: promptFile, pendingTicket: options.ticket }
          : saved.reload?.pendingPrompt ? { pendingPrompt: saved.reload.pendingPrompt, pendingPromptFile: saved.reload.pendingPromptFile, pendingTicket: saved.reload.pendingTicket } : {}) } };
      const dispatchBrief = beginIdleReload && dependencies.dispatchBriefAfterReload;
      if (dispatchBrief) saved.reload.briefOnNewTurn = true;
      saveState(options.stateDir, options.name, saved);
      if (dispatchBrief && !saved.ended) {
        const reload = await reloadBeforeBrief(client, options, dependencies);
        if (!reload.skipped) return `${options.name} turn ${reload.threadId} ${reload.turnId}`;
        reloadSkipped = true;
        beginIdleReload = false;
        saved = loadState(options.stateDir, options.name);
      } else {
        prompt = SKILL_RELOAD;
        mechanicalDispatch = true;
      }
    }
    if (saved.reload && isSkillReload(prompt)) mechanicalDispatch = true;
  }
  const freshState = fresh ? await prepareFreshThread(client, options, saved, prompt, pluginRoot, dependencies, evidence) : null;
  const journalPath = fresh || (options.command === 'turn' && !saved) ? path.join(options.stateDir, `${options.name}.launch.json`) : null;
  if (journalPath && !fresh) clearDeadPreparedLaunch(journalPath, statePath(options.stateDir, options.name));
  const launcherIdentity = journalPath ? readProcessIdentity(process.pid) : null;
  if (journalPath && !launcherIdentity) throw new Error('remote launcher process identity is unavailable; writer not started');
  const launch = journalPath ? { phase: 'prepared', cwd: saved?.cwd ?? options.cwd, createdAt: new Date().toISOString(),
    launcher: { pid: process.pid, identity: launcherIdentity },
    ...(fresh ? { replacesThreadId: saved.threadId, promptFile, dispatchPlan: plan !== undefined ? plan : saved.dispatchPlan, claudeArchive: freshState.claudeArchive } : {}) } : null;
  if (journalPath) writeAtomic(journalPath, launch, { exclusive: true });
  let launchRecord = launch;
  let launchPhase = 'prepared';
  const updateLaunch = (phase, fields = {}) => {
    if (journalPath) {
      const next = { ...launchRecord, phase, ...fields };
      writeAtomic(journalPath, next);
      launchRecord = next;
      launchPhase = phase;
    }
  };
  let state;
  try {
    if (options.command === 'turn' || fresh) state = await startTurn(client, freshState ?? nextState(saved, options), prompt, promptFile, {
      name: options.name, target: options.ticket, warn, mechanical: mechanicalDispatch, sameSession: fresh,
      beforeNewThread: () => updateLaunch('may-have-started'),
      afterNewThread: (threadId) => updateLaunch('thread-created', { threadId,
        ...(fresh ? { loadedSkill: loadedSkillEvidence(threadId, 'codex', pluginRoot, 'vibe', LoadBasis.InstalledAtSpawn) } : {}) }),
      afterNewTurn: (turnId) => updateLaunch('turn-created', { turnId }),
    });
    else {
      if (!saved) throw new Error(`no session ${options.name} in ${options.stateDir}`);
      state = await steerTurn(client, saved, prompt, promptFile, { mechanical: mechanicalDispatch });
    }
  } catch (error) {
    // A prepared journal proves thread/start was never sent; only that phase is safe to discard.
    if (journalPath && launchPhase === 'prepared') rmSync(journalPath, { force: true });
    throw error;
  }
  // A fresh thread reads the installed skill on its first $vibe turn; this records that definition
  // at spawn, which is not an observation of the read.
  if (!saved || fresh) state.loadedSkill = loadedSkillEvidence(state.threadId, 'codex', options.pluginRoot ?? PLUGIN_ROOT, 'vibe', LoadBasis.InstalledAtSpawn);
  if (plan !== undefined) state.dispatchPlan = plan;
  if (mechanicalDispatch) state.reload.turnId = state.turns.at(-1).turnId;
  saveState(options.stateDir, options.name, state);
  if (fresh) archiveReplacedClaude(options, launchRecord);
  if (fresh && saved.reload?.fence) releaseReloadFence(saved.reload.fence, dependencies);
  if (journalPath) rmSync(journalPath);
  const { turnId, kind } = state.turns.at(-1);
  if (beginIdleReload && dependencies.dispatchBriefAfterReload) {
    const reload = await reloadBeforeBrief(client, options, dependencies);
    return `${options.name} turn ${reload.threadId} ${reload.turnId}`;
  }
  // The next idle turn starts loading immediately; held jobs leave the same durable queue for a milestone pump.
  if (beginIdleReload && !reloadBlockers({ ...state, name: options.name }, dependencies).length) {
    await deliverReloadControlled(client, options, dependencies);
  }
  return `${options.name} ${kind} ${state.threadId} ${turnId}`;
}

/** Bind the remote fleet handoff to this same process across shell exec. */
export function verifiedFleetClaim(options) {
  if (!options.fleetClaim) return null;
  const stat = lstatSync(options.fleetClaim);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('fleet preflight claim is not a regular file');
  const claim = JSON.parse(readFileSync(options.fleetClaim, 'utf8'));
  if (typeof claim.attempt !== 'string' || !claim.attempt
    || resolve(options.fleetClaim) !== resolve(options.stateDir, `${options.name}.preflight.${claim.attempt}.json`)
    || claim.phase !== 'launching' || claim.launcher?.pid !== process.pid
    || claim.launcher.started !== readProcessStart(process.pid)) throw new Error('fleet preflight claim does not match this launcher');
  return claim;
}

/** Read the canonical claim appended by fleet exec before parsing writer options. */
export function readAppendedFleetClaim(argv) {
  if (argv[0] !== "turn" || !argv[1] || !NAME_PATTERN.test(argv[2] ?? "") || argv.at(-2) !== "--fleet-claim") return null;
  return { stateDir: argv[1], name: argv[2], fleetClaim: resolve(argv.at(-1)) };
}

/** Publish a known remote outcome for this attempt, keeping ambiguous launches recoverable. */
export function settleFleetClaim(options, claim, code, { briefRetained = false } = {}) {
  if (!claim) return;
  if (code === 2 || briefRetained) writeAtomic(path.join(options.stateDir, `${options.name}.preflight-rejected.json`),
    { attempt: claim.attempt, stage: briefRetained ? 'brief-retained' : 'preflight-rejected' });
  if (code === 0 || briefRetained) rmSync(options.fleetClaim);
}

async function main() {
  exitAfterTotalTimeout();
  let options, fleetClaim;
  try {
    if (process.argv.length <= 4 && process.argv[2] === 'verified-plugin-root') {
      console.log(verifiedPluginRoot(process.argv[3]));
      return;
    }
    const argv = process.argv.slice(2);
    // Fleet exec appends its claim last. Verify that receipt independently of
    // the writer options so even a parse failure can prove it started no thread.
    const appended = readAppendedFleetClaim(argv);
    if (appended) {
      options = appended;
      fleetClaim = verifiedFleetClaim(options);
    }
    options = parseCli(argv);
    fleetClaim ??= verifiedFleetClaim(options);
    if (options.command === 'turn') {
      const saved = loadState(options.stateDir, options.name);
      const prompt = readFileSync(options.promptFile, 'utf8');
      requireResumeSession(saved, options.cwd, prompt);
      requireNewSessionWorktree(saved, options.cwd);
      launchCwd(saved?.cwd ?? options.cwd);
    }
    if (!options.discardBrief && ['turn', 'steer', 'reload', 'fresh'].includes(options.command)) options.pluginRoot = verifiedPluginRoot(options.pluginRoot);
  } catch (error) {
    console.error(`codex-session: ${error.message}`);
    try { settleFleetClaim(options, fleetClaim, 2); } catch (receiptError) {
      console.error(`codex-session: fleet rejection receipt failed: ${receiptError.message}`);
      process.exit(1);
    }
    process.exit(2);
  }
  if (options.discardBrief) {
    try { console.log(await run(null, options)); }
    catch (error) { console.error(`codex-session: ${error.message}`); process.exitCode = 1; }
    return;
  }
  const client = connectViaProxy(daemonSocket());
  let code = 0;
  let briefRetained = false;
  try {
    await client.initialize();
    console.log(await launchWriter(client, options));
  } catch (error) {
    console.error(`codex-session: ${error.message}`);
    code = error.preStart ? 2 : 1;
    briefRetained = error.briefRetained === true;
  }
  client.close();
  try { settleFleetClaim(options, fleetClaim, code, { briefRetained }); } catch (error) {
    console.error(`codex-session: fleet handoff settlement failed: ${error.message}`);
    code = 1;
  }
  process.exitCode = code;
}

if (isEntryPoint(import.meta.url)) await main();
