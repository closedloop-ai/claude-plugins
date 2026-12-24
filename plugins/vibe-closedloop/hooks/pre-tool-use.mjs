#!/usr/bin/env node
// The vibe plugin's only PreToolUse hook. Each tool call is routed by tool_name
// to its guards, which run in this one process; their results merge as
// hook-dispatch.mjs describes. A new PreToolUse guard is a module added to a
// route here, never another hooks.json command.
//
// Usage (hook): reads the PreToolUse JSON on stdin; prints one decision or context object, or nothing.

import { appBinaryGuard } from "./app-binary-guard.mjs";
import { foregroundGuard } from "./foreground-guard.mjs";
import { eventCwd, deny, mergeResults, runGuards, runHookScript } from "./hook-dispatch.mjs";
import { applyHookOverride } from "./hook-override.mjs";
import { killGuard } from "./kill-guard.mjs";
import { mergeGuard } from "./merge-guard.mjs";
import { pauseGuard } from "./pause-guard.mjs";
import { observeSkillStart } from "./skill-start.mjs";
import { gitPushTargets, runsE2eScript, shellSafetyGuard } from "./shell-safety-guard.mjs";
import { conversationSkill } from "./hook-session-scope.mjs";
import { commandSegments } from "./command-segments.mjs";
import { commandCalls, ghPrAt } from "./command-calls.mjs";
import { advisePushExpectations } from "../lib/handoff/scripts/test-expectation-evidence.mjs";
import path from "node:path";
import { isEntryPoint } from "../shared/plugin-roots.mjs";

/**
 * The guards each tool runs, in order. A guard
 * marked `activated` runs only in a chat that activated vibe (activation.mjs); the others check their own
 * scope (a vibe worktree, a vibe or fleet conversation, or its startup record) before they act.
 */
export const PRE_TOOL_USE_ROUTES = Object.freeze({
  Bash: Object.freeze([
    { name: "kill-guard", run: killGuard, activated: true },
    { name: "foreground-guard", run: foregroundGuard },
    { name: "merge-guard", run: mergeGuard, activated: true },
    { name: "test-expectation-advice", run: pushExpectationAdvice, activated: true },
    { name: "shell-safety-guard", run: shellSafetyGuard, activated: true, guards: runsE2eScript },
    { name: "app-binary-guard", run: appBinaryGuard, activated: true },
    { name: "scratch-creation-guard", run: scratchCreationGuard },
  ]),
  SendMessage: Object.freeze([{ name: "pause-guard", run: pauseGuard, activated: true }]),
  Skill: Object.freeze([{ name: "skill-start", run: observeSkillStart }]),
});

/** The literal value of one option, written `--name value`, `--name=value`, `-n value` or `-nvalue`. */
function literalOption(words, valueAt, long, short) {
  for (const [index, word] of words.entries()) {
    if (word === long || word === short) return valueAt(index + 1);
    if (word.startsWith(`${long}=`)) return valueAt(index, word.slice(long.length + 1));
    if (word.startsWith(short) && !word.startsWith("--")) return valueAt(index, word.slice(short.length));
  }
  return null;
}

/** Raw Git push and `gh pr create` paths receive the same read-only expectation report as the owned publisher. */
export function pushExpectationAdvice(event, advise = advisePushExpectations) {
  const command = event?.tool_input?.command;
  if (typeof command !== "string" || !/\b(?:git|push|create)\b/.test(command)) return null;
  const messages = [];
  for (const { cwd, words, remote, valueAt } of commandCalls(command, eventCwd(event), { trackArguments: true })) {
    if (remote || !cwd || !words) continue;
    if (ghPrAt(words, "create") >= 0) {
      const base = literalOption(words, valueAt, "--base", "-B");
      try { messages.push(...advise(cwd, { head: "HEAD", ...(base ? { base: `origin/${base}` } : {}) })); }
      catch { messages.push("Test-expectation advice unavailable for this pull request"); }
      continue;
    }
    const targets = gitPushTargets(words.map((word, index) => valueAt(index) ?? word));
    if (!targets) continue;
    const worktree = targets.directories.reduce((root, directory) => path.resolve(root, directory), cwd);
    for (const ref of targets.refs) {
      try { messages.push(...advise(worktree, ref)); }
      catch { messages.push("Test-expectation advice unavailable for " + ref.head); }
    }
  }
  return messages.length ? { context: messages.join("\n") } : null;
}

/** The PreToolUse output for `event`, or null; `report(line)` receives each failing guard's error. */
export function preToolUse(event, report, _afterOutput, options) {
  const tool = event?.tool_name;
  const guards = typeof tool === "string" && Object.hasOwn(PRE_TOOL_USE_ROUTES, tool) ? PRE_TOOL_USE_ROUTES[tool] : [];
  const routed = tool === "Skill" && options?.runtime ? guards.map(guard => ({
    ...guard, run: input => guard.run(input, undefined, options.runtime),
  })) : guards;
  const results = runGuards(routed, event, report);
  const output = mergeResults("PreToolUse", results);
  return results.some(result => result.repairRequired) ? output : applyHookOverride(event, output, options);
}

/** Recognize a raw per-ticket PostgreSQL/perf/seed launch, never a Docker read. */
export function scratchCreationProblem(command, scope) {
  if (!['vibe', 'fleet-orchestrator'].includes(scope) || typeof command !== 'string') return null;
  const scratch = /\b(?:iss[-_]?\d+|scratch|postgres|postgresql|perf|seed|minio|ca-store)\b/i;
  for (const { words } of commandSegments(command, { expandShellPayloads: true })) {
    if (allowedSharedOrEphemeralRun(words)) continue;
    if (scratchDockerCreation(words).some((identity) => scratch.test(identity))) {
      return 'registered scratch stack required: use helpers.mjs scratch-run with owner, ticket, worktree and TTL before Docker creation';
    }
  }
  return null;
}

const RUN_VALUE_OPTIONS = new Set(['--name', '--env', '-e', '--volume', '-v', '--mount', '--network', '--label', '-l',
  '--publish', '-p', '--workdir', '-w', '--user', '-u', '--entrypoint', '--hostname', '-h', '--platform', '--env-file']);
const COMPOSE_VALUE_OPTIONS = new Set(['--project-name', '-p', '--file', '-f', '--profile', '--env-file', '--project-directory']);

function optionValue(words, index, options) {
  const word = words[index];
  if (!word?.startsWith('-')) return 0;
  if (word.includes('=')) return 1;
  return options.has(word) ? 2 : 1;
}

function runIdentities(words, actionAt) {
  const identities = [];
  for (let index = actionAt + 1; index < words.length;) {
    const word = words[index];
    if (word === '--name' && words[index + 1]) identities.push(words[index + 1]);
    else if (word?.startsWith('--name=')) identities.push(word.slice('--name='.length));
    const consumed = optionValue(words, index, RUN_VALUE_OPTIONS);
    if (consumed) { index += consumed; continue; }
    identities.push(word);
    break;
  }
  return identities;
}

function dockerRunAction(words) {
  if (path.basename(words[0] ?? '') !== 'docker') return -1;
  if (words[1] === 'run') return 1;
  if (words[1] === 'container' && words[2] === 'run') return 2;
  return -1;
}

function allowedSharedOrEphemeralRun(words) {
  const actionAt = dockerRunAction(words);
  if (actionAt < 0) return false;
  const detached = words.slice(actionAt + 1).some((word) => word === '--detach' || word === '--detach=true'
    || /^-[A-Za-z]*d[A-Za-z]*$/.test(word));
  if (!detached && words.slice(actionAt + 1).some((word) => word === '--rm' || word === '--rm=true')) return true;
  const identities = runIdentities(words, actionAt);
  return words.includes('-d') && identities.includes('postgres16') && identities.includes('postgres:16');
}

function composeIdentities(words, composeAt) {
  const identities = [];
  let actionAt = -1;
  for (let index = composeAt + 1; index < words.length;) {
    const word = words[index];
    if ((word === '--project-name' || word === '-p') && words[index + 1]) identities.push(words[index + 1]);
    else if (word?.startsWith('--project-name=')) identities.push(word.slice('--project-name='.length));
    if (['up', 'run', 'create'].includes(word)) { actionAt = index; break; }
    const consumed = optionValue(words, index, COMPOSE_VALUE_OPTIONS);
    index += consumed || 1;
  }
  if (actionAt < 0) return [];
  for (let index = actionAt + 1; index < words.length;) {
    const consumed = optionValue(words, index, COMPOSE_VALUE_OPTIONS);
    if (consumed) { index += consumed; continue; }
    identities.push(words[index]);
    index += 1;
    if (words[actionAt] === 'run') break;
  }
  return identities;
}

/** Creation identities only: image, explicit name, Compose project and service, never incidental paths or arguments. */
function scratchDockerCreation(words) {
  const executable = path.basename(words[0] ?? '');
  if (executable === 'docker-compose') return composeIdentities(words, 0);
  if (executable !== 'docker') return [];
  if (['run', 'create'].includes(words[1])) return runIdentities(words, 1);
  if (words[1] === 'container' && ['run', 'create'].includes(words[2])) return runIdentities(words, 2);
  if (words[1] === 'compose') return composeIdentities(words, 1);
  return [];
}

/** PreToolUse refusal for recognizable raw scratch starts in this conversation. */
function scratchCreationGuard(event) {
  const problem = scratchCreationProblem(event?.tool_input?.command, conversationSkill(event));
  return problem ? deny(problem) : null;
}

if (isEntryPoint(import.meta.url)) runHookScript("pre-tool-use", preToolUse);

/**
 * tracker's, so any MCP tool named for a write that sets a status is refused, and reads that filter by status are not.
 */
function writesStatus(event) {
  return typeof event?.tool_input?.status === "string" && WRITE_TOOL.test(String(event?.tool_name ?? ""));
}
