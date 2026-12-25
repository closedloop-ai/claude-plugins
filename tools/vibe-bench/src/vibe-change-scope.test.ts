// @vibe-test-reads plugins/vibe/
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  classifyVibeChangeScope,
  classifyVibeChangeScopeBetween,
  classifyVibeWorkingTreeScope,
} from "./vibe-change-scope.ts";

const REPO = join(import.meta.dirname, "../../..");
const VIBE = join(REPO, "plugins/vibe");

function writeRepoFile(repo: string, path: string, content: string): void {
  const target = join(repo, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function commitAll(repo: string, message: string): void {
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "-c", "user.name=fixture", "-c",
    "user.email=fixture@invalid.local", "commit", "-m", message], { stdio: "ignore" });
}

function createCoreScopeRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "vibe-scope-core-skill-"));
  writeRepoFile(repo, "plugins/vibe/agents/worker.md",
    "Load `$plan-structure` or `/closedloop-core:plan-structure`.\n");
  writeRepoFile(repo, "plugins/vibe/skills/example/scripts/core-client-fixture.mjs",
    "export const skill = \"/closedloop-core:prevent-recurrence\";\n");
  writeRepoFile(repo, "plugins/closedloop-core/skills/plan-structure/SKILL.md",
    "# Plan structure\n");
  writeRepoFile(repo, "plugins/closedloop-core/skills/prevent-recurrence/SKILL.md",
    "# Prevent recurrence\n");
  for (const directory of [".claude-plugin", ".codex-plugin"]) {
    writeRepoFile(repo, `plugins/closedloop-core/${directory}/plugin.json`,
      `${JSON.stringify({ name: "closedloop-core", version: "1.0.0" }, null, 2)}\n`);
  }
  execFileSync("git", ["init", "-b", "main", repo], { stdio: "ignore" });
  commitAll(repo, "fixture");
  return repo;
}

test("documentation, changelog, eval, test and benchmark-only changes skip nightly", () => {
  const pathSets = [
    ["plugins/vibe/README.md"],
    ["plugins/vibe/CHANGELOG.md"],
    ["plugins/vibe/docs/architecture.md"],
    ["docs/vibe-benchmark.md"],
    ["plugins/vibe/evals/pm-reference-card/prompt.md"],
    ["plugins/vibe/hooks/shell-safety-guard.test.mjs"],
    ["plugins/vibe/tools/python/test_vibe_contract.py"],
    ["tools/vibe-bench/src/cli.ts"],
  ];
  for (const changedFiles of pathSets) {
    assert.deepEqual(classifyVibeChangeScope(changedFiles, VIBE).behaviorFiles, [],
      `${changedFiles.join(", ")} should not schedule paid evaluation`);
  }
});

test("every runtime behavior category schedules nightly evaluation", () => {
  const behaviorPaths = [
    "plugins/vibe/evals/codex/model-policy.json",
    "plugins/vibe/.claude-plugin/plugin.json",
    "plugins/vibe/.codex-plugin/plugin.json",
    "plugins/vibe/plugin.json",
    "plugins/vibe/mcp.json",
    "plugins/vibe/.mcp.json",
    "plugins/vibe/.lsp.json",
    "plugins/vibe/skills/vibe/SKILL.md",
    "plugins/vibe/agents/vibe-change-worker.md",
    "plugins/vibe/commands/start.md",
    "plugins/vibe/hooks/hooks.json",
    "plugins/vibe/shared/process-identity.mjs",
    "plugins/vibe/scripts/install.mjs",
    "plugins/vibe/monitors/fleet.md",
    "plugins/vibe/output-styles/plain.md",
    "plugins/vibe/themes/default.json",
    "plugins/vibe/workflows/nightly.yml",
  ];
  for (const path of behaviorPaths) {
    assert.deepEqual(classifyVibeChangeScope([path], VIBE).behaviorFiles, [path],
      `${path} should schedule paid evaluation`);
  }
});

test("vibe-core's runtime is vibe behavior; its tests and README are not", () => {
  for (const path of ["plugins/vibe-core/hooks/hooks.json", "plugins/vibe-core/hooks/pre-tool-use.mjs",
    "plugins/vibe/lib/vibe/scripts/session-record.mjs", "plugins/vibe/hooks/kill-guard.mjs",
    "plugins/vibe-core/shared/plugin-roots.mjs",
    "plugins/vibe-core/.codex-plugin/plugin.json"]) {
    assert.deepEqual(classifyVibeChangeScope([path], VIBE).behaviorFiles, [path], path);
  }
  for (const path of ["plugins/vibe/hooks/kill-guard.test.mjs", "plugins/vibe-core/shared/plugin-roots.test.mjs", "plugins/vibe-core/README.md"]) {
    assert.deepEqual(classifyVibeChangeScope([path], VIBE).behaviorFiles, [], path);
    assert.deepEqual(classifyVibeChangeScope([path], VIBE).nonBehaviorFiles, [path], path);
  }
});

test("unknown plugin paths fail closed and mixed diffs schedule nightly evaluation", () => {
  const unknown = ["plugins/vibe/new-runtime-format.bin",
    "plugins/vibe/tools/python/runtime_helper.py"];
  assert.deepEqual(classifyVibeChangeScope(unknown, VIBE).behaviorFiles, unknown);
  assert.deepEqual(classifyVibeChangeScope([
    "plugins/vibe/README.md",
    "plugins/vibe/skills/vibe/SKILL.md",
  ], VIBE).behaviorFiles, ["plugins/vibe/skills/vibe/SKILL.md"]);
});

test("a README plus required version-only manifests remains non-behavioral", () => {
  const repo = mkdtempSync(join(tmpdir(), "vibe-scope-version-only-"));
  try {
    for (const directory of [".claude-plugin", ".codex-plugin"]) {
      mkdirSync(join(repo, "plugins/vibe", directory), { recursive: true });
      writeFileSync(join(repo, "plugins/vibe", directory, "plugin.json"),
        `${JSON.stringify({ name: "vibe", version: "1.0.0", description: "fixture" }, null, 2)}\n`);
    }
    writeFileSync(join(repo, "plugins/vibe/README.md"), "# Vibe\n");
    execFileSync("git", ["init", "-b", "main", repo], { stdio: "ignore" });
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "-c", "user.name=fixture", "-c",
      "user.email=fixture@invalid.local", "commit", "-m", "fixture"], { stdio: "ignore" });
    const files = ["plugins/vibe/.claude-plugin/plugin.json",
      "plugins/vibe/.codex-plugin/plugin.json", "plugins/vibe/README.md"];
    for (const directory of [".claude-plugin", ".codex-plugin"]) {
      writeFileSync(join(repo, "plugins/vibe", directory, "plugin.json"),
        `${JSON.stringify({ name: "vibe", version: "1.0.1", description: "fixture" }, null, 2)}\n`);
    }
    writeFileSync(join(repo, "plugins/vibe/README.md"), "# Vibe docs only\n");
    assert.deepEqual(classifyVibeWorkingTreeScope(repo, "HEAD", files).behaviorFiles, []);
    writeFileSync(join(repo, "plugins/vibe/.claude-plugin/plugin.json"),
      `${JSON.stringify({ name: "vibe", version: "1.0.1", description: "changed" }, null, 2)}\n`);
    assert.deepEqual(classifyVibeWorkingTreeScope(repo, "HEAD", files).behaviorFiles,
      ["plugins/vibe/.claude-plugin/plugin.json"]);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("a runtime-referenced document and its deletion are behavior changes", () => {
  const repo = mkdtempSync(join(tmpdir(), "vibe-scope-referenced-doc-"));
  const document = "plugins/vibe/docs/runtime.md";
  try {
    mkdirSync(join(repo, "plugins/vibe/skills/vibe"), { recursive: true });
    mkdirSync(join(repo, "plugins/vibe/docs"), { recursive: true });
    writeFileSync(join(repo, "plugins/vibe/skills/vibe/SKILL.md"),
      "Read ../../docs/runtime.md before launch.\n");
    writeFileSync(join(repo, document), "# Runtime contract\n");
    execFileSync("git", ["init", "-b", "main", repo], { stdio: "ignore" });
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "-c", "user.name=fixture", "-c",
      "user.email=fixture@invalid.local", "commit", "-m", "fixture"], { stdio: "ignore" });
    const base = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"],
      { encoding: "utf8" }).trim();
    assert.deepEqual(classifyVibeChangeScope([document], join(repo, "plugins/vibe")).behaviorFiles,
      [document]);
    unlinkSync(join(repo, document));
    assert.deepEqual(classifyVibeWorkingTreeScope(repo, base, [document]).behaviorFiles, [document]);
    execFileSync("git", ["-C", repo, "add", "-A"]);
    execFileSync("git", ["-C", repo, "-c", "user.name=fixture", "-c",
      "user.email=fixture@invalid.local", "commit", "-m", "delete runtime doc"],
    { stdio: "ignore" });
    assert.deepEqual(classifyVibeChangeScopeBetween(repo, base, "HEAD").behaviorFiles, [document]);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("a referenced closedloop-core skill change schedules nightly evaluation", () => {
  const repo = createCoreScopeRepo();
  const coreSkill = "plugins/closedloop-core/skills/plan-structure/SKILL.md";
  try {
    const base = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"],
      { encoding: "utf8" }).trim();
    writeRepoFile(repo, coreSkill, "# Plan structure\n\nBehavior changed.\n");
    assert.deepEqual(classifyVibeWorkingTreeScope(repo, base, [coreSkill]).behaviorFiles,
      [coreSkill]);
    commitAll(repo, "change referenced core skill");
    assert.deepEqual(classifyVibeChangeScopeBetween(repo, base, "HEAD").behaviorFiles,
      [coreSkill]);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("unreferenced and non-behavior closedloop-core changes skip nightly evaluation", () => {
  const repo = createCoreScopeRepo();
  try {
    const base = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"],
      { encoding: "utf8" }).trim();
    const paths = [
      "plugins/closedloop-core/skills/prevent-recurrence/SKILL.md",
      "plugins/closedloop-core/skills/plan-structure/README.md",
      "plugins/closedloop-core/skills/plan-structure/CHANGELOG.md",
      "plugins/closedloop-core/skills/plan-structure/plan.test.mjs",
      "plugins/closedloop-core/.claude-plugin/plugin.json",
      "plugins/closedloop-core/.codex-plugin/plugin.json",
    ];
    writeRepoFile(repo, paths[0]!, "# Prevent recurrence\n\nBehavior changed.\n");
    writeRepoFile(repo, paths[1]!, "# Documentation only\n");
    writeRepoFile(repo, paths[2]!, "# Release notes only\n");
    writeRepoFile(repo, paths[3]!, "export const testOnly = true;\n");
    for (const path of paths.slice(4)) {
      writeRepoFile(repo, path,
        `${JSON.stringify({ name: "closedloop-core", version: "1.0.1" }, null, 2)}\n`);
    }
    assert.deepEqual(classifyVibeWorkingTreeScope(repo, base, paths).behaviorFiles, []);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("a new vibe reference brings a closedloop-core skill into scope", () => {
  const repo = createCoreScopeRepo();
  const vibeAgent = "plugins/vibe/agents/worker.md";
  const coreSkill = "plugins/closedloop-core/skills/prevent-recurrence/SKILL.md";
  try {
    const base = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"],
      { encoding: "utf8" }).trim();
    writeRepoFile(repo, vibeAgent,
      "Load `$plan-structure` and `/closedloop-core:prevent-recurrence`.\n");
    writeRepoFile(repo, coreSkill, "# Prevent recurrence\n\nBehavior changed.\n");
    const expected = [coreSkill, vibeAgent].sort();
    assert.deepEqual(
      classifyVibeWorkingTreeScope(repo, base, [vibeAgent, coreSkill]).behaviorFiles,
      expected);
    commitAll(repo, "reference and change core skill");
    assert.deepEqual(classifyVibeChangeScopeBetween(repo, base, "HEAD").behaviorFiles,
      expected);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("known and fail-closed runtime sources bring core skills into scope", () => {
  for (const source of ["plugins/vibe/commands/start.md", "plugins/vibe/shared/runtime.mjs",
    "plugins/vibe/tools/python/runtime_helper.py"]) {
    const repo = createCoreScopeRepo();
    const coreSkill = "plugins/closedloop-core/skills/prevent-recurrence/SKILL.md";
    try {
      const base = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"],
        { encoding: "utf8" }).trim();
      writeRepoFile(repo, source, "Load `/closedloop-core:prevent-recurrence`.\n");
      writeRepoFile(repo, coreSkill, "# Prevent recurrence\n\nBehavior changed.\n");
      const expected = [coreSkill, source].sort();
      assert.deepEqual(classifyVibeWorkingTreeScope(repo, base, expected).behaviorFiles,
        expected, `${source} working-tree reference should be discovered`);
      commitAll(repo, `reference core skill from ${source}`);
      assert.deepEqual(classifyVibeChangeScopeBetween(repo, base, "HEAD").behaviorFiles,
        expected, `${source} committed reference should be discovered`);
    } finally { rmSync(repo, { recursive: true, force: true }); }
  }
});
