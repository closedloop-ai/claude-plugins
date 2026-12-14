// Every guard resolves the vibe install the event's session uses, the same one vibe-core's loader picked:
// in Claude Code a project install wins inside its project, so process.cwd() alone could pick another.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const VIBE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIPPED = new Set(["dist", "evals", "tools", "node_modules"]);

/** A Claude Code install: vibe for one project (a runnable copy of this vibe) and for the user. */
function claudeInstall(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "vibe-guard-install-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "claude");
  const cache = path.join(home, "plugins", "cache", "closedloop-ai");
  const vibe = (version, runnable = false) => {
    const dir = path.join(cache, "vibe", version);
    if (runnable) cpSync(VIBE, dir, { recursive: true, filter: (file) => !SKIPPED.has(path.basename(file)) && !file.endsWith(".test.mjs") });
    for (const manifest of [".claude-plugin", ".codex-plugin"]) {
      mkdirSync(path.join(dir, manifest), { recursive: true });
      writeFileSync(path.join(dir, manifest, "plugin.json"), JSON.stringify({ name: "vibe", version }));
    }
    for (const skill of ["vibe", "fleet-orchestrator"]) {
      mkdirSync(path.join(dir, "skills", skill), { recursive: true });
      writeFileSync(path.join(dir, "skills", skill, "SKILL.md"), `${skill} ${version}\n`);
    }
    return dir;
  };
  const projectVibe = vibe("1.1.72", true);
  const userVibe = vibe("1.1.71");
  const project = path.join(root, "project");
  const elsewhere = path.join(root, "elsewhere");
  mkdirSync(path.join(project, "src"), { recursive: true });
  mkdirSync(elsewhere);
  writeFileSync(path.join(home, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: {
    "vibe@closedloop-ai": [{ scope: "project", projectPath: project, installPath: projectVibe }, { scope: "user", installPath: userVibe }],
  } }));
  const run = (body) => {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", body], { encoding: "utf8", cwd: root, env: { ...process.env, HOME: root } });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const module = (relative) => JSON.stringify(pathToFileURL(path.join(projectVibe, relative)).href);
  return { root, project, elsewhere, projectVibe, userVibe, run, module };
}

test("the Skill hook records load evidence from the vibe the event's directory uses", (t) => {
  const f = claudeInstall(t);
  const record = (cwd) => f.run(`import { recordHookSkill, readHookSkillRecord } from ${f.module("hooks/hook-session-scope.mjs")};
recordHookSkill("session-1", "vibe:vibe", ${JSON.stringify(f.root)}, new Date(), "claude", ${JSON.stringify(cwd)});
process.stdout.write(JSON.stringify(readHookSkillRecord("session-1", ${JSON.stringify(f.root)}).loadedSkill));`);
  assert.equal(record(path.join(f.project, "src")).pluginRoot, f.projectVibe);
  assert.equal(record(f.elsewhere).pluginRoot, f.userVibe);
});
