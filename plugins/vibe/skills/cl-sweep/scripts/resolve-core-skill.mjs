#!/usr/bin/env node

import { capturedJson } from "../../../lib/vibe/scripts/captured-json.mjs";
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { codexAppServerRequest } from "../../vibe/scripts/codex-app-server.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { BUNDLED_CODEX } from "../../vibe/scripts/plugin-cli.mjs";

const { harnessActor } = await vibeCore("lib/vibe/scripts/harness-identity.mjs");

const PROCESS_API = 'CLOSEDLOOP_APP_SERVER_CLIENT v1';
const CORE_ID = 'closedloop-core@closedloop-ai';
const SKILL_NAME = 'closedloop-core:gh-monitor-pr';
export const DISCOVERY_STAGE_TIMEOUT_MS = 20_000;
const CODEX_INVENTORY_TIMEOUT_MS = 120_000;
export const DISCOVERY_TOTAL_TIMEOUT_MS = CODEX_INVENTORY_TIMEOUT_MS * 3 + DISCOVERY_STAGE_TIMEOUT_MS + 2000;

function jsonCommand(executable, args, { stage, input, cwd, timeout = DISCOVERY_STAGE_TIMEOUT_MS }) {
  const start = performance.now();
  try {
    return capturedJson(execFileSync(executable, args, {
      input, cwd, encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
    }));
  } catch (error) {
    if (error.code !== 'ETIMEDOUT') throw error;
    throw Object.assign(new Error(`${stage} stage timed out after ${Math.round(performance.now() - start)} ms`), { code: error.code });
  }
}

/** Keep fast-host behavior and allow a loaded host twice the measured plugin listing time, up to the cold bound. */
export function skillsTimeoutMs(inventoryElapsedMs) {
  return Math.min(CODEX_INVENTORY_TIMEOUT_MS, Math.max(DISCOVERY_STAGE_TIMEOUT_MS, Math.ceil(2 * inventoryElapsedMs)));
}

/** Discover the installed skill in a fresh cwd-specific app-server process, without forcing another scan. */
export function codexSkills(executable, cwd, timeoutMs = DISCOVERY_STAGE_TIMEOUT_MS) {
  return codexAppServerRequest(executable, cwd, 'skills/list', { cwds: [cwd], forceReload: false },
    { timeoutMs, label: 'Codex skills/list stage', clientName: 'closedloop_core_discovery' });
}

/** Find one enabled core-owned skill in the App Server's cwd-specific skills/list result. */
export function enabledCoreSkillPath(result, name) {
  const candidates = (result.data || []).flatMap(entry => entry.skills || []).filter(skill =>
    skill.pluginId === CORE_ID && skill.name === name && skill.enabled === true && isAbsolute(skill.path || ''),
  );
  const paths = [...new Set(candidates.map(skill => skill.path))];
  if (paths.length !== 1) throw new Error('Update closedloop-core: its enabled ' + name.split(':').at(-1) + ' skill is missing or ambiguous');
  return paths[0];
}

/** Resolve only the core-owned monitor; unrelated or disabled names never satisfy the binding. */
export async function resolveCoreSkill(options = {}) {
  const runtime = options.runtime || discoveryRuntime();
  const cwd = options.cwd || process.cwd();
  let skillDirectory;
  if (runtime === 'claude') {
    const registry = jsonCommand(options.claude || 'claude', ['plugin', 'list', '--json'], { stage: 'Claude plugin list', cwd });
    const candidates = registry.filter(plugin => plugin.id === CORE_ID && plugin.enabled === true && isAbsolute(plugin.installPath || ''));
    const rank = plugin => ({ local: 3, project: 2, user: 1 })[plugin.scope] || 0;
    const highest = Math.max(...candidates.map(rank));
    const paths = [...new Set(candidates.filter(plugin => rank(plugin) === highest).map(plugin => plugin.installPath))];
    if (paths.length !== 1) throw new Error('Install and enable one closedloop-core version for this Claude project');
    skillDirectory = resolve(paths[0], 'skills/gh-monitor-pr');
  } else if (runtime === 'codex') {
    let executable = options.codex || 'codex';
    let registry;
    const start = performance.now();
    const list = () => jsonCommand(executable, ['plugin', 'list', '--json'], { stage: 'Codex plugin list', timeout: CODEX_INVENTORY_TIMEOUT_MS, cwd });
    try { registry = list(); } catch (error) {
      if (options.codex || error.code === 'ETIMEDOUT' || !existsSync(BUNDLED_CODEX)) throw error;
      executable = BUNDLED_CODEX;
      registry = list();
    }
    if (!registry.installed?.some(plugin => plugin.pluginId === CORE_ID && plugin.installed === true && plugin.enabled === true)) {
      throw new Error('Install and enable closedloop-core@closedloop-ai before running this workflow');
    }
    const result = await codexSkills(executable, cwd, skillsTimeoutMs(performance.now() - start));
    skillDirectory = dirname(enabledCoreSkillPath(result, SKILL_NAME));
  } else throw new Error('Runtime must be codex or claude');
  let contract;
  try {
    contract = jsonCommand(process.execPath, [resolve(skillDirectory, 'scripts/client-process-api.mjs')],
      { stage: 'Core client process contract', input: JSON.stringify({ protocol: PROCESS_API, operation: 'contract' }) });
  } catch (error) {
    if (error.code === 'ETIMEDOUT') throw error;
    throw new Error('Update closedloop-core: its client process API is unavailable');
  }
  if (contract.protocol !== PROCESS_API || contract.result?.protocol !== PROCESS_API) {
    throw new Error('Update closedloop-core: incompatible client process API');
  }
  return { protocol: PROCESS_API, runtime, skillDirectory };
}

async function main() {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  try { process.stdout.write(`${JSON.stringify(await resolveCoreSkill(JSON.parse(input || '{}')))}\n`); }
  catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}

if (isEntryPoint(import.meta.url)) await main();

/** The harness whose installed core is resolved: the one owning this command, never a CLAUDECODE inherited by a Codex thread. */
export function discoveryRuntime(env = process.env, harness = {}) {
  return harnessActor(env, harness)?.runtime ?? (env.CLAUDECODE === '1' ? 'claude' : 'codex');
}
