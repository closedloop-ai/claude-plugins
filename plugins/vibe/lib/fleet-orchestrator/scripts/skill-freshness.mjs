#!/usr/bin/env node
// Validate brief references and report which installed skill a writer has loaded.

import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { compareSkillVersions, isSkillReload, loadedSkillEvidenceProblem, loadedSkillRequired, reloadableSkill, SKILL_RELOAD } from "../../vibe/scripts/loaded-skill.mjs";
import { resolveWorkDir } from "../../codex-fleet-monitor/scripts/work-dir.mjs";
import { installedPluginVersion, pluginScriptProblems } from "../../vibe/scripts/plugin-script-references.mjs";
import { providerProbeProblem, sessionBinding } from "../../vibe/scripts/provider.mjs";
import { vibeRoot } from "../../../shared/vibe-install.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { experimentBriefProblem, prepareExperimentBrief } from "./experiment-brief.mjs";
import { deferredPolicyAdvisory } from "../../vibe/scripts/policy-advisory-deferred.mjs";


function readJson(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch { return null; }
}

/** Describe mismatched or missing skill evidence for the program status view. */
export function skillFreshnessProblem(record, { pluginRoot, actorId, worktree } = {}) {
  pluginRoot ??= vibeRoot(worktree ?? process.cwd());
  if (!record) return "the program has no plugin version record; run the version check and reload the current skill before sending a brief";
  const actor = actorId ?? record.loadedSkill?.actorId;
  // Without a load-evidence source (Codex hooks not trusted yet), the check keeps
  // its earlier behavior and never asks for evidence nothing can produce.
  if (!actor) return loadedSkillRequired(record) ? "the target actor has no hook-observed loaded skill version" : null;
  const problem = loadedSkillEvidenceProblem(record.loadedSkill, { actorId: actor, pluginRoot });
  return problem;
}

/** Complete prompt preflight for one program state and installed plugin root. */
export function promptProblems(record, text, options = {}) {
  const reload = isSkillReload(text) && reloadableSkill(record?.loadedSkill, {
    actorId: options.actorId ?? record?.loadedSkill?.actorId, pluginRoot: options.pluginRoot ?? vibeRoot(options.worktree ?? process.cwd()),
  });
  const probe = reload ? null : providerProbeProblem(options.provider ?? record?.provider ?? sessionBinding(options.worktree));
  const smoke = smokeProbeProblem(text);
  const experiment = experimentBriefProblem(text, options.experiment);
  return [...(experiment ? [experiment] : []), ...(probe ? [probe] : []), ...(smoke ? [smoke] : []),
    ...pluginScriptProblems(text, options.pluginRoot ?? vibeRoot(options.worktree ?? process.cwd()), options.worktree, { reviewSource: options.reviewSource })];
}

/** A smoke brief must remain harmless if a hook unexpectedly allows the command. */
export function smokeProbeProblem(text) {
  if (!/\b(?:smoke|guard\s+probe|safety\s+probe)\b/i.test(text ?? "")) return null;
  const directive = /\b(?:run|try|execute|use|probe(?:\s+with)?)\s+(?:(?:the|a)\s+)?[`"']?(?:[^\s`"']*\/)?(?:pkill|killall|kill-family|xargs\s+kill|kill\s+\$\()/i;
  return directive.test(text)
    ? "Smoke probes must remain harmless if admitted. Use a nonexistent PID, a nonexistent PR repository, or paths in a disposable owned directory."
    : null;
}

async function main(argv) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    runtime: { type: "string" }, actor: { type: "string" }, "plugin-root": { type: "string" }, worktree: { type: "string" }, "actor-state": { type: "string" }, bootstrap: { type: "boolean" }, "expected-version": { type: "string" }, command: { type: "string" }, experiment: { type: "string" },
  } });
  if (positionals[0] === 'watch-lines') {
    const [, stateDir, ...specs] = positionals;
    if (!stateDir) throw new Error('watch-lines needs a session state directory');
    return skillStaleLines(stateDir, specs, values['plugin-root'] ?? vibeRoot(values.worktree ?? process.cwd()));
  }
  const [workDir, promptFile, ...extra] = positionals;
  if (!workDir || !promptFile || extra.length) throw new Error("Usage: skill-freshness.mjs <orchDir> <prompt-file> [--runtime codex|claude]");
  const program = values["actor-state"] ? null : resolveWorkDir(workDir).dir;
  // Each turn of a headless Claude writer (claude-session.mjs) is a new process that loads the installed skill, and a
  // Claude takeover's record is still the Codex writer's: its brief is checked like a new writer's.
  const actorState = values["actor-state"] && values.runtime !== "claude" ? readJson(path.resolve(values["actor-state"])) : null;
  const record = values["actor-state"] ? (actorState?.loadedSkill ? { loadedSkill: actorState.loadedSkill } : null)
    : readJson(path.join(program, "plugin-version.json"));
  const { prompt, evidence } = prepareExperimentBrief(readFileSync(path.resolve(promptFile), "utf8"), values.experiment, program ?? workDir);
  const experiment = experimentBriefProblem(prompt, evidence);
  const bootstrap = values.bootstrap && !actorState && /^\s*\$vibe\b/.test(prompt);
  // A thread saved before vibe 1.1.23 has no load evidence and nothing can add it: version-skewed
  // state keeps working, unchecked, rather than stranding every running writer on an update.
  const legacyThread = Boolean(actorState) && !actorState.loadedSkill;
  if (legacyThread) process.stderr.write(`skill-freshness: ${path.resolve(values["actor-state"])} predates loaded-skill evidence (vibe before 1.1.23); its loaded skill is not checked\n`);
  const targetVersion = installedPluginVersion(values["plugin-root"] ?? vibeRoot(values.worktree ?? process.cwd()));
  const expectedOrder = values["expected-version"] ? compareSkillVersions(targetVersion, values["expected-version"]) : 0;
  // Direct Claude prompt preflight covers pane teammates. Fleet session commands start fresh headless processes.
  const claudeTeammate = values.runtime === "claude" && !values.command;
  const teammateProblem = claudeTeammate && record?.loadedSkill?.runtime === "claude"
    ? skillFreshnessProblem(record, { pluginRoot: values["plugin-root"], actorId: values.actor, worktree: values.worktree })
    : null;
  // A running thread can receive a steer during staggered host updates. Its brief is still checked against the target install.
  const oldTargetAllowed = values.command === "steer" && Boolean(actorState?.threadId);
  const actorId = values.actor ?? actorState?.threadId;
  // Preflight delegates the idle check to codex-session; it must dispatch only a reload turn,
  // retaining this brief until the current definition has actually been delivered.
  const migration = values.command === 'turn' && reloadableSkill(record?.loadedSkill, {
    actorId, pluginRoot: values["plugin-root"] ?? vibeRoot(values.worktree ?? process.cwd()),
  });
  const smoke = smokeProbeProblem(prompt);
  const problems = [
    ...(experiment ? [experiment] : []),
    ...(teammateProblem ? [teammateProblem] : []),
    ...(smoke && (bootstrap || legacyThread || migration) ? [smoke] : []),
    ...(values["expected-version"] && (expectedOrder === null || (expectedOrder < 0 && !oldTargetAllowed))
      ? [`target host has vibe ${targetVersion ?? "unknown"}, expected at least ${values["expected-version"]}. Update the target installation, then reload the current skill`] : []),
    ...(bootstrap || legacyThread ? pluginScriptProblems(prompt, values["plugin-root"] ?? vibeRoot(values.worktree ?? process.cwd()), values.worktree)
      : promptProblems(record, migration ? SKILL_RELOAD : prompt, { pluginRoot: values["plugin-root"] ?? vibeRoot(values.worktree ?? process.cwd()), actorId, worktree: values.worktree, experiment: evidence })),
    ...(migration ? pluginScriptProblems(prompt, values['plugin-root'] ?? vibeRoot(values.worktree ?? process.cwd()), values.worktree) : []),
  ];
  // Operator ruling (2026-12-11): vibe never blocks work. A stale skill, brief or version problem is recorded with its
  // route for the orchestrator, and the brief is still sent.
  const advisories = [...new Set(problems)];
  if (advisories.length) {
    deferredPolicyAdvisory({ code: "SKILL_FRESHNESS", directory: program ?? path.resolve(workDir), found: advisories.join("; "),
      suggest: claudeTeammate
        ? "fix the brief, or for a stale Claude teammate, run /reload-plugins in that teammate's pane or have the orchestrator stop and relaunch it. The brief is still sent as written"
        : "fix the brief or reload the current skill on the target; the brief is sent as written" });
  }
  return { ok: true, loaded: record?.loadedSkill?.version ?? null, installed: targetVersion, loadedSkillChecked: !bootstrap && !legacyThread,
    prompt: path.resolve(promptFile), ...(advisories.length ? { advisories } : {}) };
}

/** Snapshot lines use each writer's saved evidence, including label=threadId monitor entries. */
function skillStaleLines(stateDir, specs, pluginRoot = vibeRoot()) {
  const installed = installedPluginVersion(pluginRoot);
  return specs.flatMap(spec => {
    const [writer, threadId] = spec.split('=');
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(writer)) return [];
    const actor = readJson(path.join(stateDir, `${writer}.json`));
    const evidence = actor?.loadedSkill;
    if (!actor?.threadId || (threadId && threadId !== actor.threadId) || actor.ended || evidence?.actorId !== actor.threadId) return [];
    return compareSkillVersions(evidence?.version, installed) === -1 ? [`SKILL-STALE ${writer} ${evidence.version} -> ${installed}`] : [];
  });
}

if (isEntryPoint(import.meta.url)) {
  try { const result = await main(process.argv.slice(2)); process.stdout.write(Array.isArray(result) ? result.map(line => `${line}\n`).join('') : `${JSON.stringify(result)}\n`); }
  catch (error) { process.stderr.write(`skill-freshness: ${error.message}\n`); process.exitCode = 2; }
}
