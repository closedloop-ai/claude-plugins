import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { capWorkerResult } from "./worker-result-cap.js";
import { applyWorkerExperiment, boundDefinition, checkPreviewResult, createTurnCap, DEFAULT_WORKER_TIMEOUT_MS, dispatchFreshnessProblem, MAX_WORKER_TIMEOUT_MS, protectedWriteLaunchArgs, protectedWriteSettings, safeFailure, stderrTail, testAuthoringGranted, verifyRequirementsAnalysis, workerResultJsonSchemaFor, workerSessionName } from "./claude-worker.js";
import { beginReviewPass } from "../../../plugins/vibe/lib/handoff/scripts/code-review-pass.mjs";
import { providerAware } from "./cli.js";
import { ProviderBroken } from "../../../plugins/vibe/lib/vibe/scripts/provider.mjs";
import { checkProtectedWriteSupportAsync } from "./claude-preflight.js";
import { readDefinition } from "./definition.js";
import { changeWriter, readWriterSummary, registerWriter } from "./ledger.js";
import { recordModes } from "./record-context.js";
import { bundleDirectory, fixture, graph, launchedModel, liveReads, PROVIDER_BINDING, readProof, recordWrite, runClaudeWorker as run, runClaudeWorkerTurns, withReviewCriteria, writeAgent } from "./test-fixtures.js";

const fixtures: ReturnType<typeof fixture>[] = [];

it("Claude dispatch binds the exact installed definition root and script references", () => {
  const value = setup();
  expect(dispatchFreshnessProblem(value.agentRoot, value.agentRoot, value.worktree, "continue")).toBeNull();
  mkdirSync(join(value.worktree, ".codex-plugin"), { recursive: true });
  writeFileSync(join(value.worktree, ".codex-plugin", "plugin.json"), JSON.stringify({ version: "0.0.1" }));
  expect(dispatchFreshnessProblem(value.worktree, value.agentRoot, value.worktree, "continue")).toMatch(/stale installed plugin release/);
  expect(dispatchFreshnessProblem(value.agentRoot, value.agentRoot, value.worktree, "run skills/vibe/scripts/missing.mjs")).toMatch(/does not exist in installed vibe/);
  // PR #371 review: a repository's own skill scripts are not vibe plugin scripts.
  expect(dispatchFreshnessProblem(value.agentRoot, value.agentRoot, value.worktree, "read .claude/skills/control/scripts/app.mjs")).toBeNull();
  expect(dispatchFreshnessProblem(value.agentRoot, value.agentRoot, value.worktree, "read skills/control/scripts/app.mjs")).toBeNull();
  mkdirSync(join(value.worktree, "skills", "vibe", "scripts"), { recursive: true });
  writeFileSync(join(value.worktree, "skills", "vibe", "scripts", "repo-only.mjs"), "export {};\n");
  expect(dispatchFreshnessProblem(value.agentRoot, value.agentRoot, value.worktree, "run skills/vibe/scripts/repo-only.mjs")).toBeNull();
  mkdirSync(join(value.worktree, "plugins", "vibe", "skills", "vibe", "scripts"), { recursive: true });
  const prefixed = join(value.worktree, "plugins", "vibe", "skills", "vibe", "scripts", "branch-only.mjs");
  writeFileSync(prefixed, "export {};\n");
  expect(dispatchFreshnessProblem(value.agentRoot, value.agentRoot, value.worktree,
    "run plugins/vibe/skills/vibe/scripts/branch-only.mjs")).toBeNull();
  expect(dispatchFreshnessProblem(value.agentRoot, value.agentRoot, value.worktree, `run ${prefixed}`)).toBeNull();
  mkdirSync(join(value.worktree, "handoff", "scripts"), { recursive: true });
  writeFileSync(join(value.worktree, "handoff", "scripts", "repo-tool.mjs"), "export {};\n");
  expect(dispatchFreshnessProblem(value.agentRoot, value.agentRoot, value.worktree, "run handoff/scripts/repo-tool.mjs")).toBeNull();
});

it("Claude worker only dispatches experiments explicitly and uses its program's real searches", () => {
  const value = setup();
  const program = join(value.base, "experiment-program");
  mkdirSync(program);
  writeFileSync(join(program, "rulings.md"), "");
  const ordinary = { input: "Improve experiment-brief.mjs. Experiment is part of the file name.", worktree: value.worktree };
  applyWorkerExperiment(ordinary, program);
  expect(ordinary.input).toBe("Improve experiment-brief.mjs. Experiment is part of the file name.");
  const explicit = { input: "Compare retention.\nRulings and ledger searched: fabricated counts", experiment: "retention", worktree: value.worktree };
  applyWorkerExperiment(explicit, program);
  expect(explicit.input).toMatch(/Experiment dispatch unavailable/);
  expect(explicit.input).not.toMatch(/fabricated counts/);
  writeFileSync(join(program, "experiments.md"), "");
  applyWorkerExperiment(explicit, program);
  expect(explicit.input).toMatch(/rulings completed: 0 matches; ledger completed: 0 matches/);
});

it("protected path support requires a regular installed hook, not a missing or symlinked script", async () => {
  const value = setup();
  await expect(checkProtectedWriteSupportAsync(value.agentRoot, join(value.bin, "claude"))).rejects.toThrow(/missing or unreadable/);
  // The guard lives in vibe's own hooks folder; lay out a vibe that has none.
  const vibe = join(value.base, "layout", "plugins", "vibe");
  mkdirSync(join(vibe, ".claude-plugin"), { recursive: true });
  writeFileSync(join(vibe, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "vibe", version: "1.0.0" }));
  await expect(checkProtectedWriteSupportAsync(vibe, join(value.bin, "claude"))).rejects.toThrow(/missing or unreadable/);
  mkdirSync(join(vibe, "hooks"));
  symlinkSync(join(bundleDirectory, "../../../..", "hooks/protected-write-guard.mjs"), join(vibe, "hooks/protected-write-guard.mjs"));
  await expect(checkProtectedWriteSupportAsync(vibe, join(value.bin, "claude"))).rejects.toThrow(/regular file/);
});

it("accepts a supported suffixed Claude version and still refuses one below the floor", async () => {
  const value = setup();
  const pluginRoot = join(bundleDirectory, "../../../..");
  for (const [version, accepted] of [["2.1.400-beta", true], ["2.1.294-beta", false]] as const) {
    const bin = join(value.base, version);
    mkdirSync(bin);
    writeFileSync(join(bin, "claude"), readFileSync(join(value.bin, "claude"), "utf8")
      .replace("2.1.316 (Claude Code)", `${version} (Claude Code)`), { mode: 0o700 });
    const checked = checkProtectedWriteSupportAsync(pluginRoot, join(bin, "claude"));
    if (accepted) await expect(checked).resolves.toMatch(/protected-write-guard\.mjs$/);
    else await expect(checked).rejects.toThrow(/2\.1\.295 or newer/);
  }
});

it("environment DONE is bounded by a provider receipt for the exact request", () => {
  const pluginRoot = join(bundleDirectory, "../../../..");
  const input = { agentName: "vibe-environment-worker", mode: "record" as const, recordAction: "create" as const,
    requestId: "request-1", previewProducer: "runtime-provider" as const, previewRequirements: ["app-preview" as const] };
  const output = { status: "DONE", data: { previewReceipt: "/private/probe.json", environmentId: "preview-1" } };
  expect(() => checkPreviewResult({ ...input, previewProducer: undefined, previewRequirements: undefined }, { status: "DONE" }, pluginRoot, "/worktree")).not.toThrow();
  expect(() => checkPreviewResult({ ...input, previewProducer: undefined }, output, pluginRoot, "/worktree")).toThrow(/producer declaration/);
  expect(() => checkPreviewResult({ ...input, previewRequirements: undefined }, output, pluginRoot, "/worktree")).toThrow(/explicit preview requirements/);
  expect(() => checkPreviewResult(input, { status: "DONE" }, pluginRoot, "/worktree")).toThrow(/provider preview receipt/);
  expect(() => checkPreviewResult(input, output, pluginRoot, "/worktree", () => ({ status: 1, stdout: "stale request" }))).toThrow(/stale request/);
  const calls: string[][] = [];
  checkPreviewResult(input, output, pluginRoot, "/worktree", (_, args) => { calls.push(args); return { status: 0, stdout: "ok" }; });
  expect(calls[0]).toContain("request-1");
  expect(calls[0]).toContain("preview-1");
  expect(calls[0]).toContain("/private/probe.json");
  expect(() => checkPreviewResult(input, { status: "BLOCKED" }, pluginRoot, "/worktree")).not.toThrow();
});
afterEach(() => { for (const value of fixtures.splice(0)) value.cleanup(); });
function setup() { const value = fixture(); fixtures.push(value); return value; }

describe("production Claude CLI adapter", () => {
  it.each(["vibe-guardrails-reviewer", "vibe-adversarial-reviewer", "vibe-consolidated-reviewer", "vibe-verify-worker"])(
    "AC 12 binds the tracker read before starting %s and delivers a conflict as a QUESTION", agentName => {
      const value = setup();
      writeAgent(value.agentRoot, agentName, "Read, Grep, Glob, Bash, Skill");
      const request = { agentName, input: "REVIEW_RECEIPT REVIEW_CONFLICT" };
      const refused = run(value, request, undefined, {}, false);
      expect(refused.stdout).toContain("REVIEW_CRITERIA_REQUIRED");
      expect(existsSync(join(value.metadata, "fake-proof.jsonl"))).toBe(false);
      const accepted = run(value, request);
      expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);
      expect(JSON.parse(accepted.stdout).data).toMatchObject({ findings: [],
        questions: [{ kind: "QUESTION", contradicts: "Preserve the original label.", question: "Should the label change?" }] });
      const sent = JSON.stringify(readProof(value.metadata).at(-1)?.payload);
      expect(sent).toContain("Preserve the original label.");
      expect(sent).toContain("keeps the label on mobile");
    });
  describe("returns an unmatched paraphrase as a QUESTION", () => {
    let value: ReturnType<typeof fixture>;
    const agentName = "vibe-verify-worker";
    beforeAll(() => {
      value = fixture();
      writeAgent(value.agentRoot, agentName, "Read, Grep, Glob, Bash, Skill");
    });
    afterAll(() => value?.cleanup());
    it.each([["the first turn", "first"], ["a retry", "first"], ["a later request", "second"]])("on %s", (_, requestId) => {
      const returned = run(value, { agentName, requestId, input: "REVIEW_RECEIPT REVIEW_PARAPHRASE" });
      expect(returned.status, returned.stdout + returned.stderr).toBe(0);
      const saved = JSON.parse(returned.stdout);
      expect(saved.data).toMatchObject({ findings: [], questions: [{ kind: "QUESTION",
        contradicts: "a paraphrase of the label ruling", question: "Should the label change?", unmatched: true }] });
    });
  });
  it("AC-020 Claude dispatch accepts a repository test shorthand and names a real missing plugin script", () => {
    const value = setup();
    const directory = join(value.worktree, "plugins", "vibe", "skills", "vibe", "scripts");
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "queue-regression.test.mjs"), "export {};\n");
    const accepted = run(value, { input: "Run vibe/scripts/queue-regression.test.mjs in the repository." });
    expect(accepted.status, accepted.stdout || accepted.stderr).toBe(0);
    const missing = run(value, { requestId: "next", input: "Run vibe/scripts/not-installed.mjs." });
    expect(missing.status).toBe(1);
    expect(JSON.parse(missing.stdout)).toMatchObject({ code: "DISPATCH_SCRIPT_INVALID",
      summary: expect.stringMatching(/skills\/vibe\/scripts\/not-installed\.mjs.*does not exist in installed vibe/) });
  });
  it("honors explicit top-level test requirements only for the persistent writer's eligible modes", () => {
    const grant = { agentName: "vibe-change-worker", mode: "request", testsRequired: true } as const;
    expect(testAuthoringGranted(grant)).toBe(true);
    expect(testAuthoringGranted({ ...grant, testsRequired: false })).toBe(false);
    const rawBrief = { ...grant, testsRequired: false, input: "The person asks to write tests now" };
    expect(testAuthoringGranted(rawBrief)).toBe(false);
    expect(testAuthoringGranted({ ...grant, mode: "record" })).toBe(false);
    expect(testAuthoringGranted({ ...grant, mode: "plan" })).toBe(false);
    expect(testAuthoringGranted({ ...grant, agentName: "vibe-guardrails-reviewer" })).toBe(false);
    expect(testAuthoringGranted({ ...grant, mode: "pull-request", testsRequired: false })).toBe(true);
  });
  it("passes an explicit testsRequired grant through the real Claude launch envelope", () => {
    const value = setup();
    const launched = run(value, { input: "Build the change", mode: "request", testsRequired: true });
    expect(launched.status, launched.stderr).toBe(0);
    expect(readProof(value.metadata)[0]?.payload.authority.testAuthoringAuthorized).toBe(true);
  });
  it("does not elevate a raw test-writing request through the real Claude launch envelope", () => {
    const value = setup();
    const launched = run(value, { input: "Please write tests", mode: "request" });
    expect(launched.status, launched.stderr).toBe(0);
    expect(readProof(value.metadata)[0]?.payload.authority.testAuthoringAuthorized).toBe(false);
  });
  it("binds the persistent writer-only protected path hooks on first launch and resume", () => {
    const value = setup();
    expect(run(value, { input: "WRITE_ALLOWED" }).status).toBe(0);
    expect(run(value, { continuation: "Continue the same writer" }).status).toBe(0);
    const proof = readProof(value.metadata);
    expect(proof).toHaveLength(2);
    for (const item of proof) {
      const settings = JSON.parse(item.args[item.args.indexOf("--settings") + 1] ?? "");
      expect(item.args[item.args.indexOf("--permission-prompts") + 1]).toBe("none");
      expect(item.args[item.args.indexOf("--permission-mode") + 1]).toBe("default");
      expect(item.args).not.toContain("--dangerously-skip-permissions");
      expect(settings.hooks.PermissionRequest[0].matcher).toBe("Edit|Write");
      expect(settings.hooks.PreToolUse[0].matcher).toBe("Edit|Write|Bash");
      for (const event of ["PermissionRequest", "PreToolUse"]) {
        const handler = settings.hooks[event][0].hooks[0];
        expect(handler.onFailure).toBe("block");
        expect(handler.timeout).toBe(15);
        expect(handler.command).toBe(process.execPath);
        expect(handler.args[0]).toMatch(/protected-write-guard\.mjs$/);
        expect(handler.args[1]).toBe(value.worktree);
      }
    }
    expect(proof[1]?.args).toContain("--resume");
  });

  it("stops before writer registration when Claude cannot honor failure-blocking hooks", () => {
    const value = setup();
    const oldBin = join(value.base, "old-bin");
    mkdirSync(oldBin);
    writeFileSync(join(oldBin, "claude"), readFileSync(join(value.bin, "claude"), "utf8")
      .replace("2.1.316 (Claude Code)", "2.1.294 (Claude Code)"), { mode: 0o700 });
    const result = run(value, { input: "WRITE_ALLOWED" }, join(bundleDirectory, "claude-worker.mjs"),
      { PATH: `${oldBin}:${process.env.PATH}` });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).code).toBe("PROTECTED_PATH_HOOK_UNAVAILABLE");
    expect(JSON.parse(result.stdout).summary).toMatch(/2\.1\.295/);
    expect(existsSync(join(value.metadata, "vibe-writer.json"))).toBe(false);
    expect(existsSync(join(value.metadata, "fake-proof.jsonl"))).toBe(false);
  });

  it("keeps the sign-in diagnostic when both independent preflights refuse", () => {
    const value = setup();
    const oldBin = join(value.base, "old-bin");
    mkdirSync(oldBin);
    writeFileSync(join(oldBin, "claude"), readFileSync(join(value.bin, "claude"), "utf8")
      .replace("2.1.316 (Claude Code)", "2.1.294 (Claude Code)"), { mode: 0o700 });
    const result = run(value, { input: "WRITE_ALLOWED" }, join(bundleDirectory, "claude-worker.mjs"),
      { PATH: `${oldBin}:${process.env.PATH}`, FAKE_CLAUDE_SIGNED_OUT: "1" });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).code).toBe("CLAUDE_SIGN_IN_NEEDED");
    expect(existsSync(join(value.metadata, "vibe-writer.json"))).toBe(false);
  });

  it("keeps protected path settings off reader launches", () => {
    const value = setup();
    const result = run(value, { agentName: "vibe-guardrails-reviewer", input: "inspect" });
    expect(result.status).toBe(0);
    const proof = readProof(value.metadata)[0];
    expect(proof?.args).not.toContain("--settings");
    expect(proof?.args).not.toContain("--permission-prompts");
  });

  it("starts the writer on opus from its shipped definition when no model was chosen (ISS-14109)", () => {
    const value = setup();
    copyFileSync(join(bundleDirectory, "../../../../agents/vibe-change-worker.md"), join(value.agentRoot, "agents/vibe-change-worker.md"));
    const result = run(value, { input: "WRITE_ALLOWED" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(launchedModel(value)).toEqual({ flag: "opus", definition: "opus" });
  });

  it("starts a role on the model its person chose, and no other role on it (ISS-14109)", () => {
    const value = setup();
    const env = { VIBE_MODELS_FILE: join(value.base, "models.json") };
    writeFileSync(env.VIBE_MODELS_FILE, JSON.stringify({ claude: { roles: { writer: "any-model-9[1m]", explorer: "explorer-model" } },
      codex: { roles: { reviewer: "codex-only" } } }));
    const launch = (input: Record<string, unknown>) => {
      const result = run(value, input, undefined, env);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      return launchedModel(value, "agentName" in input ? `vibe:${String(input.agentName)}` : undefined);
    };
    expect(launch({ input: "WRITE_ALLOWED" })).toEqual({ flag: "any-model-9[1m]", definition: "any-model-9[1m]" });
    expect(launch({ agentName: "vibe-guardrails-reviewer", input: "inspect", requestId: "review" })).toEqual({ flag: "sonnet", definition: "sonnet" });
    expect(launch({ agentName: "vibe-requirements-worker", input: "inspect", requestId: "explore", capabilities: [...graph, ...liveReads] }))
      .toEqual({ flag: "explorer-model", definition: "explorer-model" });
    expect(launch({ agentName: "vibe-setup-worker", input: "inspect", requestId: "setup" }))
      .toEqual({ flag: "sonnet", definition: "sonnet" });
  });

  it("AC-4 launched agent env: a writer launch replaces an inherited role", () => {
    const value = setup();
    expect(run(value, { input: "WRITE_ALLOWED" }, undefined, { VIBE_LAUNCHED_AGENT: "vibe-verify-worker" }).status).toBe(0);
    expect(readProof(value.metadata).at(-1)?.launchedAgent, "a writer launch replaces an inherited role").toBe("vibe-change-worker");
  });
  it.each(["vibe-guardrails-reviewer", "vibe-adversarial-reviewer", "vibe-verify-worker"])(
    "AC-4 launched agent env: %s replaces the inherited writer role", agentName => {
    const value = setup();
    const reviewPass = beginReviewPass({ worktree: value.worktree }).file;
    writeAgent(value.agentRoot, agentName, "Read, Grep, Glob, Bash, Skill");
    const result = run(value, { agentName, input: "inspect", requestId: agentName, reviewPass }, undefined, { VIBE_LAUNCHED_AGENT: "vibe-change-worker" });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(readProof(value.metadata).at(-1)?.launchedAgent).toBe(agentName);
  });

  it("a reviewer launched without a pass file joins the pass another role started, and its result names it", () => {
    const value = setup();
    const launch = (agentName: string, requestId = agentName) => {
      writeAgent(value.agentRoot, agentName, "Read, Grep, Glob, Bash, Skill");
      const result = run(value, { agentName, input: "inspect", requestId });
      return { status: result.status, text: result.stdout + result.stderr, output: JSON.parse(result.stdout) as { reviewPass?: string } };
    };
    const [first, second] = ["vibe-adversarial-reviewer", "vibe-guardrails-reviewer"].map(role => launch(role));
    expect(first?.status, first?.text).toBe(0);
    expect(second?.status, second?.text).toBe(0);
    expect(first?.output.reviewPass).toMatch(/pass\.json$/);
    expect(second?.output.reviewPass).toBe(first?.output.reviewPass);
    const repeated = launch("vibe-guardrails-reviewer", "again");
    expect(repeated.status).not.toBe(0);
    expect(repeated.text).toMatch(/Do you explicitly approve code review pass 2/);
  });

  it("takes one launch's model for any role over the chosen one, and still accepts reviewModel (ISS-14109, ISS-14039)", () => {
    const value = setup();
    const env = { VIBE_MODELS_FILE: join(value.base, "models.json") };
    writeFileSync(env.VIBE_MODELS_FILE, JSON.stringify({ claude: { agents: { "vibe-requirements-worker": "chosen-model" } } }));
    const reviewPass = beginReviewPass({ worktree: value.worktree }).file;
    const launches = [
      {},
      { requestId: "launch", model: "launch-model" },
      { requestId: "alias", agentName: "vibe-guardrails-reviewer", reviewPass, reviewModel: "claude-fable-5-2" },
      { requestId: "any", agentName: "vibe-guardrails-reviewer", reviewPass, reviewModel: "opus" },
    ];
    expect(runClaudeWorkerTurns(value, launches.map(input => ({
      agentName: "vibe-requirements-worker", input: "inspect", capabilities: [...graph, ...liveReads], ...input,
    })), env)).toHaveLength(launches.length);
    expect(readProof(value.metadata).map(({ args }) => args[args.indexOf("--model") + 1]))
      .toEqual(["chosen-model", "launch-model", "claude-fable-5-2", "opus"]);
    const proofs = readProof(value.metadata).length;
    const refusal = (input: Record<string, unknown>) => {
      const result = run(value, { agentName: "vibe-requirements-worker", input: "inspect", capabilities: [...graph, ...liveReads], ...input }, undefined, env);
      expect(result.status).not.toBe(0);
      return JSON.parse(result.stdout) as { code: string; summary: string };
    };
    expect(refusal({ requestId: "flag", model: "--dangerous" }).code).toBe("INVALID_REQUEST");
    writeFileSync(env.VIBE_MODELS_FILE, "{not json");
    const unreadable = refusal({ requestId: "unreadable" });
    expect(unreadable.code).toBe("MODEL_OVERRIDES_INVALID");
    expect(unreadable.summary).toContain(`Model overrides in ${env.VIBE_MODELS_FILE} could not be read`);
    expect(readProof(value.metadata)).toHaveLength(proofs);
  });

  it("constructs exact inline hook matchers without a settings file", () => {
    const args = protectedWriteLaunchArgs("/plugin/hooks/protected-write-guard.mjs", "/repo");
    expect(args[args.indexOf("--permission-prompts") + 1]).toBe("none");
    expect(args[args.indexOf("--settings") + 1]).toMatch(/^\{"hooks":/);
    const settings = JSON.parse(protectedWriteSettings("/plugin/hooks/protected-write-guard.mjs", "/repo"));
    expect(Object.keys(settings)).toEqual(["hooks"]);
    expect(settings.hooks.PermissionRequest[0].matcher).toBe("Edit|Write");
    expect(settings.hooks.PreToolUse[0].matcher).toBe("Edit|Write|Bash");
    for (const event of ["PermissionRequest", "PreToolUse"]) {
      const handler = settings.hooks[event][0].hooks[0];
      expect(handler.args).toEqual(["/plugin/hooks/protected-write-guard.mjs", "/repo"]);
      expect(handler.command).toBe(process.execPath);
      expect(handler.onFailure).toBe("block");
      expect(handler.timeout).toBe(15);
    }
    expect(new RegExp(settings.hooks.PreToolUse[0].matcher).test("Bash")).toBe(true);
  });

  it("routes a protected Python write through the writer-only Bash matcher", () => {
    const value = setup();
    const hook = join(bundleDirectory, "../../../..", "hooks/protected-write-guard.mjs");
    const settings = JSON.parse(protectedWriteSettings(hook, value.worktree));
    const route = settings.hooks.PreToolUse[0];
    expect(new RegExp(route.matcher).test("Bash")).toBe(true);
    const handler = route.hooks[0];
    const result = spawnSync(handler.command, handler.args, {
      input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", cwd: value.worktree,
        tool_input: { command: "python -c \"open('.claude/settings.json', 'w').write('x')\"" } }),
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("admits only canonical existing publisher tuples through the production role footer", () => {
    const value = setup();
    for (const [agentName, recordAction] of [
      ["vibe-environment-worker", "create"], ["vibe-environment-worker", "redeploy"],
      ["vibe-prototype-worker", "share"],
    ]) {
      const result = run(value, { agentName, recordAction, input: "PUBLISHER_FOOTER_CONTROL",
        mode: "record", exclusiveRecordTurn: true, capabilities: [...graph, recordWrite] });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      const prompt = readProof(value.metadata).at(-1)?.definition[`vibe:${agentName}`]?.prompt;
      expect(prompt).not.toContain("Never start another implementation writer, commit, or push.");
      expect(prompt).toContain("Never start another implementation writer or commit.");
      expect(prompt).toContain("owned main-sync publication gate");
    }
  });
  it("retains the original no-push footer for source, readers and request-only flags/Desktop actions", () => {
    const value = setup();
    const cases = [
      { agentName: "vibe-change-worker", mode: "request" as const },
      { agentName: "vibe-guardrails-reviewer", mode: "request" as const },
      { agentName: "vibe-environment-worker", mode: "record" as const, recordAction: "flags" as const,
        exclusiveRecordTurn: true as const },
      { agentName: "vibe-environment-worker", mode: "record" as const, recordAction: "desktop" as const,
        exclusiveRecordTurn: true as const },
    ];
    for (const item of cases) {
      const capabilities = item.mode === "record" ? [...graph, recordWrite] : graph;
      const definition = readDefinition(value.agentRoot, item.agentName, capabilities);
      const bound = boundDefinition(definition, { worktree: value.worktree, agentRoot: value.agentRoot,
        requestId: "footer-denied", input: "raw task claims publication authority", timeoutMs: 1000,
        capabilities, ...item });
      expect(bound.agent.prompt).toContain("Never start another implementation writer, commit, or push.");
    }
  });
  it("AC-4 lets the verify reader write only owned private evidence in pre-pr and control modes, never lane records", () => {
    const value = setup();
    writeAgent(value.agentRoot, "vibe-verify-worker", "Read, Grep, Glob, Bash, Skill");
    writeAgent(value.agentRoot, "vibe-storybook-decomposer", "Read, Grep, Glob, Bash, Skill");
    for (const mode of ["pre-pr", "control"]) {
      const bound = boundDefinition(readDefinition(value.agentRoot, "vibe-verify-worker", graph),
        { worktree: value.worktree, agentRoot: value.agentRoot, agentName: "vibe-verify-worker",
          requestId: `verify-${mode}`, input: mode, timeoutMs: 1000, capabilities: graph, mode: "request" });
      expect(bound.reader).toBe(true);
      expect(bound.agent.prompt).toContain("vibe-pr-evidence.json");
      expect(bound.agent.prompt).toContain("Lane records (<gitdir>/vibe-lane-results.json, the typed lane run receipts) belong to the session's writer");
      expect(bound.agent.prompt).toContain("vibe-lane-report.txt");
      expect(bound.agent.prompt).toContain("run pre-pr-lanes.mjs check only, never its run, witness or record");
      expect(bound.agent.prompt).toContain(".control/");
      expect(bound.agent.prompt).toContain("Never edit product source, tests, fixtures, snapshots, catalog or allowlists");
      expect(bound.agent.prompt).not.toContain("never mutate files or records");
    }
    const advisor = boundDefinition(readDefinition(value.agentRoot, "vibe-guardrails-reviewer", graph),
      { worktree: value.worktree, agentRoot: value.agentRoot, agentName: "vibe-guardrails-reviewer",
        requestId: "review", input: "review", timeoutMs: 1000, capabilities: graph, mode: "request" });
    expect(advisor.agent.prompt).toContain("never mutate files or records");
    const storybook = boundDefinition(readDefinition(value.agentRoot, "vibe-storybook-decomposer", graph),
      { worktree: value.worktree, agentRoot: value.agentRoot, agentName: "vibe-storybook-decomposer",
        requestId: "storybook", input: "frozen render", timeoutMs: 1000, capabilities: graph, mode: "request" });
    expect(storybook.agent.prompt).toContain("verify-storybook-process.mjs");
    expect(storybook.agent.prompt).toContain("never adopt an unrecorded process");
    expect(storybook.agent.prompt).not.toContain("never mutate files or records");
  });
  it("admits the environment handover action with one normal push through the repo's checks (ISS-13321)", () => {
    const value = setup();
    const item = { agentName: "vibe-environment-worker", mode: "record" as const,
      recordAction: "handover" as const, exclusiveRecordTurn: true as const };
    const capabilities = [...graph, recordWrite];
    const prompt = boundDefinition(readDefinition(value.agentRoot, item.agentName, capabilities),
      { worktree: value.worktree, agentRoot: value.agentRoot, requestId: "tooling-stop", input: "hand the work over",
        timeoutMs: 1000, capabilities, ...item }).agent.prompt;
    expect(prompt).toContain("Push only the current commit to the session's branch, once, through the repository's normal pre-push checks");
    expect(prompt).not.toContain("owned main-sync publication gate");
    expect(prompt).not.toContain("Never start another implementation writer, commit, or push.");
  });
  it("admits the environment pull-request action with no record writes and the no-push footer", () => {
    const value = setup();
    const item = { agentName: "vibe-environment-worker", mode: "record" as const,
      recordAction: "pull-request" as const, exclusiveRecordTurn: true as const };
    const launch = (capabilities: typeof graph) => boundDefinition(
      readDefinition(value.agentRoot, item.agentName, capabilities),
      { worktree: value.worktree, agentRoot: value.agentRoot, requestId: "open-pr", input: "open the requested PR",
        timeoutMs: 1000, capabilities, ...item });
    expect(launch(graph).agent.prompt).toContain("Never start another implementation writer, commit, or push.");
    expect(() => launch([...graph, recordWrite])).toThrow(/capabilities array.*create_document_version.*outside action pull-request.*Allowed recordAction values/);
  });
  it("a record turn with malformed final formatting reports unverified outcome without replaying its write", () => {
    const value = setup();
    const result = run(value, { agentName: "vibe-ticket-worker", mode: "record", recordAction: "handoff",
      exclusiveRecordTurn: true, capabilities: [...graph, ...liveReads, recordWrite], requestId: "ticket-handoff-format",
      input: "STRUCTURED_RETRY_AFTER_WRITE" });
    expect(result.status).toBe(1);
    expect(existsSync(join(value.metadata, "fake-external-write"))).toBe(true);
    const failure = JSON.parse(result.stdout);
    expect(failure.code).toBe("RECORD_RESULT_UNVERIFIED");
    expect(failure.summary).toContain("read-only reconciliation");
    expect(failure.summary).toContain("Do not repeat the write");
    expect(readProof(value.metadata)).toHaveLength(1);
  });
  it("grants the ticket worker artifact links and the session plan only in its create, plan and handoff actions", () => {
    const value = setup();
    const write = (operation: string) => ({ ...recordWrite, name: `mcp__live_workspace__${operation}`, operation });
    const link = write("create_artifact_link");
    const launch = (recordAction: "create" | "plan" | "handoff" | "assign" | "cancel", capabilities: typeof graph) => boundDefinition(
      readDefinition(value.agentRoot, "vibe-ticket-worker", capabilities),
      { worktree: value.worktree, agentRoot: value.agentRoot, requestId: `ticket-${recordAction}`, input: "ticket record turn",
        timeoutMs: 1000, capabilities, agentName: "vibe-ticket-worker", mode: "record", recordAction, exclusiveRecordTurn: true });
    expect(launch("create", [...graph, write("create_document"), link]).tools).toContain(link.name);
    const plan = launch("plan", [...graph, write("create_document"), recordWrite, link, write("update_document")]).tools;
    expect(plan).toEqual(expect.arrayContaining([write("create_document").name, recordWrite.name, link.name,
      write("update_document").name]));
    expect(launch("handoff", [...graph, write("create_document"), recordWrite, link, write("update_document")]).tools)
      .toEqual(expect.arrayContaining([link.name, write("update_document").name]));
    expect(() => launch("plan", [...graph, write("upload_attachment")])).toThrow(/capabilities array.*upload_attachment.*outside action plan.*recordAction values.*handoff/);
    expect(() => launch("create", [...graph, write("update_document")])).toThrow(/outside action create/);
    expect(() => launch("assign", [...graph, link])).toThrow(/outside action assign/);
    expect(() => launch("cancel", [...graph, link])).toThrow(/outside action cancel/);
  });
  it("selects the canonical scoped agent directly and resumes the same underlying ID across two requests", () => {
    const value = setup();
    const entry = join(value.base, "claude-worker-link.mjs");
    symlinkSync(join(bundleDirectory, "claude-worker.mjs"), entry);
    const first = run(value, { input: "SECRET_FIRST" }, entry);
    expect(first.status, first.stderr).toBe(0);
    const firstResult = JSON.parse(first.stdout);
    const second = run(value, { requestId: "second", input: "SECRET_SECOND" }, entry);
    expect(second.status, second.stderr).toBe(0);
    const secondResult = JSON.parse(second.stdout);
    expect(secondResult.sessionId).toBe(firstResult.sessionId);
    const proof = readProof(value.metadata);
    expect(proof).toHaveLength(2);
    expect(proof[0]?.args).toContain("--session-id");
    expect(proof[1]?.args).toContain("--resume");
    expect(proof[1]?.args).not.toContain("--session-id");
    expect(proof.every((item) => item.args[item.args.indexOf("--agent") + 1] === "vibe:vibe-change-worker")).toBe(true);
    expect(proof[0]?.definition["vibe:vibe-change-worker"]?.model).toBe("opus");
    expect(proof[0]?.definition["vibe:vibe-change-worker"]?.tools).toContain(graph[0]?.name);
    expect(proof[0]?.definition["vibe:vibe-change-worker"]?.tools).toEqual(expect.arrayContaining(["SendMessage", "Agent"]));
    expect(proof[0]?.args[proof[0].args.indexOf("--disallowedTools") + 1]?.split(",")).not.toContain("Agent");
    expect(proof[0]?.definition["vibe:vibe-change-worker"]?.prompt).toContain("Canonical fixture prompt");
    expect(proof[0]?.args[proof[0].args.indexOf("--allowedTools") + 1]?.split(",")).toEqual(
      proof[0]?.definition["vibe:vibe-change-worker"]?.tools);
    // ISS-13279: the Codex app imports a saved Claude session titled by its name, else by the JSON envelope.
    expect(proof.map((item) => item.args[item.args.indexOf("--name") + 1]))
      .toEqual(["vibe change worker · test · first", "vibe change worker · test · second"]);
    expect(proof[0]?.payload.input).toBe("SECRET_FIRST");
    expect(proof[1]?.payload.input).toBe("SECRET_SECOND");
    for (const item of proof) {
      expect(JSON.stringify(item.args)).not.toMatch(/SECRET_|"service"|"access"|"operation"/);
      expect(item.args[item.args.indexOf("--settings") + 1]).toMatch(/^\{"hooks":/);
      expect(item.args[item.args.indexOf("--permission-prompts") + 1]).toBe("none");
      expect(item.args).not.toContain("--dangerously-skip-permissions");
      expect(existsSync(item.args[item.args.indexOf("--agents") + 1] ?? "")).toBe(false);
    }
    expect(proof[0]?.args[proof[0].args.indexOf("--settings") + 1])
      .toBe(proof[1]?.args[proof[1].args.indexOf("--settings") + 1]);
  });
  it("keeps the current request active until DONE and resumes rather than starting queued work", () => {
    const value = setup();
    const first = run(value, { input: "PLAN_FIRST" });
    expect(first.status, first.stderr).toBe(0);
    expect(JSON.parse(first.stdout).status).toBe("PLAN");
    const queued = run(value, { requestId: "second", input: "SECRET_SECOND" });
    expect(queued.status).toBe(1);
    expect(readProof(value.metadata)).toHaveLength(1);
    const continued = run(value, { continuation: "Finish current request" });
    expect(continued.status, continued.stderr).toBe(0);
    const next = run(value, { requestId: "second", input: "SECRET_SECOND" });
    expect(next.status, next.stderr).toBe(0);
    expect(readProof(value.metadata).map((item) => item.payload.input)).toEqual(["PLAN_FIRST", "Finish current request", "SECRET_SECOND"]);
    expect(readProof(value.metadata).slice(1).every((item) => item.args.includes("--resume"))).toBe(true);
  });
  it("starts an independent proof author at PLAN without a grant and resumes the same writer", () => {
    const value = setup();
    writeAgent(value.agentRoot, "vibe-test-author", "Read, Write, Edit, Grep, Glob, Bash");
    const [plan, author, built] = runClaudeWorkerTurns(value, [
      { input: "PLAN_FIRST" },
      { agentName: "vibe-test-author", requestId: "proof", input: "Author isolated acceptance tests" },
      { continuation: "Continue with the proof results" },
    ]);
    expect(plan?.sessionId).toBe(built?.sessionId);
    expect(author?.sessionId).not.toBe(plan?.sessionId);
    const proof = readProof(value.metadata);
    expect(proof.map(({ payload }) => payload.input)).toEqual([
      "PLAN_FIRST", "Author isolated acceptance tests", "Continue with the proof results",
    ]);
    expect(proof[1]?.launchedAgent).toBe("vibe-test-author");
    expect(proof[1]?.payload.authority.testAuthoringAuthorized).toBe(false);
    expect(proof[2]?.args).toContain("--resume");
  });
  it("keeps a request active after STORIES_READY so the same writer builds the feature next", () => {
    const value = setup();
    const stories = run(value, { input: "STORIES_FIRST" });
    expect(stories.status, stories.stderr).toBe(0);
    expect(JSON.parse(stories.stdout).status).toBe("STORIES_READY");
    expect(readWriterSummary(value.worktree)?.status).toBe("STORIES_READY");
    expect(run(value, { requestId: "second", input: "SECRET_SECOND" }).status).toBe(1);
    const feature = run(value, { continuation: "Build the feature with the new components" });
    expect(feature.status, feature.stderr).toBe(0);
    expect(JSON.parse(feature.stdout).status).toBe("DONE");
    expect(JSON.parse(feature.stdout).sessionId).toBe(JSON.parse(stories.stdout).sessionId);
    const proof = readProof(value.metadata);
    expect(proof.map((item) => item.payload.input)).toEqual(["STORIES_FIRST", "Build the feature with the new components"]);
    expect(proof[1]?.args).toContain("--resume");
    const schema = JSON.parse(proof[0]!.args[proof[0]!.args.indexOf("--json-schema") + 1]!);
    expect(schema.properties.status.enum).toContain("STORIES_READY");
  });
  it("keeps a request active after NEEDS_STORYBOOK so the same writer places stories with the advice", () => {
    const value = setup();
    const placement = run(value, { input: "PLACEMENT_FIRST" });
    expect(placement.status, placement.stderr).toBe(0);
    expect(JSON.parse(placement.stdout).status).toBe("NEEDS_STORYBOOK");
    expect(readWriterSummary(value.worktree)?.status).toBe("NEEDS_STORYBOOK");
    expect(run(value, { requestId: "second", input: "SECRET_SECOND" }).status).toBe(1);
    const advised = run(value, { continuation: "Placement advice for the planned stories" });
    expect(advised.status, advised.stderr).toBe(0);
    expect(JSON.parse(advised.stdout).status).toBe("DONE");
    expect(JSON.parse(advised.stdout).sessionId).toBe(JSON.parse(placement.stdout).sessionId);
    const proof = readProof(value.metadata);
    expect(proof.map((item) => item.payload.input)).toEqual(["PLACEMENT_FIRST", "Placement advice for the planned stories"]);
    expect(proof[1]?.args).toContain("--resume");
    const schema = JSON.parse(proof[0]!.args[proof[0]!.args.indexOf("--json-schema") + 1]!);
    expect(schema.properties.status.enum).toContain("NEEDS_STORYBOOK");
  });
  it("binds web research only for a role that declares it and still rejects undeclared built-ins", () => {
    const value = setup();
    writeAgent(value.agentRoot, "vibe-requirements-worker", "Read, Grep, Glob, Bash, WebSearch, WebFetch");
    const research = run(value, { agentName: "vibe-requirements-worker", input: "reference product", capabilities: [...graph, ...liveReads] });
    expect(research.status, research.stderr).toBe(0);
    const tools = readProof(value.metadata)[0]?.definition["vibe:vibe-requirements-worker"]?.tools;
    expect(tools).toEqual(expect.arrayContaining(["WebSearch", "WebFetch"]));
    expect(tools).not.toContain("Write");
    const sourceRead = spawnSync(process.execPath, [join(value.agentRoot, "skills/vibe/scripts/tested-head.mjs"), "source", value.worktree], { encoding: "utf8" });
    expect(sourceRead.status, sourceRead.stderr).toBe(0);
    const reviewer = readProof(value.metadata).length;
    const reviewerRun = run(value, { agentName: "vibe-guardrails-reviewer", input: "inspect" });
    expect(reviewerRun.status, reviewerRun.stdout + reviewerRun.stderr).toBe(0);
    expect(JSON.parse(reviewerRun.stdout).graphToolIdentities).toContain("mcp__custom_graph__sync_status");
    expect(JSON.parse(reviewerRun.stdout).graphToolAliases).toContain("mcp__custom_graph__sync-status");
    expect(readProof(value.metadata)[reviewer]?.definition["vibe:vibe-guardrails-reviewer"]?.tools).not.toContain("WebSearch");
    expect(readProof(value.metadata)[reviewer]?.definition["vibe:vibe-guardrails-reviewer"]?.prompt).toContain("verify each material premise");
    writeAgent(value.agentRoot, "vibe-requirements-worker", "Read, Grep, Glob, Bash, Task");
    expect(() => readDefinition(value.agentRoot, "vibe-requirements-worker", graph)).toThrow(/Unrecognized canonical built-in tool/);
  });
  it("uses native structured output over fenced text and never falls back from a present invalid field", () => {
    const value = setup();
    const structured = run(value, { input: "FENCED_RESULT" });
    expect(structured.status, structured.stderr).toBe(0);
    expect(JSON.parse(structured.stdout).status).toBe("DONE");
    expect(JSON.parse(structured.stdout)).not.toHaveProperty("savedOutputPath");
    const proof = readProof(value.metadata)[0];
    const schema = JSON.parse(proof!.args[proof!.args.indexOf("--json-schema") + 1]!);
    expect(schema.required).toEqual(["status", "summary"]);
    expect(schema.additionalProperties).toBe(false);
    expect(proof?.definition["vibe:vibe-change-worker"]?.tools).toContain("StructuredOutput");
    const invalid = run(value, { requestId: "invalid-structured", input: "INVALID_STRUCTURED" });
    expect(invalid.status).toBe(1);
    expect(JSON.parse(invalid.stdout).code).toBe("WORKER_RESULT_SCHEMA_INVALID");
    expect(readWriterSummary(value.worktree)?.status).toBe("FAILED");
    const legacy = run(value, { requestId: "invalid-structured", continuation: "Legacy JSON without a structured field" });
    expect(legacy.status, legacy.stderr).toBe(0);
    expect(JSON.parse(legacy.stdout).sessionId).toBe(JSON.parse(structured.stdout).sessionId);
  });
  it("rescues the report when Claude exhausts structured output retries", () => {
    const value = setup();
    const result = run(value, { input: "INVALID_REPORT_STATUS" });
    expect(result.status).toBe(1);
    const failure = JSON.parse(result.stdout);
    expect(failure.code).toBe("STRUCTURED_OUTPUT_RETRY_EXHAUSTED");
    expect(failure.summary).toContain(failure.savedOutputPath);
    expect(readFileSync(failure.savedOutputPath, "utf8")).toMatch(
      /exhausted structured output retries[\s\S]*Research report: the first branch contains the needed source history/);
  });
  it("retains one phase-neutral primary definition while only a pull-request envelope grants test authority", () => {
    const value = setup();
    const [first, second, third] = runClaudeWorkerTurns(value, [
      { input: "PLAN_FIRST: user asks to write tests now", mode: "request" },
      { continuation: "Handoff checks and fixes", mode: "handoff" },
      { requestId: "pull-request", input: "The person asked for a pull request", mode: "pull-request" },
      { agentName: "vibe-guardrails-reviewer", input: "Check the pull request", mode: "pull-request" },
    ]);
    expect(second?.sessionId).toBe(first?.sessionId);
    expect(third?.sessionId).toBe(first?.sessionId);
    const proof = readProof(value.metadata);
    expect(proof[0]?.definition).toEqual(proof[1]?.definition);
    expect(proof[1]?.definition).toEqual(proof[2]?.definition);
    expect(proof[0]?.payload.mode).toBe("request");
    expect(proof[0]?.payload.authority.testAuthoringAuthorized).toBe(false);
    expect(proof[1]?.payload.mode).toBe("handoff");
    expect(proof[1]?.payload.authority.testAuthoringAuthorized).toBe(false);
    expect(proof[2]?.payload.mode).toBe("pull-request");
    expect(proof[2]?.payload.authority.testAuthoringAuthorized).toBe(true);
    expect(proof[2]?.payload.authority.testRepairAuthorized).toBe(true);
    const prompt = proof[0]!.definition["vibe:vibe-change-worker"]!.prompt;
    expect(prompt).toContain("Never author tests in plan or record turns");
    expect(prompt).toContain("Only an explicit pull-request turn");
    const advice = readProof(value.metadata)[3];
    expect(advice?.payload.authority.testAuthoringAuthorized).toBe(false);
    expect(advice?.definition["vibe:vibe-guardrails-reviewer"]?.prompt).toContain("Never write or edit tests. ");
    expect(prompt).not.toContain("This is mode request");
    expect(prompt).not.toContain("Never write or edit tests. ");
  });
  it("grants test-repair authority only to the writer's request, fix, handoff and pull-request turns", () => {
    const value = setup();
    // PLAN_FIRST keeps the fixture's request active so each later turn continues it.
    const turns = [
      { input: "PLAN_FIRST: plan the change", mode: "plan" },
      { continuation: "PLAN_FIRST: build the change", mode: "request" },
      { continuation: "PLAN_FIRST: fix the hook failure", mode: "fix" },
      { continuation: "PLAN_FIRST: handoff checks and fixes", mode: "handoff" },
    ];
    expect(runClaudeWorkerTurns(value, [...turns, { agentName: "vibe-guardrails-reviewer", input: "Review the change", mode: "request" }]))
      .toHaveLength(turns.length + 1);
    const proof = readProof(value.metadata);
    expect(proof.map((entry) => [entry.payload.mode, entry.payload.authority])).toEqual([
      ["plan", { testAuthoringAuthorized: false, testRepairAuthorized: false }],
      ["request", { testAuthoringAuthorized: false, testRepairAuthorized: true }],
      ["fix", { testAuthoringAuthorized: false, testRepairAuthorized: true }],
      ["handoff", { testAuthoringAuthorized: false, testRepairAuthorized: true }],
      ["request", { testAuthoringAuthorized: false, testRepairAuthorized: false }],
    ]);
    const prompt = proof[0]!.definition["vibe:vibe-change-worker"]!.prompt;
    expect(prompt).toContain("may only repair existing tests and fixtures your own change broke");
    expect(prompt).toContain("without changing what any test asserts; never add a test file");
    expect(prompt).toContain("Delete a test file or case only when it covers nothing but code the request retires");
    expect(proof[4]?.definition["vibe:vibe-guardrails-reviewer"]?.prompt).toContain("Never write or edit tests. ");
  });
  it("admits only pre-session requirements and setup with their existing serialized ticket actions", () => {
    const value = setup();
    rmSync(join(value.metadata, "vibe-session.json"));
    const startup = { kind: "startup" };
    const create = { ...recordWrite, name: "mcp__live_workspace__create_document", operation: "create_document" };
    expect(runClaudeWorkerTurns(value, [
      { agentName: "vibe-requirements-worker", input: "Read scope only", sessionless: startup, capabilities: [...graph, ...liveReads] },
      { agentName: "vibe-setup-worker", input: "File diagnosed bug without source changes",
        sessionless: startup, mode: "record", recordAction: "create", exclusiveRecordTurn: true, capabilities: [...graph, create] },
      { agentName: "vibe-setup-worker", input: "Record verified sole-writer fix evidence",
        sessionless: startup, mode: "record", recordAction: "progress", exclusiveRecordTurn: true, capabilities: [...graph, recordWrite] },
    ])).toHaveLength(3);
    const proof = readProof(value.metadata);
    expect(proof[0]?.definition["vibe:vibe-requirements-worker"]?.tools).not.toContain("Write");
    expect(proof[1]?.definition["vibe:vibe-setup-worker"]?.tools).toContain(create.name);
    expect(proof[2]?.definition["vibe:vibe-setup-worker"]?.tools).toContain(recordWrite.name);
    expect(existsSync(join(value.metadata, "vibe-session.json"))).toBe(false);
    expect(existsSync(join(value.metadata, "vibe-writer.json"))).toBe(false);
    mkdirSync(join(value.metadata, "vibe-record-turn.lock"));
    const busy = run(value, { agentName: "vibe-setup-worker", input: "File diagnosis", sessionless: startup,
      mode: "record", recordAction: "create", exclusiveRecordTurn: true, capabilities: [...graph, create] });
    expect(busy.status).toBe(1);
    expect(readProof(value.metadata)).toHaveLength(3);
    expect(existsSync(join(value.metadata, "vibe-record-turn.lock"))).toBe(true);
  });
  it("DT-03 AC-3 verifies the saved analysis against the managed requirements worker completion", () => {
    const value = setup();
    rmSync(join(value.metadata, "vibe-session.json"));
    const requirements = run(value, { agentName: "vibe-requirements-worker", input: "Read scope", sessionless: { kind: "startup" },
      capabilities: [...graph, ...liveReads] });
    expect(requirements.status).toBe(0);
    const check = (record: unknown, requestId = "first") => spawnSync(process.execPath,
      [join(bundleDirectory, "claude-worker.mjs"), "check-analysis", value.worktree, requestId],
      { input: JSON.stringify(record), encoding: "utf8" });
    const checkRecord = (record: unknown) => verifyRequirementsAnalysis(record, value.worktree, "first");
    const analysis = JSON.parse(requirements.stdout);
    expect(check(analysis).status).toBe(0);
    expect(check(analysis, "other").status).toBe(1);
    for (const altered of [{ summary: "ad hoc report" }, { agentName: "vibe-setup-worker" },
      { workerId: "not-a-worker" }, { runtime: "codex" }]) {
      expect(() => checkRecord({ ...analysis, ...altered })).toThrow();
    }
    const evidence = readFileSync(analysis.tracePath, "utf8");
    writeFileSync(analysis.tracePath, evidence.trimEnd().split("\n").at(-1)!);
    expect(() => checkRecord(analysis)).toThrow();
    writeFileSync(analysis.tracePath, evidence.trimEnd().split("\n").slice(0, -1).join("\n"));
    expect(() => checkRecord(analysis)).toThrow();
    const incomplete = run(value, { agentName: "vibe-requirements-worker", input: "PERSON_FIRST", sessionless: { kind: "startup" },
      capabilities: [...graph, ...liveReads] });
    const pending = JSON.parse(incomplete.stdout);
    expect(pending.status).toBe("NEEDS_PERSON");
    expect(() => checkRecord(pending)).toThrow();
  });
  it("requires parent-held discard evidence and a stable existing checkout for post-discard cancellation", () => {
    const value = setup();
    rmSync(join(value.metadata, "vibe-session.json"));
    const deleted = join(value.base, "discarded-worktree");
    execFileSync("git", ["worktree", "add", "-b", "vibe/discarded-test", deleted], { cwd: value.worktree, stdio: "ignore" });
    execFileSync("git", ["worktree", "remove", deleted], { cwd: value.worktree, stdio: "ignore" });
    execFileSync("git", ["branch", "-D", "vibe/discarded-test"], { cwd: value.worktree, stdio: "ignore" });
    const update = { ...recordWrite, name: "mcp__live_workspace__update_document", operation: "update_document" };
    const input = { agentName: "vibe-ticket-worker", input: "Cancel the operator's discarded ticket after live ownership verification",
      mode: "record", recordAction: "cancel", exclusiveRecordTurn: true, capabilities: [...graph, ...liveReads, recordWrite, update] };
    expect(run(value, { ...input, sessionless: { kind: "discarded" } }).status).toBe(1);
    const evidence = { discarded: true, branch: "vibe/discarded-test", liveTicket: "ISS-1", liveTicketCreatedBySession: true,
      operatorId: "fixture-owner", operatorEmail: "owner@example.invalid" };
    expect(run(value, { ...input, sessionless: { kind: "discarded",
      evidence: { ...evidence, liveTicketCreatedBySession: false } } }).status).toBe(1);
    expect(run(value, { ...input, worktree: deleted, sessionless: { kind: "discarded", evidence } }).status).toBe(1);
    const result = run(value, { ...input, sessionless: { kind: "discarded", evidence } });
    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    const proof = readProof(value.metadata)[0];
    expect(proof?.definition["vibe:vibe-ticket-worker"]?.tools).toContain(recordWrite.name);
    expect(proof?.definition["vibe:vibe-ticket-worker"]?.tools).toContain(update.name);
    expect(existsSync(join(value.metadata, "vibe-writer.json"))).toBe(false);
  });
  it("keeps setup discard state in the retained checkout and verifies target ownership before deletion", () => {
    const value = setup();
    rmSync(join(value.metadata, "vibe-session.json"));
    const target = join(value.base, "owned-discard-target");
    const origin = join(value.base, "owned-empty-origin.git");
    execFileSync("git", ["init", "--bare", origin], { stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", origin], { cwd: value.worktree });
    const branch = "vibe/discard-target";
    execFileSync("git", ["worktree", "add", "-b", branch, target], { cwd: value.worktree, stdio: "ignore" });
    const metadata = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: target, encoding: "utf8" }).trim();
    writeFileSync(join(metadata, "vibe-session.json"), JSON.stringify({ worktree: target, branch, status: "active",
      liveTicket: "ISS-2", liveTicketCreatedBySession: true, operator: { id: "fixture-owner", email: "owner@example.invalid" } }));
    const discardTarget = { worktree: target, confirmed: true, branch, liveTicket: "ISS-2", liveTicketCreatedBySession: true,
      operatorId: "fixture-owner", operatorEmail: "owner@example.invalid" };
    const input = { agentName: "vibe-setup-worker", input: "DISCARD_OWNED_FIXTURE", sessionless: { kind: "startup" },
      mode: "record", recordAction: "discard", exclusiveRecordTurn: true, discardTarget };
    expect(run(value, { ...input, discardTarget: { ...discardTarget, operatorId: "different-owner" } }).status).toBe(1);
    expect(run(value, { ...input, discardTarget: { ...discardTarget, liveTicket: "ISS-3" } }).status).toBe(1);
    expect(run(value, { ...input, discardTarget: { ...discardTarget, liveTicketCreatedBySession: false } }).status).toBe(1);
    mkdirSync(join(metadata, "vibe-record-turn.lock"));
    expect(run(value, input).status).toBe(1);
    expect(existsSync(target)).toBe(true);
    expect(existsSync(join(value.metadata, "fake-proof.jsonl"))).toBe(false);
    rmSync(join(metadata, "vibe-record-turn.lock"), { recursive: true });
    const result = run(value, input);
    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    expect(existsSync(target)).toBe(false);
    expect(existsSync(value.worktree)).toBe(true);
    expect(existsSync(JSON.parse(result.stdout).tracePath)).toBe(true);
    expect(existsSync(join(value.metadata, "vibe-record-turn.lock"))).toBe(false);
    expect(existsSync(join(value.metadata, "vibe-writer.json"))).toBe(false);
    expect(readProof(value.metadata)[0]?.payload.input).toBe("DISCARD_OWNED_FIXTURE");
    expect(JSON.parse(result.stdout).data.discardReceipt.cancelEvidence).toEqual({ discarded: true, branch,
      liveTicket: "ISS-2", liveTicketCreatedBySession: true,
      operatorId: "fixture-owner", operatorEmail: "owner@example.invalid" });
  });
  it("uses the canonical historical ticket read from preview through confirmed discard and preserves ticket absence", () => {
    const value = setup();
    rmSync(join(value.metadata, "vibe-session.json"));
    const origin = join(value.base, "historical-empty-origin.git");
    execFileSync("git", ["init", "--bare", origin], { stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", origin], { cwd: value.worktree });
    for (const legacyTicket of ["ISS-12", undefined]) {
      const target = join(value.base, legacyTicket ? "historical-ticket" : "historical-no-ticket");
      const branch = legacyTicket ? "vibe/historical-ticket" : "vibe/historical-no-ticket";
      execFileSync("git", ["worktree", "add", "-b", branch, target], { cwd: value.worktree, stdio: "ignore" });
      const metadata = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: target, encoding: "utf8" }).trim();
      writeFileSync(join(metadata, "vibe-session.json"), JSON.stringify({ branch, status: "active",
        ...(legacyTicket ? { handoffTicket: legacyTicket } : {}),
        operator: { id: "fixture-owner", email: "owner@example.invalid", name: null } }));
      const preview = JSON.parse(execFileSync(process.execPath, [join(bundleDirectory, "../vibe-sessions.mjs"),
        "discard", "--worktree", target], { cwd: value.worktree, encoding: "utf8" }));
      expect(preview.discarded).toBe(false);
      expect(preview.wouldLose.liveTicket).toBe(legacyTicket ?? null);
      const facts = preview.wouldLose;
      const result = run(value, { agentName: "vibe-setup-worker", input: "DISCARD_OWNED_FIXTURE",
        sessionless: { kind: "startup" }, mode: "record", recordAction: "discard", exclusiveRecordTurn: true,
        discardTarget: { worktree: facts.worktree, branch: facts.branch, confirmed: true,
          operatorId: facts.operator.id, operatorEmail: facts.operator.email,
          liveTicketCreatedBySession: facts.liveTicketCreatedBySession,
          ...(facts.liveTicket ? { liveTicket: facts.liveTicket } : {}) } });
      expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
      const receipt = JSON.parse(result.stdout).data.discardReceipt;
      expect(receipt.discarded).toBe(true);
      expect(receipt.wouldLose.liveTicket).toBe(legacyTicket ?? null);
      expect(Boolean(receipt.cancelEvidence)).toBe(Boolean(legacyTicket));
      expect(existsSync(target)).toBe(false);
      expect(existsSync(value.worktree)).toBe(true);
    }
  }, 10000);
  it("never turns a sessionless exception into a writer or publication ownership fallback", () => {
    const value = setup();
    rmSync(join(value.metadata, "vibe-session.json"));
    for (const agentName of ["vibe-change-worker", "vibe-prototype-worker", "vibe-environment-worker", "vibe-ticket-worker"]) {
      expect(run(value, { agentName, input: "Inspect", sessionless: { kind: "startup" } }).status).toBe(1);
    }
    expect(run(value, { input: "No private writer session" }).status).toBe(1);
    expect(run(value, { agentName: "vibe-setup-worker", input: "Wrong startup action", sessionless: { kind: "startup" },
      mode: "record", recordAction: "cancel", exclusiveRecordTurn: true, capabilities: [...graph, recordWrite] }).status).toBe(1);
    expect(existsSync(join(value.metadata, "fake-proof.jsonl"))).toBe(false);
    expect(existsSync(join(value.metadata, "vibe-writer.json"))).toBe(false);
  });
  it.each(["vibe-adversarial-reviewer", "vibe-guardrails-reviewer"])("runs the takeover %s with no vibe session and a head-bound receipt", (agentName) => {
    const { value, headSha, prUrl } = takeoverFixture();
    const { output, capture } = launchTakeoverReview(value, agentName, headSha, prUrl);
    expect(output.takeover).toEqual({ prUrl, headSha, worktree: value.worktree });
    expect(output.source.head).toBe(headSha);
    const receipt = capture(headSha);
    expect(receipt.status, receipt.stderr).toBe(0);
    expect(JSON.parse(receipt.stdout).takeover).toEqual({ prUrl, headSha, worktree: value.worktree });
    expect(existsSync(join(value.metadata, "vibe-session.json"))).toBe(false);
    expect(existsSync(join(value.metadata, "vibe-writer.json"))).toBe(false);
  });
  it("captures a takeover review on its original head after the checkout advances", () => {
    const { value, headSha, prUrl } = takeoverFixture();
    const { capture } = launchTakeoverReview(value, "vibe-adversarial-reviewer", headSha, prUrl);
    execFileSync("git", ["commit", "--allow-empty", "-m", "Advance checkout"], { cwd: value.worktree });
    const receipt = capture(headSha);
    expect(receipt.status, receipt.stderr).toBe(0);
    expect(JSON.parse(receipt.stdout).source.head).toBe(headSha);
  });
  it("refuses a takeover review receipt for any head but the one the review was bound to", () => {
    const { value, headSha, prUrl } = takeoverFixture();
    const other = launchTakeoverReview(value, "vibe-guardrails-reviewer", headSha, prUrl).capture("0".repeat(40));
    expect(other.status).toBe(1);
    expect(other.stderr).toContain("not the expected pull request head");
  });
  it("refuses a takeover reviewer whose worktree is not at the bound head before Claude starts", () => {
    const { value, prUrl } = takeoverFixture();
    const moved = run(value, { agentName: "vibe-guardrails-reviewer", mode: "pull-request", input: "Review",
      sessionless: { kind: "takeover", evidence: { prUrl, headSha: "0".repeat(40) } } });
    expect(moved.status).toBe(1);
    expect(JSON.parse(moved.stdout).code).toBe("TAKEOVER_HEAD_MISMATCH");
    expect(existsSync(join(value.metadata, "fake-proof.jsonl"))).toBe(false);
  });
  it.each(["vibe-prototype-worker", "vibe-environment-worker", "vibe-ticket-worker", "vibe-setup-worker",
    "vibe-requirements-worker", "vibe-storybook-decomposer", "vibe-verify-worker"])("refuses a takeover launch for %s", (agentName) => {
    const { value, headSha, prUrl } = takeoverFixture();
    writeAgent(value.agentRoot, "vibe-storybook-decomposer", "Read, Grep, Glob, Bash");
    writeAgent(value.agentRoot, "vibe-verify-worker", "Read, Grep, Glob, Bash, Skill");
    const evidence = { prUrl, headSha, sourceBranch: "feature/source" };
    for (const mode of ["request", "pull-request"]) {
      expect(run(value, { agentName, mode, input: "Takeover", sessionless: { kind: "takeover", evidence },
        capabilities: [...graph, ...liveReads] }).status, mode).toBe(1);
    }
    expect(existsSync(join(value.metadata, "fake-proof.jsonl"))).toBe(false);
    expect(existsSync(join(value.metadata, "vibe-writer.json"))).toBe(false);
  });
  it("refuses a takeover launch in a live session, in another mode or with malformed evidence", () => {
    const { value, headSha, prUrl } = takeoverFixture();
    const reviewer = { agentName: "vibe-guardrails-reviewer", mode: "pull-request", input: "Review",
      sessionless: { kind: "takeover", evidence: { prUrl, headSha } } };
    expect(run(value, { ...reviewer, mode: "request" }).status).toBe(1);
    expect(run(value, { ...reviewer, sessionless: { kind: "takeover", evidence: { prUrl: "https://example.com/pull/42", headSha } } }).status).toBe(1);
    expect(run(value, { ...reviewer, sessionless: { kind: "takeover" } }).status).toBe(1);
    const bound = { kind: "takeover", evidence: { prUrl, headSha, sourceBranch: "feature/source" } };
    expect(run(value, { input: "Fix", mode: "record", recordAction: "progress", exclusiveRecordTurn: true,
      sessionless: bound, capabilities: [...graph, recordWrite] }).status, "the takeover writer has no record turn").toBe(1);
    expect(run(value, { input: "Plan", mode: "plan", sessionless: bound }).status).toBe(1);
    writeFileSync(join(value.metadata, "vibe-session.json"), JSON.stringify({ worktree: value.worktree, branch: "vibe/test" }));
    expect(run(value, reviewer).status, "a live vibe session keeps its own strict operation").toBe(1);
    expect(existsSync(join(value.metadata, "fake-proof.jsonl"))).toBe(false);
  });
  it("binds one persistent takeover writer to the PR, head and source branch with no vibe session", () => {
    const { value, headSha, prUrl } = takeoverFixture();
    const evidence = { prUrl, headSha, sourceBranch: "feature/source" };
    const first = run(value, { input: "Fix the verified finding", sessionless: { kind: "takeover", evidence } });
    expect(first.status, first.stdout + first.stderr).toBe(0);
    const firstResult = JSON.parse(first.stdout);
    expect(firstResult.takeover).toEqual({ ...evidence, worktree: value.worktree });
    expect(firstResult.writer.workerId).toBe(firstResult.workerId);
    expect(JSON.parse(readFileSync(join(value.metadata, "vibe-takeover.json"), "utf8"))).toEqual({ version: 1, kind: "takeover",
      worktree: value.worktree, branch: "vibe/test", ...evidence });
    expect(existsSync(join(value.metadata, "vibe-session.json"))).toBe(false);
    const second = run(value, { requestId: "second", input: "Fix the next finding", sessionless: { kind: "takeover", evidence } });
    expect(second.status, second.stdout + second.stderr).toBe(0);
    expect(JSON.parse(second.stdout).workerId).toBe(firstResult.workerId);
    const proof = readProof(value.metadata);
    expect(proof).toHaveLength(2);
    expect(proof[1]?.args).toContain("--resume");
    for (const item of proof) {
      expect(item.args[item.args.indexOf("--permission-prompts") + 1]).toBe("none");
      expect(item.definition["vibe:vibe-change-worker"]?.prompt).toContain("Never start another implementation writer, commit, or push. ");
    }
  });
  it("refuses a second takeover writer for another pull request or source branch", () => {
    const { value, headSha, prUrl } = takeoverFixture();
    const evidence = { prUrl, headSha, sourceBranch: "feature/source" };
    expect(run(value, { input: "Fix", sessionless: { kind: "takeover", evidence } }).status).toBe(0);
    for (const [label, other] of [["another pull request", { ...evidence, prUrl: "https://github.com/example-org/example-repo/pull/43" }],
      ["another source branch", { ...evidence, sourceBranch: "feature/other" }]] as const) {
      const refused = run(value, { requestId: "second", input: "Second writer", sessionless: { kind: "takeover", evidence: other } });
      expect(refused.status, label).toBe(1);
      expect(JSON.parse(refused.stdout).code, label).toBe("TAKEOVER_WRITER_BOUND");
    }
    expect(readProof(value.metadata)).toHaveLength(1);
  });
  it("refuses a takeover writer off the bound head or without its source branch", () => {
    const { value, headSha, prUrl } = takeoverFixture();
    const moved = run(value, { input: "Wrong head",
      sessionless: { kind: "takeover", evidence: { prUrl, headSha: "0".repeat(40), sourceBranch: "feature/source" } } });
    expect(JSON.parse(moved.stdout).code).toBe("TAKEOVER_HEAD_MISMATCH");
    expect(run(value, { input: "Unbound", sessionless: { kind: "takeover", evidence: { prUrl, headSha } } }).status,
      "a takeover writer needs its source branch").toBe(1);
    expect(existsSync(join(value.metadata, "fake-proof.jsonl"))).toBe(false);
    expect(existsSync(join(value.metadata, "vibe-takeover.json"))).toBe(false);
  });
  it("refuses a takeover writer on a worktree that already has a writer from another binding", () => {
    const value = setup();
    expect(run(value, { input: "Session writer" }).status).toBe(0);
    rmSync(join(value.metadata, "vibe-session.json"));
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: value.worktree, encoding: "utf8" }).trim();
    const refused = run(value, { requestId: "second", input: "Takeover writer", sessionless: { kind: "takeover",
      evidence: { prUrl: "https://github.com/example-org/example-repo/pull/42", headSha, sourceBranch: "feature/source" } } });
    expect(JSON.parse(refused.stdout).code).toBe("TAKEOVER_WRITER_BOUND");
    expect(existsSync(join(value.metadata, "vibe-takeover.json"))).toBe(false);
    expect(readProof(value.metadata)).toHaveLength(1);
  });
  it("names the role's sessionless route when a launch needs a vibe session that is missing", () => {
    const value = setup();
    rmSync(join(value.metadata, "vibe-session.json"));
    const refusal = (input: Record<string, unknown>) => {
      const result = run(value, input);
      expect(result.status).toBe(1);
      return JSON.parse(result.stdout) as { code: string; summary: string };
    };
    for (const agentName of ["vibe-guardrails-reviewer", "vibe-adversarial-reviewer"]) {
      writeAgent(value.agentRoot, agentName, "Read, Grep, Glob, Bash, Skill");
      const missing = refusal({ agentName, mode: "pull-request", input: "Review" });
      expect(missing.code).toBe("NO_VIBE_SESSION");
      expect(missing.summary).toContain('"kind": "takeover"');
    }
    const startup = refusal({ agentName: "vibe-requirements-worker", input: "Read scope", capabilities: [...graph, ...liveReads] });
    expect(startup.code).toBe("NO_VIBE_SESSION");
    expect(startup.summary).toContain('{"kind": "startup"}');
    const writer = refusal({ input: "Implement" });
    expect(writer.code).toBe("NO_VIBE_SESSION");
    expect(writer.summary).toContain('"sourceBranch"');
    const ticket = refusal({ agentName: "vibe-ticket-worker", input: "Progress", capabilities: [...graph, ...liveReads] });
    expect(ticket.code).toBe("NO_VIBE_SESSION");
    expect(ticket.summary).toContain("only inside a vibe session");
    expect(ticket.summary).not.toContain("sessionless");
    expect(existsSync(join(value.metadata, "fake-proof.jsonl"))).toBe(false);
  });
  it("rejects separate seed-refresh source roles before launching a nonpersistent writer", () => {
    const value = setup();
    writeAgent(value.agentRoot, "vibe-seed-fix-worker", "Read, Write, Edit, Grep, Glob, Bash");
    const denied = run(value, { agentName: "vibe-seed-fix-worker", input: "Unrelated source work" });
    expect(denied.status).toBe(1);
    expect(existsSync(join(value.metadata, "fake-proof.jsonl"))).toBe(false);
    expect(existsSync(join(value.metadata, "vibe-writer.json"))).toBe(false);
  });
  it("retains identity after startup failure and rejects changed definitions and unexpected session IDs", () => {
    const value = setup();
    expect(run(value, { input: "STARTUP_FAILURE" }).status).toBe(1);
    const failed = JSON.parse(readFileSync(join(value.metadata, "vibe-writer.json"), "utf8"));
    expect(failed.active.status).toBe("FAILED");
    expect(failed.active.lease).toBeUndefined();
    expect(run(value, { continuation: "Continue same context" }).status).toBe(0);
    expect(readProof(value.metadata)[1]?.args).toContain("--resume");
    const changed = run(value, { requestId: "third", input: "Anything", capabilities: [...graph, recordWrite] });
    expect(changed.status).toBe(1);
    expect(JSON.parse(changed.stdout).code).toBe("WRITER_BINDING_CHANGED");
    expect(run(value, { requestId: "third", input: "WRONG_ID" }).status).toBe(1);
    expect(JSON.parse(readFileSync(join(value.metadata, "vibe-writer.json"), "utf8")).active.status).toBe("FAILED");
  });
  it("names a session by role, session slug and request, keeping a branch outside vibe/ whole", () => {
    expect(workerSessionName("vibe-adversarial-reviewer", "vibe/prd818", "prd818-guardrails-05"))
      .toBe("vibe adversarial reviewer · prd818 · prd818-guardrails-05");
    expect(workerSessionName("vibe-ticket-worker", "main", "r1")).toBe("vibe ticket worker · main · r1");
  });
  it("retains reader built-ins but excludes writes, record mutators and nested writer tools", () => {
    const value = setup();
    const reader = run(value, { agentName: "vibe-guardrails-reviewer", input: "inspect" });
    expect(reader.status, reader.stderr).toBe(0);
    const proof = readProof(value.metadata)[0];
    expect(proof?.args[proof.args.indexOf("--permission-mode") + 1]).toBe("default");
    expect(proof?.args[proof.args.indexOf("--disallowedTools") + 1]).toMatch(/Write,Edit/);
    expect(proof?.args[proof.args.indexOf("--name") + 1]).toBe("vibe guardrails reviewer · test · first");
    expect(proof?.args).not.toContain("--no-session-persistence");
    expect(proof?.definition["vibe:vibe-guardrails-reviewer"]?.tools).toEqual(["Read", "Grep", "Glob", "Bash", "Skill", "ToolSearch", "StructuredOutput", graph[0]?.name,
      "mcp__custom_graph__sync-status"]);
    expect(run(value, { agentName: "vibe-guardrails-reviewer", input: "inspect", capabilities: [...graph, recordWrite] }).status).toBe(1);
    expect(readProof(value.metadata)).toHaveLength(1);
  });
  it("requires the parent's graph tools only with a graph bound, and names the bound tracker in the verify footer", () => {
    const value = setup();
    writeAgent(value.agentRoot, "vibe-verify-worker", "Read, Grep, Glob, Bash, Skill");
    const launch = (capabilities: typeof graph) => boundDefinition(readDefinition(value.agentRoot, "vibe-verify-worker", capabilities),
      { worktree: value.worktree, agentRoot: value.agentRoot, agentName: "vibe-verify-worker", requestId: "verify",
        input: "verify", timeoutMs: 1000, capabilities, mode: "request" });
    expect(() => launch([])).toThrow(/graph capabilities are required.*capabilities array.*service graph.*access read.*name and operation/);
    expect(launch(graph).agent.prompt).toContain("Never write a ClosedLoop or session record.");
    writeFileSync(join(value.metadata, "vibe-session.json"), JSON.stringify({ worktree: value.worktree, branch: "vibe/test", provider: { state: "none" } }));
    const generic = launch([]);
    expect(generic.agent.prompt).toContain("Never write a tracker or session record.");
    expect(generic.agent.prompt).not.toContain("ClosedLoop");
  });
  it("resolves the role's provider stubs against the session binding, and keeps the generic text without one", () => {
    const value = setup();
    const body = "<!-- generic: lane-default -->\nRun the lanes the repository documents.\n<!-- end generic: lane-default -->\n"
      + "> Provider `recipes` (block `lane-default` of `agents/vibe-verify-worker.md`)\n";
    writeFileSync(join(value.agentRoot, "agents", "vibe-verify-worker.md"),
      `---\nname: vibe-verify-worker\ndescription: Fixture role\nmodel: sonnet\ntools: Read, Grep, Glob, Bash, Skill\n---\n${body}`);
    const launch = () => boundDefinition(readDefinition(value.agentRoot, "vibe-verify-worker", graph),
      { worktree: value.worktree, agentRoot: value.agentRoot, agentName: "vibe-verify-worker", requestId: "verify",
        input: "verify", timeoutMs: 1000, capabilities: graph, mode: "request" }).agent.prompt;
    const bound = launch();
    expect(bound).not.toMatch(/provider\.mjs|provider-text/);
    expect(bound).toContain("Command-based repositories default to `pnpm test:lanes`");
    expect(bound).not.toContain("Run the lanes the repository documents.");
    expect(bound).not.toContain("> Provider");
    writeFileSync(join(value.metadata, "vibe-session.json"), JSON.stringify({ worktree: value.worktree, branch: "vibe/test", provider: { state: "none" } }));
    const generic = boundDefinition(readDefinition(value.agentRoot, "vibe-verify-worker", []),
      { worktree: value.worktree, agentRoot: value.agentRoot, agentName: "vibe-verify-worker", requestId: "verify",
        input: "verify", timeoutMs: 1000, capabilities: [], mode: "request" }).agent.prompt;
    expect(generic).toContain("Run the lanes the repository documents.");
    expect(generic).not.toContain("pnpm test:lanes");
    expect(generic).not.toContain("> Provider");
  });
  it("reports a broken bound provider as PROVIDER_BROKEN with its reason and fix, and a CLI entry exits 4 on one", async () => {
    const broken = new ProviderBroken("the provider acme this session is bound to is no longer installed at /gone", "acme");
    expect(safeFailure(broken)).toEqual({ code: "PROVIDER_BROKEN", summary: broken.message });
    expect(broken.message).toMatch(/Fix: reinstall or update the acme plugin/);
    expect(safeFailure(new Error("other")).code).toBe("WORKER_TURN_FAILED");
    const written: string[] = [];
    const write = process.stdout.write;
    process.stdout.write = ((chunk: string) => { written.push(chunk); return true; }) as typeof process.stdout.write;
    try {
      expect(await providerAware(() => { throw broken; })([])).toBe(4);
    } finally {
      process.stdout.write = write;
    }
    expect(written).toEqual([`provider-broken: ${broken.message}\n`]);
    await expect(providerAware(() => { throw new Error("other"); })([])).rejects.toThrow("other");
  });
  it("refuses to launch a role whose bound provider lacks a block, naming the reason and fix instead of keeping the generic text", () => {
    const value = setup();
    const body = "<!-- generic: nowhere -->\nRun the lanes the repository documents.\n<!-- end generic: nowhere -->\n"
      + "> Provider `recipes` (block `nowhere` of `agents/vibe-verify-worker.md`)\n";
    writeFileSync(join(value.agentRoot, "agents", "vibe-verify-worker.md"),
      `---\nname: vibe-verify-worker\ndescription: Fixture role\nmodel: sonnet\ntools: Read, Grep, Glob, Bash, Skill\n---\n${body}`);
    expect(() => boundDefinition(readDefinition(value.agentRoot, "vibe-verify-worker", graph),
      { worktree: value.worktree, agentRoot: value.agentRoot, agentName: "vibe-verify-worker", requestId: "verify",
        input: "verify", timeoutMs: 1000, capabilities: graph, mode: "request" }))
      .toThrow(/has no block nowhere\. Fix: reinstall or update the vibe-closedloop-provider plugin/);
  });
  it("launches a brief that names the lead's binding only in a session bound the same way", () => {
    const value = setup();
    writeAgent(value.agentRoot, "vibe-verify-worker", "Read, Grep, Glob, Bash, Skill");
    const launch = (input: string) => boundDefinition(readDefinition(value.agentRoot, "vibe-verify-worker", graph),
      { worktree: value.worktree, agentRoot: value.agentRoot, agentName: "vibe-verify-worker", requestId: "verify",
        input, timeoutMs: 1000, capabilities: graph, mode: "request" });
    expect(() => launch("verify the change\nProvider: vibe-closedloop-provider")).not.toThrow();
    expect(() => launch("verify the change")).not.toThrow();
    expect(() => launch("verify the change\nProvider: none")).toThrow(/this lead is bound as "Provider: vibe-closedloop-provider"/);
  });
  it("with no tracker bound a record action keeps its turn and grants no tracker write", () => {
    const value = setup();
    writeFileSync(join(value.metadata, "vibe-session.json"), JSON.stringify({ worktree: value.worktree, branch: "vibe/test", provider: { state: "none" } }));
    const definition = readDefinition(value.agentRoot, "vibe-change-worker", [...graph, recordWrite]);
    const base = { worktree: value.worktree, agentRoot: value.agentRoot, agentName: "vibe-change-worker",
      requestId: "one", capabilities: [...graph, recordWrite], input: "test", timeoutMs: 1000 };
    expect(() => boundDefinition(definition, { ...base, mode: "record", recordAction: "progress", exclusiveRecordTurn: true }))
      .toThrow(/Unsupported capability binding/);
    expect(() => boundDefinition(definition, { ...base, capabilities: graph, mode: "request" }))
      .toThrow(/Unsupported capability binding/);
    expect(boundDefinition(definition, { ...base, capabilities: [], mode: "record", recordAction: "progress", exclusiveRecordTurn: true }).tools)
      .not.toContain(recordWrite.name);
  });
  it("permits only an exclusive declared record turn to activate record writes", () => {
    const value = setup();
    const definition = readDefinition(value.agentRoot, "vibe-change-worker", [...graph, recordWrite]);
    const base = { worktree: value.worktree, agentRoot: value.agentRoot, agentName: "vibe-change-worker",
      requestId: "one", capabilities: [...graph, recordWrite], input: "test", timeoutMs: 1000 };
    expect(boundDefinition(definition, { ...base, mode: "request" }).tools).not.toContain(recordWrite.name);
    expect(() => boundDefinition(definition, { ...base, mode: "record" })).toThrow(/requires recordAction/);
    expect(boundDefinition(definition, { ...base, mode: "record", recordAction: "progress", exclusiveRecordTurn: true }).tools).toContain(recordWrite.name);
    expect(() => boundDefinition(definition, { ...base, mode: "record", recordAction: "assign", exclusiveRecordTurn: true })).toThrow(/not declared/);
  });
  it("bounds prototype advice to a reader while retaining serialized operational share capabilities", () => {
    const value = setup();
    const advice = run(value, { agentName: "vibe-prototype-worker", input: "inspect" });
    expect(advice.status, advice.stderr).toBe(0);
    const proof = readProof(value.metadata)[0];
    expect(proof?.args[proof.args.indexOf("--permission-mode") + 1]).toBe("default");
    expect(proof?.definition["vibe:vibe-prototype-worker"]?.tools).not.toContain("Write");
    expect(proof?.definition["vibe:vibe-prototype-worker"]?.tools).toContain("Skill");
    expect(run(value, { agentName: "vibe-prototype-worker", input: "inspect", capabilities: [...graph, recordWrite] }).status).toBe(1);
    const publication = run(value, { agentName: "vibe-prototype-worker", input: "publish reviewed commit", mode: "record",
      recordAction: "share", exclusiveRecordTurn: true, capabilities: [...graph, recordWrite] });
    expect(publication.status, publication.stderr).toBe(0);
    const shared = readProof(value.metadata)[1];
    expect(shared?.args[shared.args.indexOf("--permission-mode") + 1]).toBe("default");
    expect(shared?.definition["vibe:vibe-prototype-worker"]?.tools).toContain("Write");
    expect(shared?.definition["vibe:vibe-prototype-worker"]?.tools).toContain(recordWrite.name);
    expect(shared?.definition["vibe:vibe-prototype-worker"]?.prompt).toContain("canonical share mode");
  });
  it("kills its owned timed-out child and releases the turn without changing the persistent identity", () => {
    const value = setup();
    const result = run(value, { input: "WAIT_FOR_CANCEL", timeoutMs: 1000 });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).code).toBe("TURN_TIMEOUT");
    expect(JSON.parse(result.stdout).leaseRetained).toBe(false);
    const proof = readProof(value.metadata)[0];
    expect(proof?.pid).toBeTruthy();
    expect(() => process.kill(proof!.pid, 0)).toThrow();
    const ledger = JSON.parse(readFileSync(join(value.metadata, "vibe-writer.json"), "utf8"));
    expect(ledger.active.status).toBe("FAILED");
    expect(ledger.active.lease).toBeUndefined();
    expect(run(value, { continuation: "Continue after interruption" }).status).toBe(0);
    expect(readProof(value.metadata)[1]?.args).toContain("--resume");
  });
  it.each(["vibe-guardrails-reviewer", "vibe-adversarial-reviewer", "vibe-storybook-decomposer", "vibe-verify-worker"])(
    "refuses a continuation for read-only role %s with the fresh-relaunch action", (agentName) => {
      const value = setup();
      const result = run(value, { agentName, requestId: "review-continuation", continuation: "Continue the review" });
      expect(result.status).toBe(1);
      const refusal = JSON.parse(result.stdout);
      expect(refusal.code).toBe("REVIEWER_RELAUNCH_REQUIRED");
      expect(refusal.summary).toContain(agentName);
      expect(refusal.summary).toContain("new requestId and input");
      expect(refusal.summary).toContain("do not continue the session writer");
      expect(refusal.workerId).toBeUndefined();
    });
  it("tells a timed-out read-only reviewer to relaunch fresh, never to continue the writer", () => {
    const value = setup();
    const result = run(value, { agentName: "vibe-guardrails-reviewer", requestId: "review-timeout",
      input: "WAIT_FOR_CANCEL", timeoutMs: 1000 });
    expect(result.status).toBe(1);
    const failure = JSON.parse(result.stdout);
    expect(failure.code).toBe("TURN_TIMEOUT");
    expect(failure.summary).toContain("vibe-guardrails-reviewer");
    expect(failure.summary).toContain("Relaunch that same role fresh");
    expect(failure.summary).not.toContain("Continue this request");
  });
  it("reports CAP-HIT with the saved patch when a writer turn hits its cap, and a new request still starts (vibe-13007)", () => {
    const value = setup();
    writeFileSync(join(value.worktree, "page.tsx"), "export const page = 1;\n");
    execFileSync("git", ["add", "page.tsx"], { cwd: value.worktree });
    execFileSync("git", ["commit", "-m", "page"], { cwd: value.worktree, stdio: "ignore" });
    writeFileSync(join(value.worktree, "page.tsx"), "export const page = 2;\n");
    const capped = run(value, { input: "WAIT_FOR_CANCEL", timeoutMs: 1000 });
    expect(capped.status).toBe(1);
    const result = JSON.parse(capped.stdout);
    expect(result.code).toBe("TURN_TIMEOUT");
    expect(result.summary).toMatch(/^CAP-HIT: .*1 changed files/);
    expect(result.capHit.midMerge).toBe(false);
    expect(readFileSync(result.capHit.patch, "utf8")).toContain("+export const page = 2;");
    expect(readFileSync(join(value.worktree, "page.tsx"), "utf8")).toBe("export const page = 2;\n");
    const next = run(value, { requestId: "after-cap", input: "A new request after the cap" });
    expect(next.status, next.stdout).toBe(0);
    expect(readWriterSummary(value.worktree)?.activeRequestId).toBeUndefined();
  }, 10000);
  it("counts only the model's time against the turn cap and bounds each tool wait by the same cap (item 30(g))", () => {
    let now = 0;
    const timers: { callback: () => void; at: number; live: boolean }[] = [];
    const expired: string[] = [];
    const clock = { now: () => now, set: (callback: () => void, ms: number) => {
      const timer = { callback, at: now + ms, live: true };
      timers.push(timer);
      return timer as unknown as ReturnType<typeof setTimeout>;
    }, clear: (handle: ReturnType<typeof setTimeout>) => { (handle as unknown as { live: boolean }).live = false; } };
    const advance = (ms: number) => {
      now += ms;
      for (const timer of timers) if (timer.live && timer.at <= now) { timer.live = false; timer.callback(); }
    };
    const cap = createTurnCap(1000, (reason) => expired.push(reason), clock);
    advance(600);
    cap.toolStarted("inventory");
    cap.toolStarted("validate");
    advance(900);
    cap.toolFinished("inventory");
    advance(50);
    expect(expired).toEqual([]);
    cap.toolFinished("validate");
    advance(399);
    expect(expired).toEqual([]);
    advance(1);
    expect(expired).toEqual(["model"]);
    const hung = createTurnCap(1000, (reason) => expired.push(reason), clock);
    hung.toolStarted("hung");
    advance(999);
    expect(expired).toEqual(["model"]);
    advance(1);
    expect(expired).toEqual(["model", "tool"]);
    hung.stop();
  });
  it("lets a writer turn spend longer than its cap waiting on tools through the production launcher (item 30(g))", () => {
    const value = setup();
    // Two 1 s tool calls: 2 s of tool wait in a 1.5 s cap, each call within the cap on its own.
    const waited = run(value, { input: "TOOL_WAIT_1000x2", timeoutMs: 1500 });
    expect(waited.status, waited.stdout).toBe(0);
    expect(JSON.parse(waited.stdout).status).toBe("DONE");
  });
  it("refuses a launch without the bound graph's capabilities with its own code, never WORKER_TURN_FAILED (item 20)", () => {
    const value = setup();
    const refused = run(value, { agentName: "vibe-environment-worker", mode: "record", recordAction: "handover",
      exclusiveRecordTurn: true, input: "push", capabilities: [] });
    expect(refused.status).toBe(1);
    expect(JSON.parse(refused.stdout)).toMatchObject({ code: "GRAPH_CAPABILITIES_REQUIRED",
      summary: expect.stringMatching(/capabilities array.*service graph.*access read.*name and operation/) });
    expect(existsSync(join(value.metadata, "fake-proof.jsonl"))).toBe(false);
  });
  it("bounds a single tool call by the cap through the production launcher (item 30(g))", () => {
    const value = setup();
    const hung = run(value, { input: "TOOL_WAIT_1600", timeoutMs: 1200 });
    expect(hung.status).toBe(1);
    expect(JSON.parse(hung.stdout).code).toBe("TURN_TIMEOUT");
  });
  it("ISS-14106 the wait for a refusing load gate does not use up the turn cap", () => {
    const waiting = setup();
    // Three refused calls of 600 ms outlast the 1.5 second cap together; the fourth finds the machine idle.
    const waited = run(waiting, { input: "LOAD_GATE_600x4", timeoutMs: 1500 });
    expect(waited.status, waited.stdout).toBe(0);
    expect(readFileSync(join(waiting.metadata, "gate-exits"), "utf8")).toBe("4\n4\n4\n0\n");
  });
  it("ISS-14106 a refusing load gate does not outlive a cut-off turn", () => {
    const stuck = setup();
    const cut = run(stuck, { input: "LOAD_GATE_60000x1", timeoutMs: 1500 });
    expect(JSON.parse(cut.stdout).code).toBe("TURN_TIMEOUT");
    const chain = readFileSync(join(stuck.metadata, "gate-pids"), "utf8").trim().split("\n").map(Number);
    expect(chain.length).toBeGreaterThan(0);
    for (const pid of chain) expect(() => process.kill(pid, 0), `process ${pid} outlived the turn`).toThrow(/ESRCH/);
  });
  it("relaunches a queued request with its own input through the production launcher (item 30(c))", () => {
    const value = setup();
    expect(run(value, { input: "First request" }).status).toBe(0);
    const workerId = readWriterSummary(value.worktree)!.workerId;
    changeWriter("enqueue", { worktree: value.worktree, workerId, requestId: "queued", input: "QUEUED BRIEF" });
    const relaunched = run(value, { requestId: "queued", input: "QUEUED BRIEF" });
    expect(relaunched.status, relaunched.stdout).toBe(0);
    expect(readProof(value.metadata).at(-1)?.payload.input).toBe("QUEUED BRIEF");
    expect(readWriterSummary(value.worktree)?.queuedRequestIds).toEqual([]);
  });
  it("carries an unclassified failure's cause and a Claude exit's code and stderr tail (item 31(c))", () => {
    const failed = safeFailure(Object.assign(new Error("Writer ledger does not belong to this session"), { code: "LEDGER_FOREIGN" }));
    expect(failed).toMatchObject({ code: "WORKER_TURN_FAILED",
      cause: { message: "Writer ledger does not belong to this session", code: "LEDGER_FOREIGN" } });
    expect(failed.summary).toContain("Cause: Writer ledger does not belong to this session (LEDGER_FOREIGN)");
    const parse = safeFailure(new SyntaxError('Unexpected token in JSON at "PRIVATE_BRIEF"'));
    expect(parse.cause).toEqual({ message: "malformed JSON" });
    expect(JSON.stringify(parse)).not.toContain("PRIVATE_");
    expect(stderrTail(`${"x".repeat(2000)}\n\na\nb\nc\nd\ne\nf\n`)).toBe("b | c | d | e | f");
    expect(stderrTail("y".repeat(2000)).length).toBe(800);
    const value = setup();
    const exited = run(value, { input: "STDERR_EXIT PRIVATE_BRIEF" });
    expect(exited.status).toBe(1);
    const result = JSON.parse(exited.stdout);
    expect(result.code).toBe("CLAUDE_PROCESS_FAILED");
    expect(result.cause).toEqual({ exitCode: 3,
      stderrTail: "line two | line three | line four | line five | Error: hook refused the write (refusal R-31)" });
    expect(result.summary).toContain("status 3. Last stderr:");
    expect(exited.stdout).not.toContain("PRIVATE_");
  });
  it("caps an over-long result instead of rejecting it, so the request closes (ISS-13043)", () => {
    const value = setup();
    const long = run(value, { input: "LONG_SUMMARY" });
    expect(long.status, long.stdout).toBe(0);
    const summary = JSON.parse(long.stdout).summary as string;
    expect(summary.length).toBe(4096);
    expect(summary.endsWith("[truncated by the launcher]")).toBe(true);
    const schema = JSON.parse(readProof(value.metadata)[0]!.args[readProof(value.metadata)[0]!.args.indexOf("--json-schema") + 1]!);
    expect(schema.properties.summary).not.toHaveProperty("maxLength");
    const capped = capWorkerResult({ status: "DONE", summary: "ok", data: { blob: "y".repeat(20 * 1024) } }) as Record<string, unknown>;
    expect(capped.status).toBe("BLOCKED");
    expect(capped.data).toMatchObject({ launcher: { code: "WORKER_DATA_TOO_LARGE" } });
    expect(capped.summary).toMatch(/data dropped by the launcher/);
    expect(capWorkerResult({ status: "DONE", summary: "ok", data: { a: 1 } })).toEqual({ status: "DONE", summary: "ok", data: { a: 1 } });
  });
  it("blocks an oversized structured payload through the production launcher instead of reporting clean DONE", () => {
    const value = setup();
    const launched = run(value, { input: "LARGE_DATA" });
    expect(launched.status).toBe(1);
    const result = JSON.parse(launched.stdout);
    expect(result.status).toBe("BLOCKED");
    expect(result.data).toMatchObject({ launcher: { code: "WORKER_DATA_TOO_LARGE" } });
    expect(readWriterSummary(value.worktree)?.status).toBe("BLOCKED");
  });
  it("returns precise request and record diagnostics from the production launcher", () => {
    const tooLong = setup();
    const timeout = run(tooLong, { input: "work", timeoutMs: MAX_WORKER_TIMEOUT_MS + 60_000 });
    expect(timeout.status).toBe(1);
    expect(JSON.parse(timeout.stdout)).toMatchObject({ code: "INVALID_REQUEST" });
    expect(JSON.parse(timeout.stdout).summary).toMatch(/timeoutMs.*1800000 ms.*30 minutes/);

    const wrongMode = setup();
    const handover = run(wrongMode, { agentName: "vibe-environment-worker", mode: "handover", input: "handover" });
    expect(handover.status).toBe(1);
    expect(JSON.parse(handover.stdout).summary).toContain('mode "record" with recordAction "handover"');

    const undeclared = setup();
    const action = run(undeclared, { agentName: "vibe-ticket-worker", mode: "record", recordAction: "progress",
      exclusiveRecordTurn: true, capabilities: [...graph, recordWrite], input: "progress" });
    expect(JSON.parse(action.stdout).code).toBe("RECORD_ACTION_UNDECLARED");
    expect(JSON.parse(action.stdout).summary).toMatch(/progress.*create, plan, handoff, assign, cancel/);

    const nonexclusive = setup();
    const missingTurn = run(nonexclusive, { agentName: "vibe-ticket-worker", mode: "record", recordAction: "plan",
      capabilities: [...graph, recordWrite], input: "plan" });
    expect(JSON.parse(missingTurn.stdout).code).toBe("EXCLUSIVE_RECORD_TURN_REQUIRED");

    const outside = setup();
    const upload = { ...recordWrite, name: "mcp__live_workspace__upload_attachment", operation: "upload_attachment" };
    const capability = run(outside, { agentName: "vibe-ticket-worker", mode: "record", recordAction: "plan",
      exclusiveRecordTurn: true, capabilities: [...graph, upload], input: "plan" });
    expect(JSON.parse(capability.stdout).code).toBe("RECORD_CAPABILITY_OUTSIDE_ACTION");
    expect(JSON.parse(capability.stdout).summary).toMatch(/upload_attachment.*plan.*handoff/);
  });
  it("keeps every resolveRecordContext refusal out of the generic catch-all", () => {
    const source = readFileSync(resolve(bundleDirectory, "../../../../../../tools/vibe-workers/src/record-context.ts"), "utf8");
    const boundary = source.slice(source.indexOf("export function resolveRecordContext"), source.indexOf("export const STARTUP_ROLES"));
    expect(boundary).not.toMatch(/throw new Error\(/);
    const codes = [...boundary.matchAll(/new WorkerRefusal\("([A-Z0-9_]+)"/g)].map((match) => match[1]);
    expect(new Set(codes).size).toBe(codes.length);
    expect(codes).toEqual(expect.arrayContaining([
      "VALIDATION_CONTEXT_INVALID", "CI_LOCATOR_CONTEXT_INVALID", "REQUEST_CONTINUATIONS_CONTEXT_INVALID",
      "REQUEST_CONTINUATIONS_DUPLICATE", "DISCARD_TARGET_REQUIRED", "DISCARD_CONTEXT_INVALID",
      "SESSIONLESS_CONTEXT_INVALID", "SESSIONLESS_PRIVATE_SESSION_EXISTS", "DISCARD_EXECUTION_CHECKOUT_INVALID",
      "DISCARD_TARGET_MISMATCH",
    ]));
  });
  it("documents every canonical ticket and environment record action with the exact launcher shape", () => {
    const harness = readFileSync(resolve(bundleDirectory, "../../references/vibe-harness-claude.md"), "utf8");
    expect(harness).toContain('"mode":"record","recordAction":"<action>","exclusiveRecordTurn":true');
    const modes = recordModes(PROVIDER_BINDING);
    const documented = /Environment-worker actions are (?<environment>[\s\S]*?)Ticket-worker actions are (?<ticket>[\s\S]*?)The launcher's/.exec(harness)?.groups;
    const actions = (text: string) => [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1]).sort();
    expect(actions(documented?.environment ?? "")).toEqual(Object.keys(modes["vibe-environment-worker"] ?? {}).sort());
    expect(actions(documented?.ticket ?? "")).toEqual(Object.keys(modes["vibe-ticket-worker"] ?? {}).sort());
  });
  it("starts a new writer request atomically without queuing a launch refused behind active work", () => {
    const value = setup();
    expect(run(value, { input: "PLAN_FIRST: active work" }).status).toBe(0);
    const before = readWriterSummary(value.worktree);
    const queued = run(value, { requestId: "second", input: "new work" });
    const refusal = JSON.parse(queued.stdout);
    expect(refusal.code).toBe("ACTIVE_REQUEST_PENDING");
    expect(refusal.summary).toContain('requestId "first"');
    expect(refusal.summary).toContain('"continuation":"<next step>"');
    expect(readWriterSummary(value.worktree)?.queuedRequestIds).toEqual(before?.queuedRequestIds);
    expect(run(value, { continuation: "finish active work" }).status).toBe(0);
  });
  it("names duplicate input and keeps the same active request recoverable through continuation", () => {
    const value = setup();
    expect(run(value, { input: "PLAN_FIRST: active work" }).status).toBe(0);
    const duplicate = run(value, { input: "same id as active" });
    expect(JSON.parse(duplicate.stdout).code).toBe("REQUEST_ID_EXISTS");
    expect(JSON.parse(duplicate.stdout).summary).toContain("continuation");
    expect(run(value, { continuation: "finish active work" }).status).toBe(0);
  });
  it("retains completed review output, sanitized denials and the starting tree through receipt capture", () => {
    const value = setup();
    const role = "vibe-guardrails-reviewer";
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: value.worktree, encoding: "utf8" }).trim();
    const review = run(value, { agentName: role, model: "claude-fable-5-2", input: "REVIEW_RECEIPT PERMISSION_DENIAL TOOL_USE_STOP REVIEW_SOURCE_CHANGE" });
    expect(review.status, review.stdout + review.stderr).toBe(0);
    const result = JSON.parse(review.stdout);
    expect(result.status).toBe("DONE");
    expect(result.permissionDenials).toEqual({ count: 1, tools: ["Bash"] });
    expect(result.reviewModelOptIn).toBe("claude-fable-5-2");
    expect(review.stdout).not.toContain("private denial input");
    expect(result.source.head).toBe(head);
    const end = execFileSync("git", ["rev-parse", "HEAD"], { cwd: value.worktree, encoding: "utf8" }).trim();
    expect(end).not.toBe(head);
    const drift = result.advisories.find((advisory: { code: string }) => advisory.code === "REVIEWER_SOURCE_CHANGED");
    expect(drift.found).toContain(head);
    expect(drift.found).toContain(end);
    expect(review.stderr).toContain("Warning [REVIEWER_SOURCE_CHANGED]");
    expect(readFileSync(join(value.metadata, "vibe-policy-advisories.jsonl"), "utf8")).toContain("REVIEWER_SOURCE_CHANGED");

    const resultFile = join(value.base, "result.json");
    writeFileSync(resultFile, review.stdout);
    const capture = () => spawnSync(process.execPath, [join(bundleDirectory, "../../../handoff/scripts/review-receipts.mjs"),
      "--worktree", value.worktree, "--role", role, "--result", resultFile, "--out", join(value.base, "receipt.json")], { encoding: "utf8" });
    const receipt = capture();
    expect(receipt.status, receipt.stderr).toBe(0);
    expect(JSON.parse(receipt.stdout)).toMatchObject({ source: result.source, reviewWarnings: [drift.found] });
    writeFileSync(result.tracePath, readFileSync(result.tracePath, "utf8") + "\n");
    const forged = capture();
    expect(forged.status).toBe(1);
    expect(forged.stderr).toContain("trace changed since the launcher completed");
  });

  it("returns a completed decomposition when its graph call is missing", () => {
    const value = setup();
    writeAgent(value.agentRoot, "vibe-storybook-decomposer", "Read, Grep, Glob, Bash, Skill");
    const launched = run(value, { agentName: "vibe-storybook-decomposer", input: "Review the story" });
    expect(launched.status, launched.stdout + launched.stderr).toBe(0);
    expect(JSON.parse(launched.stdout)).toMatchObject({ status: "DONE", advisories: [{ code: "GRAPH_EVIDENCE_REQUIRED" }] });
    expect(launched.stderr).toContain("Warning [GRAPH_EVIDENCE_REQUIRED]");
    expect(readFileSync(join(value.metadata, "vibe-policy-advisories.jsonl"), "utf8")).toContain("GRAPH_EVIDENCE_REQUIRED");
  });
  it("offers advisory findings without requiring them in structured output", () => {
    const reviewer = workerResultJsonSchemaFor("vibe-guardrails-reviewer");
    expect(reviewer.required).not.toContain("data");
    expect(reviewer.properties.data.required).toBeUndefined();
    const finding = reviewer.properties.data.properties.findings.items;
    expect(finding.required).toBeUndefined();
    expect(finding.allOf).toBeUndefined();
    expect(finding.properties.premises.items.required).toEqual(["claim", "evidence"]);
    expect(workerResultJsonSchemaFor("vibe-change-worker").required).toEqual(["status", "summary"]);
  });
  it("uses a 30 minute default without changing the 30 minute maximum", () => {
    expect(DEFAULT_WORKER_TIMEOUT_MS).toBe(30 * 60 * 1000);
    expect(MAX_WORKER_TIMEOUT_MS).toBe(30 * 60 * 1000);
  });
  it("serializes truly concurrent helper publication and native writer claims through the production CLIs", async () => {
    const value = setup();
    const registered = registerWriter({ worktree: value.worktree, runtime: "codex", workerId: "native-record-race",
      agentRoot: value.agentRoot, agentName: "vibe-change-worker", capabilities: graph });
    const writerInput = { worktree: value.worktree, workerId: registered.workerId, requestId: "source-race" };
    changeWriter("enqueue", { ...writerInput, input: "Source request" });
    const invoke = (entry: string, args: string[], input: unknown) => new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [join(bundleDirectory, entry), ...args], {
        stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PATH: `${value.bin}:${process.env.PATH}` },
      });
      let output = "";
      child.stdout.on("data", (chunk) => { output += String(chunk); });
      child.stderr.resume();
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, output }));
      child.stdin.end(JSON.stringify(input));
    });
    const [helper, writer] = await Promise.all([
      invoke("claude-worker.mjs", [], { worktree: value.worktree, agentRoot: value.agentRoot,
        agentName: "vibe-prototype-worker", requestId: "share-race", input: "WAIT_FOR_CANCEL", mode: "record",
        recordAction: "share", exclusiveRecordTurn: true, capabilities: [...graph, recordWrite], timeoutMs: 1000 }),
      invoke("writer-state.mjs", ["claim"], writerInput),
    ]);
    const helperResult = JSON.parse(helper.output);
    if (writer.code === 0) {
      expect(helperResult.code).toBe("WRITER_BUSY");
      expect(readWriterSummary(value.worktree)?.running).toBe(true);
    } else {
      expect(helperResult.code).toBe("TURN_TIMEOUT");
      expect(helperResult.recordLeaseRetained).toBe(false);
      expect(readWriterSummary(value.worktree)?.running).toBe(false);
      expect(readWriterSummary(value.worktree)?.queuedRequestIds).toEqual([writerInput.requestId]);
    }
    expect(existsSync(join(value.metadata, "vibe-record-turn.lock"))).toBe(false);
    expect(readWriterSummary(value.worktree)?.workerId).toBe(registered.workerId);
  });
});

/** A fixture checkout with no vibe session, as an engineer PR takeover worktree has, and the head it is at. */
function takeoverFixture() {
  const value = setup();
  rmSync(join(value.metadata, "vibe-session.json"));
  writeAgent(value.agentRoot, "vibe-adversarial-reviewer", "Read, Grep, Glob, Bash, Skill");
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: value.worktree, encoding: "utf8" }).trim();
  return { value, headSha, prUrl: "https://github.com/example-org/example-repo/pull/42" };
}

/** One takeover reviewer launch, and a receipt capture of its result through the real review-receipts CLI. */
function launchTakeoverReview(value: ReturnType<typeof fixture>, agentName: string, headSha: string, prUrl: string) {
  const launched = run(value, { agentName, mode: "pull-request", input: "REVIEW_RECEIPT the PR diff",
    sessionless: { kind: "takeover", evidence: { prUrl, headSha } } });
  expect(launched.status, launched.stdout + launched.stderr).toBe(0);
  const resultFile = join(value.base, "result.json");
  writeFileSync(resultFile, launched.stdout);
  const capture = (head: string) => spawnSync(process.execPath, [join(bundleDirectory, "../../../handoff/scripts/review-receipts.mjs"),
    "--worktree", value.worktree, "--role", agentName, "--result", resultFile, "--out", join(value.base, `receipt-${head}.json`),
    "--pr-url", prUrl, "--head", head], { encoding: "utf8" });
  return { output: JSON.parse(launched.stdout), capture };
}
