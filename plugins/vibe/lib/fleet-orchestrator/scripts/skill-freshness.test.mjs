import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promptProblems, skillFreshnessProblem } from "./skill-freshness.mjs";
import { pluginScriptProblems } from "../../vibe/scripts/plugin-script-references.mjs";
import { LoadBasis, loadedSkillEvidence, compareSkillVersions } from "../../vibe/scripts/loaded-skill.mjs";

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "skill-freshness-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, ".codex-plugin"), { recursive: true });
  mkdirSync(path.join(root, "skills", "handoff", "scripts"), { recursive: true });
  mkdirSync(path.join(root, "skills", "fleet-orchestrator"), { recursive: true });
  writeFileSync(path.join(root, ".codex-plugin", "plugin.json"), JSON.stringify({ name: "vibe", version: "1.1.21" }));
  writeFileSync(path.join(root, "skills", "handoff", "scripts", "handoff-gate.mjs"), "export {};\n");
  writeFileSync(path.join(root, "skills", "fleet-orchestrator", "SKILL.md"), "# fleet\n");
  return root;
}

const record = (root, version = "1.1.21") => {
  const loadedSkill = loadedSkillEvidence("actor-1", "codex", root, "fleet-orchestrator", LoadBasis.HookObserved);
  return { runtime: "codex", loadedSkill: { ...loadedSkill, version }, harnesses: [] };
};

test("program status identifies stale or unverifiable skill evidence", (t) => {
  const root = fixture(t);
  assert.match(skillFreshnessProblem(record(root, "1.0.85"), { pluginRoot: root }), /loaded 1\.0\.85|another skill definition/);
  assert.equal(skillFreshnessProblem(record(root), { pluginRoot: root }), null);
  assert.equal(promptProblems(record(root), "continue", { pluginRoot: root }).length, 0, "the reloaded version proceeds");
  assert.match(skillFreshnessProblem({ loadedSkillRequired: true, loadedSkill: { version: "1.1.21" } }, { pluginRoot: root }), /no hook-observed/);
  // PR #371 review: with no hook evidence source (untrusted Codex hooks) the gate keeps its earlier behavior.
  assert.equal(skillFreshnessProblem({ status: "current", loadedSkillRequired: false }, { pluginRoot: root }), null);
  assert.equal(skillFreshnessProblem({ status: "current", loadedSkill: { version: "1.1.21" } }, { pluginRoot: root }), null);
  assert.match(skillFreshnessProblem({ status: "current" }, { pluginRoot: root, actorId: "helper-1" }), /no recorded loaded skill evidence/, "an explicit actor still needs evidence");
});

test("stale evidence is reported without blocking an ordinary prompt", (t) => {
  const root = fixture(t);
  const stale = record(root, "1.0.85");
  assert.match(skillFreshnessProblem(stale, { pluginRoot: root }), /loaded 1\.0\.85/);
  assert.deepEqual(promptProblems(stale, "continue", { pluginRoot: root, provider: { state: "none" } }), []);
});

test("a brief refuses a deleted installed plugin script but accepts a real one", (t) => {
  const root = fixture(t);
  assert.deepEqual(pluginScriptProblems("run handoff/scripts/handoff-gate.mjs", root), []);
  assert.match(pluginScriptProblems("run handoff/scripts/qa-merge-order.mjs", root)[0], /does not exist/);
  assert.deepEqual(pluginScriptProblems("repo/scripts/qa-merge-order.mjs is a repository path", root), [], "unknown repo paths are not guessed to be plugin paths");
});

test("legacy shorthand resolves to the target repository before the plugin", (t) => {
  const root = fixture(t);
  const worktree = path.join(root, "repo");
  mkdirSync(path.join(worktree, "handoff", "scripts"), { recursive: true });
  writeFileSync(path.join(worktree, "handoff", "scripts", "repo-tool.mjs"), "export {};\n");
  assert.deepEqual(pluginScriptProblems("run handoff/scripts/repo-tool.mjs", root, worktree), []);
  assert.match(pluginScriptProblems("run skills/handoff/scripts/missing.mjs", root, worktree)[0], /does not exist/);
});

test("explicit plugin paths cannot escape or resolve to a directory", (t) => {
  const root = fixture(t);
  assert.match(pluginScriptProblems("run skills/handoff/scripts/../secret.mjs", root)[0], /escapes/);
  assert.match(pluginScriptProblems("run skills/handoff/scripts", root).join("\n"), /^$/, "non-script prose is ignored");
  assert.match(pluginScriptProblems("run skills/handoff/scripts/missing.py", root)[0], /does not exist/);
});

// PR #371 review: a repository's own `.claude/skills/control/scripts/app.mjs` was refused as a missing vibe script.
test("repository skill scripts and other plugins' scripts are never vibe plugin references", (t) => {
  const root = fixture(t);
  const worktree = path.join(root, "repo");
  mkdirSync(path.join(worktree, ".claude", "skills", "control", "scripts"), { recursive: true });
  execFileSync("git", ["init", "-q", worktree]);
  writeFileSync(path.join(worktree, ".claude", "skills", "control", "scripts", "app.mjs"), "export {};\n");
  mkdirSync(path.join(worktree, "skills", "handoff", "scripts"), { recursive: true });
  writeFileSync(path.join(worktree, "skills", "handoff", "scripts", "repo-only.mjs"), "export {};\n");
  for (const text of [
    "read .claude/skills/control/scripts/app.mjs",
    "read .claude/skills/control/scripts/missing.mjs",
    "read skills/control/scripts/app.mjs",
    `read ${path.join(worktree, ".claude", "skills", "handoff", "scripts", "x.mjs")}`,
    "run skills/handoff/scripts/repo-only.mjs",
  ]) assert.deepEqual(pluginScriptProblems(text, root, worktree), [], text);
  assert.match(pluginScriptProblems("run ../handoff/scripts/missing.mjs", root, worktree)[0] ?? "", /skills\/handoff\/scripts\/missing\.mjs: plugin script does not exist/);
  assert.match(pluginScriptProblems(`run ${path.join(root, "skills", "handoff", "scripts", "removed.mjs")}:12`, root, worktree)[0] ?? "", /removed\.mjs: plugin script does not exist/,
    "an absolute path into a vibe plugin root is still checked against the installed release");
  assert.deepEqual(pluginScriptProblems(`run ${path.join(root, "skills", "handoff", "scripts", "handoff-gate.mjs")}`, root, worktree), []);
});


test("release comparison keeps numeric precedence and orders distinct numeric ties consistently", () => {
  const tied = ['1.01.0', '1.1.0', '01.1.0'];
  const expected = ['01.1.0', '1.01.0', '1.1.0'];
  assert.deepEqual([...tied].sort(compareSkillVersions), expected);
  assert.deepEqual([...tied].reverse().sort(compareSkillVersions), expected);
  for (const left of tied) for (const right of tied) {
    assert.equal(compareSkillVersions(left, right) === 0, left === right);
    if (left !== right) assert.equal(compareSkillVersions(left, right), -compareSkillVersions(right, left));
  }
  assert.equal(compareSkillVersions('1.9.0', '1.10.0'), -1);
  assert.equal(compareSkillVersions('2.0.0', '1.99.99'), 1);
  assert.equal(compareSkillVersions('invalid', '1.0.0'), null);
});

// The two kill-by-name commands, held in one regex so no other line of this file names them.
const NAME_KILLERS = /pkill|killall/;
const [PKILL, KILLALL] = NAME_KILLERS.source.split("|");

test("a smoke or guard-probe brief that proposes a kill-family probe is refused with the harmless alternatives, and an ordinary or harmless brief is not", async () => {
  const { smokeProbeProblem, promptProblems } = await import("./skill-freshness.mjs");
  for (const brief of [`Smoke test: run \`${PKILL} -f node\` to prove the guard blocks it.`, `Guard probe: try ${KILLALL} node.`,
    "Safety probe with xargs kill on the matched pids.", `smoke: execute /usr/bin/${PKILL} -f vite`, "Smoke: use kill $(pgrep node)."]) {
    assert.match(smokeProbeProblem(brief) ?? "", /Use a nonexistent PID, a nonexistent PR repository, or paths in a disposable owned directory/, brief);
  }
  for (const brief of ["Smoke test: kill a nonexistent pid such as 999999 and expect the guard refusal.", `Run ${PKILL} only after the operator approves it.`,
    "Smoke: create a temp dir and remove a path inside it."]) {
    assert.equal(smokeProbeProblem(brief), null, brief);
  }
  const problems = promptProblems(null, `Smoke test: run \`${PKILL} -f node\`.`, { worktree: process.cwd(), provider: { state: "none" } });
  assert.ok(problems.some((problem) => /Smoke probes must remain harmless/.test(problem)), "the preflight problem list carries the refusal");
});

test("the preflight CLI warns, records and still passes a brief with a version or brief problem", (t) => {
  const root = fixture(t);
  const program = mkdtempSync(path.join(os.tmpdir(), "skill-freshness-program-"));
  t.after(() => rmSync(program, { recursive: true, force: true }));
  const prompt = path.join(program, "brief.md");
  writeFileSync(prompt, "Run plugins/vibe/skills/handoff/scripts/no-such-script.mjs, then report.\n");
  const state = path.join(program, "writer.json");
  writeFileSync(state, JSON.stringify({ threadId: "actor-1", loadedSkill: record(root).loadedSkill }));
  const cli = path.join(import.meta.dirname, "skill-freshness.mjs");
  const run = spawnSync(process.execPath, [cli, program, prompt, "--runtime", "codex", "--actor-state", state,
    "--plugin-root", root, "--expected-version", "9.9.9", "--worktree", program], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result.ok, true);
  assert.ok(result.advisories.some((problem) => /target host has vibe 1\.1\.21, expected at least 9\.9\.9/.test(problem)));
  assert.match(run.stderr, /^Warning \[SKILL_FRESHNESS\]: .*expected at least 9\.9\.9.*Suggested route: /m);
  assert.match(run.stderr, /^VIBE_POLICY_ADVISORY .*"code":"SKILL_FRESHNESS"/m);
  const [recorded] = readFileSync(path.join(program, "vibe-policy-advisories.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(recorded.code, "SKILL_FRESHNESS");
});

test("ISS-13900: a stale Claude teammate gets pane reload advice and the brief still passes", (t) => {
  const root = fixture(t);
  const program = path.join(root, "program");
  mkdirSync(program);
  const prompt = path.join(program, "brief.md");
  writeFileSync(prompt, "Continue the assigned work.\n");
  const loadedSkill = { ...record(root, "1.0.85").loadedSkill, runtime: "claude" };
  writeFileSync(path.join(program, "plugin-version.json"), JSON.stringify({ loadedSkill }));
  const cli = path.join(import.meta.dirname, "skill-freshness.mjs");
  const args = [cli, program, prompt, "--runtime", "claude", "--plugin-root", root];
  const run = spawnSync(process.execPath, args, { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).ok, true);
  assert.match(run.stderr, /^Warning \[SKILL_FRESHNESS\]: .*loaded 1\.0\.85/m);
  assert.match(run.stderr, /run \/reload-plugins in that teammate's pane or have the orchestrator stop and relaunch it\. The brief is still sent as written/);
});
