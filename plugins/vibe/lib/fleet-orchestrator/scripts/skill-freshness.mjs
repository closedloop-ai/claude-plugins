#!/usr/bin/env node
// Refuses a fleet prompt when the current conversation still carries an older
// loaded skill release, or when the prompt names a script absent from the
// installed plugin. This is the single preflight used by Codex fleet turns and
// Claude reviewer/verifier helper briefs.

import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { compareSkillVersions, isSkillReload, loadedSkillEvidenceProblem, loadedSkillRequired, reloadableSkill, SKILL_RELOAD } from "../../vibe/scripts/loaded-skill.mjs";
import { harnessActor } from "../../vibe/scripts/harness-identity.mjs";
import { resolveWorkDir } from "../../codex-fleet-monitor/scripts/work-dir.mjs";
import { installedPluginVersion, pluginScriptProblems } from "../../vibe/scripts/plugin-script-references.mjs";
import { providerProbeProblem, sessionBinding } from "../../vibe/scripts/provider.mjs";
import { vibeRoot } from "../../../shared/vibe-install.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { experimentBriefProblem } from "./experiment-brief.mjs";


function readJson(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch { return null; }
}

/** Why the loaded skill release cannot send another brief, or null. */
export function skillFreshnessProblem(record, { pluginRoot, actorId, worktree, remoteSteer } = {}) {
  pluginRoot ??= vibeRoot(worktree ?? process.cwd());
  if (!record) return "the program has no plugin version record; run the version check and reload the current skill before sending a brief";
  const actor = actorId ?? record.loadedSkill?.actorId;
  // Without a load-evidence source (Codex hooks not trusted yet), the check keeps
  // its earlier behavior and never asks for evidence nothing can produce.
  if (!actor) return loadedSkillRequired(record) ? "the target actor has no hook-observed loaded skill version" : null;
  const problem = loadedSkillEvidenceProblem(record.loadedSkill, { actorId: actor, pluginRoot });
  if (problem && record.loadedSkill?.runtime === "codex") {
    if (remoteSteer) {
      return `${problem}. A one-reply approval can't be used across hosts. `
        + "Run `fleet.sh <program> remote session reload <name>` and then steer again. "
        + "If reload can't complete, use `fleet.sh <program> remote session fresh <name> --prompt-file <brief>`.";
    }
    return `${problem}. Finish with fleet.sh <program> <local|remote> session reload <name>. If reload cannot complete, use fleet.sh <program> <local|remote> session fresh <name> --prompt-file <brief>.`;
  }
  return problem ? `${problem}. Stop any retry with the version-independent owned-PID stop entry, run writer-state.mjs migrate for the recorded writer, reload, then relaunch the same request.` : null;
}

/** Complete prompt preflight for one program state and installed plugin root. */
export function promptProblems(record, text, options = {}) {
  const freshness = skillFreshnessProblem(record, options);
  const reload = isSkillReload(text) && reloadableSkill(record?.loadedSkill, {
    actorId: options.actorId ?? record?.loadedSkill?.actorId, pluginRoot: options.pluginRoot ?? vibeRoot(options.worktree ?? process.cwd()),
  });
  const probe = reload ? null : providerProbeProblem(options.provider ?? record?.provider ?? sessionBinding(options.worktree));
  const smoke = smokeProbeProblem(text);
  const experiment = experimentBriefProblem(text);
  return [...(experiment ? [experiment] : []), ...(freshness && !reload && !options.deferFreshness ? [freshness] : []), ...(probe ? [probe] : []), ...(smoke ? [smoke] : []),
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
    runtime: { type: "string" }, actor: { type: "string" }, "plugin-root": { type: "string" }, worktree: { type: "string" }, "actor-state": { type: "string" }, bootstrap: { type: "boolean" }, "expected-version": { type: "string" }, command: { type: "string" },
  } });
  if (positionals[0] === 'watch-lines') {
    const [, stateDir, ...specs] = positionals;
    if (!stateDir) throw new Error('watch-lines needs a session state directory');
    return skillStaleLines(stateDir, specs, values['plugin-root'] ?? vibeRoot(values.worktree ?? process.cwd()));
  }
  const [workDir, promptFile, ...extra] = positionals;
  if (!workDir || !promptFile || extra.length) throw new Error("Usage: skill-freshness.mjs <orchDir> <prompt-file> [--runtime codex|claude]");
  // fleet.sh passes the literal remote marker to its target-side preflight.
  const remoteSteer = workDir === "remote" && values.command === "steer";
  const program = values["actor-state"] ? null : resolveWorkDir(workDir).dir;
  const actorState = values["actor-state"] ? readJson(path.resolve(values["actor-state"])) : null;
  const record = values["actor-state"] ? (actorState?.loadedSkill ? { loadedSkill: actorState.loadedSkill } : null)
    : readJson(path.join(program, "plugin-version.json"));
  const prompt = readFileSync(path.resolve(promptFile), "utf8");
  const experiment = experimentBriefProblem(prompt);
  if (experiment) throw new Error(experiment);
  const bootstrap = values.bootstrap && !actorState && /^\s*\$vibe\b/.test(prompt);
  // A thread saved before vibe 1.1.23 has no load evidence and nothing can add it: version-skewed
  // state keeps working, unchecked, rather than stranding every running writer on an update.
  const legacyThread = Boolean(actorState) && !actorState.loadedSkill;
  if (legacyThread) process.stderr.write(`skill-freshness: ${path.resolve(values["actor-state"])} predates loaded-skill evidence (vibe before 1.1.23); its loaded skill is not checked\n`);
  const targetVersion = installedPluginVersion(values["plugin-root"] ?? vibeRoot(values.worktree ?? process.cwd()));
  const expectedOrder = values["expected-version"] ? compareSkillVersions(targetVersion, values["expected-version"]) : 0;
  const actorId = values.actor ?? actorState?.threadId;
  // Preflight delegates the idle check to codex-session; it must dispatch only a reload turn,
  // retaining this brief until the current definition has actually been delivered.
  const migration = values.command === 'turn' && reloadableSkill(record?.loadedSkill, {
    actorId, pluginRoot: values["plugin-root"] ?? vibeRoot(values.worktree ?? process.cwd()),
  });
  // The actor-side command owns any one-call approval for an older, correctly
  // identified installed skill. Preflight still enforces every other check.
  const deferFreshness = values.command === 'steer' && actorState && !actorState.reload && harnessActor() && reloadableSkill(record?.loadedSkill, {
    actorId, pluginRoot: values["plugin-root"] ?? vibeRoot(values.worktree ?? process.cwd()),
  });
  const smoke = smokeProbeProblem(prompt);
  const problems = [
    ...(smoke && (bootstrap || legacyThread || migration) ? [smoke] : []),
    ...(values["expected-version"] && (expectedOrder === null || expectedOrder < 0)
      ? [`target host has vibe ${targetVersion ?? "unknown"}, expected at least ${values["expected-version"]}. Update the target installation, then reload the current skill`] : []),
    ...(bootstrap || legacyThread ? pluginScriptProblems(prompt, values["plugin-root"] ?? vibeRoot(values.worktree ?? process.cwd()), values.worktree)
      : promptProblems(record, migration ? SKILL_RELOAD : prompt, { pluginRoot: values["plugin-root"] ?? vibeRoot(values.worktree ?? process.cwd()), actorId, worktree: values.worktree, deferFreshness, remoteSteer })),
    ...(migration ? pluginScriptProblems(prompt, values['plugin-root'] ?? vibeRoot(values.worktree ?? process.cwd()), values.worktree) : []),
  ];
  if (problems.length) throw new Error(problems.join("; "));
  return { ok: true, loaded: record?.loadedSkill?.version ?? null, installed: targetVersion, loadedSkillChecked: !bootstrap && !legacyThread, prompt: path.resolve(promptFile) };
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
