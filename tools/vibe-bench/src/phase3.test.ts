// @vibe-test-reads plugins/vibe/evals/
import "./no-model-overrides.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { buildLocalEvalReport, codexCaseId, collectClaudeEval, collectCodexEval,
  finalizeLocalEval } from "./eval-collector.ts";
import type { EvalCaseResult, EvalSuiteResult, LocalEvalResult } from "./eval-collector.ts";
import { CLOUD_NIGHTLY_SCHEDULE, cloudNightlyDate, combineCloudNightlyHalves,
  writeCloudNightlyResult } from "./eval-cloud-nightly.ts";
import { stageNightlyStoreMigration } from "./eval-nightly-store.ts";
import { buildEvalBaseline, isGreenEvalBaseline, publishEvalBaseline,
  evalQuarantineStatus, reconcileEvalBaselineQuarantine, resolveEvalBaselineHistory,
  resolveLastGreenEvalBaseline, resolveLatestEvalBaseline, verifyEvalBaseline } from "./eval-baseline.ts";
import { loadEvalQuarantine } from "./eval-baseline.ts";
import type { EvalBaselineArtifact } from "./eval-baseline.ts";
import { EVAL_POLICY, requireDeveloperMachine } from "./eval-policy.ts";
import type { EvalRuntime } from "./eval-policy.ts";
import { evalCaseCatalog, skillFromPrompt } from "./eval-selection.ts";
import type { EvalCaseDefinition } from "./eval-selection.ts";
import type { EvalCommands } from "./eval-driver.ts";
import type { PrivateReplyRejection } from "./eval-private-reply.ts";
import { codexEvalBudgetSeconds, codexEvalRunnerPath, confirmedNightlyRegressions,
  deterministicNightlyFailures, evalCaseIds,
  deliverPendingRegressionReports, evalModelProcessEnv, failedCases,
  preserveClaudeReplies, recoverPendingNightlyPublications,
  runLocalEvalComparison, runLocalEvals, runT2Evals,
  stageFocusedClaudeEvalCases, unavailableNightlyCases } from "./eval-driver.ts";
import { finishNightly, main as runEvalNightly, reportNightlyInfrastructureFailure,
  SystemNightlyCommands } from "./eval-nightly.ts";
import { formatNightlyInfrastructureMessage, formatNightlyRegressionMessage, nightlyChangesSince,
  isRetrySafeSlackFailure, SLACK_DELIVERY_TEST_MESSAGE, SlackDeliveryError,
  SlackNightlyRegressionReporter } from "./eval-slack.ts";
import type { NightlyRegressionNotice } from "./eval-slack.ts";
import { formatNightlyTaskSummary, nightlyTaskSummary } from "./nightly-summary.ts";
import { requireLatestNightlyBenchmarkBaseline } from "./phase2-driver.ts";
import { runApprovedSlackTest } from "./slack-relay-test.ts";
import { slackToolGateDecision } from "./slack-tool-gate.ts";
import { statefulSuite } from "./upgrade-resume-eval.ts";
import type { UpgradeCaseEvidence, UpgradeFailureCode, UpgradeResumeRunInput,
  UpgradeResumeRunner } from "./upgrade-resume-eval.ts";
import { privateTextProblem } from "./private-artifact.ts";

const CASE = "pm-new-session-first-reply";
const REPO_ROOT = realpathSync(join(import.meta.dirname, "../../.."));

test("vibe-bench skill copies share the Slack MCP relay contract", () => {
  const contract = "Nightly Slack delivery uses the authenticated Slack MCP relay through " +
    "headless Claude Code; no Slack bot-token file or scheduler environment file is required.";
  for (const path of [".claude/skills/vibe-bench/SKILL.md",
    ".agents/skills/vibe-bench/SKILL.md"]) {
    const skill = readFileSync(join(REPO_ROOT, path), "utf8");
    assert.match(skill, new RegExp(contract.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.doesNotMatch(skill, /SLACK_BOT_TOKEN|SLACK_CHANNEL_ID/);
  }
});

test("model evals are local-only and use two failure retries", () => {
  assert.equal(EVAL_POLICY.claudeModel, "claude-sonnet-5-5");
  assert.equal(EVAL_POLICY.claudeJudgeModel, "claude-opus-5-5");
  assert.equal(EVAL_POLICY.codexModel,
    (JSON.parse(readFileSync(join(REPO_ROOT, "plugins/vibe/evals/codex/model-policy.json"), "utf8")) as
      { codexModel: string }).codexModel);
  assert.equal(EVAL_POLICY.failureReruns, 2);
  assert.throws(() => requireDeveloperMachine({ GITHUB_ACTIONS: "true" }), /forbidden-in-ci/);
  assert.doesNotThrow(() => requireDeveloperMachine({ CI: "false" }));
  assert.throws(() => requireDeveloperMachine({ CI: "1" }), /forbidden-in-ci/);
  assert.doesNotThrow(() => requireDeveloperMachine({ CI: "1" }, { providerWorker: true }));
  assert.throws(() => requireDeveloperMachine({ CI: "1", GITHUB_ACTIONS: "true" }, { providerWorker: true }), /forbidden-in-ci/);
});

test("ISS-14072 vibe-bench reruns only disagreements and supports explicit full repeats", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "vibe-compare-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const selected = evalCaseCatalog(join(REPO_ROOT, "plugins/vibe")).slice(0, 3).map(({ id }) => id);
  const [stable, noisy, consistent] = selected;
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const calls: string[][] = [];
  const run: typeof runLocalEvals = async (options) => {
    const ids = options.selectedCases!;
    const candidate = options.runRoot.endsWith("/candidate");
    const retry = !options.runRoot.includes("/wave-1/");
    calls.push(ids);
    const cases = ids.map((id) => ({ id, failedGraders: [], skippedGraders: [],
      passed: !candidate || id === stable || (id === noisy && retry) }));
    mkdirSync(options.runRoot, { recursive: true });
    const fake = { runtimes: [{ runtime: "codex", invalidReason: null, result: { cases } }] };
    return { result: fake as unknown as LocalEvalResult, jsonFile: join(options.outputDir, "result.json"),
      reportFile: "", claudeKeptFolders: { reported: 0, removed: 0, remaining: [] } };
  };
  const options = { repo: REPO_ROOT, pluginSha: sha, runRoot: join(root, "run"), outputDir: root,
    claudeExecutable: "claude", codexExecutable: "codex", uvExecutable: "uv",
    selectedCases: selected, runtimes: ["codex" as const] };
  const file = await runLocalEvalComparison(options, REPO_ROOT, undefined, run);
  assert.deepEqual(calls, [selected, selected, ...Array(4).fill([noisy, consistent].sort())]);
  const report = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(Object.fromEntries(report.evidence[0].verdicts.map(
    ({ id, verdict }: { id: string; verdict: string }) => [id, verdict])),
  { [noisy]: "noise", [consistent]: "consistent-difference" });
  calls.length = 0;
  await runLocalEvalComparison({ ...options, runRoot: join(root, "full") }, REPO_ROOT, 2, run);
  assert.deepEqual(calls, Array(4).fill(selected));
});

test("model processes inherit only the explicit environment allow-list", () => {
  const inherited = evalModelProcessEnv({ PATH: "/bin", GH_TOKEN: "github-secret",
    RANDOM_SECRET: "secret" });
  assert.deepEqual(inherited, { PATH: "/bin" });
  assert.throws(() => evalModelProcessEnv({ PATH: "/bin", ANTHROPIC_API_KEY: "secret" }),
    /eval-model-api-credential-forbidden:ANTHROPIC_API_KEY/);
  const cloud = evalModelProcessEnv({ PATH: "/bin", CLAUDE_CODE_REMOTE: "true", AWS_ACCESS_KEY_ID: "session-access",
    AWS_SECRET_ACCESS_KEY: "session-secret", AWS_SESSION_TOKEN: "session-token", ANTHROPIC_BASE_URL: "https://cloud.invalid" });
  assert.deepEqual(cloud, { PATH: "/bin", CLAUDE_CODE_REMOTE: "true", AWS_ACCESS_KEY_ID: "session-access",
    AWS_SECRET_ACCESS_KEY: "session-secret", AWS_SESSION_TOKEN: "session-token", ANTHROPIC_BASE_URL: "https://cloud.invalid" });
  assert.throws(() => evalModelProcessEnv({ CLAUDE_CODE_REMOTE: "true", AWS_ACCESS_KEY_ID: "session-access", ANTHROPIC_API_KEY: "user-key" }),
    /eval-model-api-credential-forbidden:ANTHROPIC_API_KEY/);
  assert.throws(() => evalModelProcessEnv({ CLAUDE_CODE_REMOTE: "false", AWS_ACCESS_KEY_ID: "user-access" }),
    /eval-model-api-credential-forbidden:AWS_ACCESS_KEY_ID/);
});

test("ISS-13760 AC-003 Claude final replies use the private Codex case shape and clean temp traces", () => {
  const root = mkdtempSync(join(tmpdir(), "vibe-claude-replies-"));
  const trace = (name: string, events: unknown[]): string => {
    const file = join(root, name, "out", "trace.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
    return file;
  };
  const item = (name: string, tracePath: string) => ({ name, arms: { with: [{ tracePath }] } });
  try {
    const output = join(root, "claude");
    mkdirSync(output);
    const firstTrace = trace("e-first", [
      { type: "assistant", message: { role: "assistant",
        content: [{ type: "text", text: "draft" }, { type: "tool_use", name: "Read" }] } },
      { type: "result", result: "Missing tests: Desktop AC-3 in its owning lane." },
    ]);
    preserveClaudeReplies({ cases: [item("pm-missing-tests-host-adapters", firstTrace)] },
      output, ["pm-missing-tests-host-adapters"], root);
    const reply = join(output, "product-manager-missing-tests-host-adapters", "reply.txt");
    assert.equal(readFileSync(reply, "utf8"),
      "Missing tests: Desktop AC-3 in its owning lane.\n");
    assert.equal(statSync(reply).mode & 0o777, 0o600);
    assert.equal(existsSync(join(root, "e-first")), true);

    const missingTrace = trace("e-missing", [{ type: "system", message: "no assistant text" }]);
    mkdirSync(join(root, "missing-output"));
    assert.throws(() => preserveClaudeReplies({
      cases: [item("pm-card-touch-device-coverage", missingTrace)],
    }, join(root, "missing-output"), ["pm-card-touch-device-coverage"], root),
    /eval-claude-reply-missing/);
    assert.equal(existsSync(join(root, "e-missing")), true);

    const privateTrace = trace("e-private", [{ type: "result",
      result: "saved at /Users/example/private/reply.txt" }]);
    mkdirSync(join(root, "private-output"));
    const rejected: PrivateReplyRejection[] = [];
    const kept = preserveClaudeReplies({
      cases: [item("pm-prd-children-are-scope", privateTrace)],
    }, join(root, "private-output"), ["pm-prd-children-are-scope"], root, [], () => "", rejected);
    assert.deepEqual(rejected, [{ caseId: "pm-prd-children-are-scope", category: "absolute-path" }]);
    assert.equal(kept.has("pm-prd-children-are-scope"), true);
    assert.deepEqual(readdirSync(join(root, "private-output")), []);
    assert.equal(existsSync(join(root, "e-private")), true);

    const unsafe = join(root, "trace.jsonl");
    writeFileSync(unsafe, `${JSON.stringify({ type: "result", result: "reply" })}\n`);
    mkdirSync(join(root, "unsafe-output"));
    assert.throws(() => preserveClaudeReplies({
      cases: [item("pm-review-duplicate-helper-copy", unsafe)],
    }, join(root, "unsafe-output"), ["pm-review-duplicate-helper-copy"], root),
    /eval-claude-reply-trace-path-invalid/);
    assert.equal(existsSync(unsafe), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("ISS-13760 private reply policy rejects local paths and credential shapes", () => {
  // Q-14162-11 (2026-11-15): system tool roots such as /usr and /etc are no longer private paths,
  // so "/usr/local/bin/tool", "/etc/config", "saved at `/usr/local/share/reply.txt`" and
  // "[`/etc/config`]" left this list; their file:// forms below stay private.
  for (const value of ["/private/var/run", "/tmp/reply", "/Volumes/work", "/opt/tool",
    "/var/log/app.log", "/Applications/App.app",
    "C:\\Users\\person\\reply", "\\\\host\\share\\reply",
    "path=`/var/log/eval.log`",
    "saved at file:///usr/local/share/reply.txt", "[file://localhost/etc/config]",
    "file://fileserver/var/log/eval.log"]) {
    assert.equal(privateTextProblem(value), "local-path", value);
  }
  for (const value of ["Bearer secret-token-value", "AKIAIOSFODNN7EXAMPLE",
    "AWS_SECRET_ACCESS_KEY=secret-value", "xoxb-secret-value"]) {
    assert.equal(privateTextProblem(value), "credential", value);
  }
  assert.equal(privateTextProblem("plugins/vibe/evals/case/reply.txt"), null);
  assert.equal(privateTextProblem("https://example.com/evals/reply.txt"), null);
});

function comparisonEval(sha: string, states: Record<string, boolean>,
  runtimes: EvalRuntime[] = ["claude", "codex"],
  runtimeStates: Partial<Record<EvalRuntime, Record<string, boolean>>> = {}): LocalEvalResult {
  const ids = Object.keys(states).sort();
  const runtime = (name: "claude" | "codex"): EvalSuiteResult => {
    const outcomes = runtimeStates[name] ?? states;
    const cases: EvalCaseResult[] = ids.map((id) => ({ id, passed: outcomes[id],
      failedGraders: outcomes[id] ? [] : [`${name}-route`], skippedGraders: [] }));
    const passed = cases.filter((item) => item.passed).length;
    return { runtime: name, cliVersion: name === "claude" ? "2.1.311" : "codex-cli 0.163.0",
      model: name === "codex" ? EVAL_POLICY.codexModel : EVAL_POLICY.claudeModel,
      ...(name === "codex" ? { judgeModel: EVAL_POLICY.codexJudgeModel } : {}),
      cases, passed, failed: cases.length - passed, wallMs: 10,
      agentCostUsd: name === "claude" ? 0.08 : null,
      judgeCostUsd: name === "claude" ? 0.02 : null,
      costUsd: name === "claude" ? 0.1 : null,
      tokens: name === "codex" ? { input_tokens: 1 } : null, nativeHash: name[0].repeat(64) };
  };
  return finalizeLocalEval({ pluginSha: sha, createdAt: "2026-10-29T00:00:00Z", wallMs: 20,
    deterministicOnly: false, selectedCases: ids, runtimes: runtimes.map((name) => {
      const result = runtime(name);
      return { runtime: name, exitCode: result.failed ? 1 : 0, result, invalidReason: null };
    }) });
}

const cloudNightlyFixture = {
  pluginSha: "a".repeat(40), createdAt: "2026-12-01T08:00:00.000Z",
  wallMs: 1_000, selectedCases: ["case-a"],
};

test("the cloud nightly combines two passing runtime results in the existing format", () => {
  const { pluginSha } = cloudNightlyFixture;
  const claude = comparisonEval(pluginSha, { "case-a": true }, ["claude"]);
  const codex = comparisonEval(pluginSha, { "case-a": true }, ["codex"]);
  const combined = combineCloudNightlyHalves({ ...cloudNightlyFixture, halves: { claude, codex } });
  assert.equal(combined.success, true);
  assert.deepEqual(combined.runtimes, [...claude.runtimes, ...codex.runtimes]);
  const baseline = buildEvalBaseline({ results: [combined], pluginVersion: "1.2.3",
    catalog: [{ id: "case-a", skill: "vibe", contentHash: "b".repeat(64) }] });
  assert.equal(isGreenEvalBaseline(baseline), true);
});

test("a missing cloud half fails its runtime and keeps the other half", () => {
  const claude = comparisonEval(cloudNightlyFixture.pluginSha, { "case-a": true }, ["claude"]);
  const result = combineCloudNightlyHalves({ ...cloudNightlyFixture, halves: { claude } });
  assert.equal(result.success, false);
  assert.deepEqual(result.runtimes, [...claude.runtimes,
    { runtime: "codex", exitCode: 1, result: null, invalidReason: "eval-cloud-half-missing" }]);
  assert.throws(() => buildEvalBaseline({ results: [result], pluginVersion: "1.2.3",
    catalog: [{ id: "case-a", skill: "vibe", contentHash: "b".repeat(64) }] }),
  /eval-baseline-runtime-incomplete:codex:eval-cloud-half-missing/);
});

test("a timed-out cloud half remains a failure in the persisted report", () => {
  const root = mkdtempSync(join(tmpdir(), "vibe-cloud-result-"));
  try {
    const codex = comparisonEval(cloudNightlyFixture.pluginSha, { "case-a": true }, ["codex"]);
    const result = combineCloudNightlyHalves({ ...cloudNightlyFixture,
      halves: { claude: "timed-out", codex } });
    const file = join(root, "nightly.json");
    const report = writeCloudNightlyResult(file, result);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), result);
    assert.match(report, /Verdict: FAIL/);
    assert.match(report, /\| claude \| not reported \| eval-cloud-half-timed-out \| 0 \| 1 \|/);
    assert.deepEqual(result.runtimes[1], codex.runtimes[0]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the cloud coordinator uses one Central schedule and date key", () => {
  assert.deepEqual(CLOUD_NIGHTLY_SCHEDULE, { cron: "0 2 * * *", timeZone: "America/Chicago" });
  assert.equal(cloudNightlyDate("2026-12-01T08:00:00.000Z"), "2026-12-01");
  assert.equal(cloudNightlyDate("2026-07-01T07:00:00.000Z"), "2026-07-01");
  assert.equal(cloudNightlyDate("2026-07-02T02:00:00.000Z"), "2026-07-01");
});

function unavailableEval(sha: string, id: string, reason: string): LocalEvalResult {
  const runtime = (name: EvalRuntime): EvalSuiteResult => ({ runtime: name,
    model: name === "codex" ? EVAL_POLICY.codexModel : EVAL_POLICY.claudeModel,
    ...(name === "codex" ? { judgeModel: EVAL_POLICY.codexJudgeModel } : {}),
    cliVersion: name === "claude" ? "2.1.311" : "codex-cli 0.163.0",
    cases: [{ id, passed: false, failedGraders: [], skippedGraders: [],
      unavailableReason: reason }], passed: 0, failed: 0, unavailable: 1, wallMs: 0,
    agentCostUsd: name === "claude" ? 0 : null,
    judgeCostUsd: name === "claude" ? 0 : null,
    costUsd: name === "claude" ? 0 : null, tokens: name === "codex" ? {} : null,
    nativeHash: name[0].repeat(64) });
  return finalizeLocalEval({ pluginSha: sha, createdAt: "2026-11-05T00:00:00Z", wallMs: 0,
    deterministicOnly: false, selectedCases: [id], runtimes: (["claude", "codex"] as const)
      .map((name) => ({ runtime: name, exitCode: 0, result: runtime(name), invalidReason: null })) });
}

function withJudgeModel(artifact: EvalBaselineArtifact, judge: string): EvalBaselineArtifact {
  const { resultHash: _priorHash, ...prior } = artifact;
  const payload = { ...prior, models: { ...prior.models, claudeJudge: judge } };
  return { ...payload, resultHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex") };
}

function withCodexModel(artifact: EvalBaselineArtifact, model: string): EvalBaselineArtifact {
  const { resultHash: _priorHash, ...prior } = artifact;
  const payload = { ...prior, models: { ...prior.models, codex: model } };
  return { ...payload, resultHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex") };
}

test("case skills come from actual invocations", () => {
  const vibeDir = join(import.meta.dirname, "../../../plugins/vibe");
  const catalog = evalCaseCatalog(vibeDir);
  assert.equal(catalog.length, 129);
  assert.deepEqual(Object.fromEntries(["vibe", "handoff", "fleet-orchestrator", "pr-takeover", "pixel-parity"].map((skill) =>
    [skill, catalog.filter((item) => item.skill === skill).length])),
  { vibe: 78, handoff: 32, "fleet-orchestrator": 12, "pr-takeover": 6, "pixel-parity": 1 });
  assert.equal(catalog.find((item) => item.id === "pm-pixel-parity-changed-targets")?.skill, "pixel-parity");
  assert.throws(() => skillFromPrompt("no invocation"), /skill-invocation-invalid/);
});

test("takeover evals derive their own skill from the shared invocation", () => {
  assert.equal(skillFromPrompt("Load (`vibe:pr-takeover`) with the PR URL"), "pr-takeover");
  assert.throws(() => skillFromPrompt("Load `vibe:vibe` and `vibe:pr-takeover`"),
    /skill-invocation-invalid/);
});

test("AC7 promptless deterministic cases join both discovery surfaces", () => {
  const root = mkdtempSync(join(tmpdir(), "vibe-stateful-catalog-"));
  try {
    const evals = join(root, "evals");
    const ordinary = join(evals, "pm-ordinary");
    const stateful = join(evals, "upgrade-resume-unchanged-definition");
    mkdirSync(ordinary, { recursive: true });
    mkdirSync(stateful, { recursive: true });
    writeFileSync(join(ordinary, "prompt.md"), "/vibe:vibe\nordinary\n");
    writeFileSync(join(stateful, "case.yaml"), JSON.stringify({
      schemaVersion: 1, kind: "upgrade-resume", skill: "vibe", deterministic: true,
      definition: "unchanged",
      nightlyPrior: { version: "1.1.24", ref: "b".repeat(40),
        writerDigestSha256: "c".repeat(64) },
      transitions: [
        { target: { version: "1.1.23", ref: "c".repeat(40) },
          prior: { version: "1.1.22", ref: "d".repeat(40) } },
        { target: { version: "1.1.25", ref: "a".repeat(40) },
          prior: { version: "1.1.24", ref: "b".repeat(40) } },
      ],
    }));
    const catalog = evalCaseCatalog(root);
    assert.deepEqual(catalog.map((item) => ({ id: item.id, deterministic: item.deterministic,
      kind: item.kind })), [
      { id: "pm-ordinary", deterministic: undefined, kind: undefined },
      { id: "upgrade-resume-unchanged-definition", deterministic: true, kind: "upgrade-resume" },
    ]);
    assert.deepEqual(evalCaseIds(root), catalog.map((item) => item.id));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("AC7 deterministic cases alert on their first final failing night", () => {
  const id = "upgrade-resume-unchanged-definition";
  const artifact = buildEvalBaseline({
    results: [comparisonEval("a".repeat(40), { [id]: false })],
    catalog: [{ id, skill: "vibe", contentHash: "b".repeat(64), deterministic: true,
      kind: "upgrade-resume" }],
    pluginVersion: "1.1.25",
  });
  assert.deepEqual(deterministicNightlyFailures(artifact), [
    { runtime: "claude", case: id }, { runtime: "codex", case: id },
  ]);
});

test("nightly scheduler fast-forwards main and dispatches one unique T2 run", async () => {
  const root = mkdtempSync(join(tmpdir(), "vibe-eval-nightly-"));
  try {
    const calls: string[][] = [];
    const sha = "a".repeat(40);
    const output = await runEvalNightly(["/repo", root, "/results", "/claude", "/codex", "/uv", "/gh"], {
      git: (_repo, args) => {
        calls.push(["git", ...args]);
        if (args[0] === "status") return "";
        if (args[0] === "branch") return "main";
        if (args[0] === "rev-parse") return sha;
        return "";
      },
      node: (args) => { calls.push(["node", ...args]); return "/results/baseline.json"; },
      now: () => new Date("2026-10-30T02:00:00Z"),
    });
    assert.equal(output, "/results/baseline.json");
    assert.ok(calls.some((call) => call.join(" ") === "git merge --ff-only origin/main"));
    const node = calls.find((call) => call[0] === "node")!;
    assert.deepEqual(node.slice(-4), ["/claude", "/codex", "/uv", "/gh"]);
    assert.match(node.join(" "), /t2-2026-10-30T020000Z-aaaaaaaaaaaa/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("scheduled task summary line reports skipped, run and failed outcomes", () => {
  const root = mkdtempSync(join(tmpdir(), "vibe-nightly-summary-"));
  const log = join(root, "nightly.log");
  const artifact = join(root, "eval-t2-result.json");
  try {
    writeFileSync(artifact, JSON.stringify({ cases: [
      { outcomes: { claude: { recentNightlyOutcomes: [{ passes: 2, runs: 3 }] },
        codex: { recentNightlyOutcomes: [{ passes: 4, runs: 4 }] } } },
      { outcomes: { claude: { recentNightlyOutcomes: [],
        latestAvailability: { status: "unavailable", reason: "NO_VALID_PRIOR fixture" } } } },
    ] }));
    const ran = nightlyTaskSummary(0, `${artifact}\nVIBE_NIGHTLY_SLACK_POSTED\n`, log);
    assert.deepEqual(ran, { result: "RAN", passed: 6, failed: 1, unavailable: 1, posted: "yes",
      path: artifact, failure: null });
    const line = formatNightlyTaskSummary(ran);
    assert.match(line,
      /^VIBE_NIGHTLY_SUMMARY \{"result":"RAN","passed":6,"failed":1,"unavailable":1,/);
    assert.deepEqual(JSON.parse(line.slice("VIBE_NIGHTLY_SUMMARY ".length)), ran);
    assert.deepEqual(nightlyTaskSummary(0, `SKIPPED ${artifact}\n`, log),
      { result: "SKIPPED", passed: 0, failed: 0, unavailable: 0, posted: "no", path: artifact,
        failure: null });
    const slackFailure = "VIBE_NIGHTLY_SLACK_FAILURE eval-slack-credentials-unavailable";
    assert.deepEqual(nightlyTaskSummary(0, `${artifact}\n${slackFailure}\n`, log),
      { result: "RAN", passed: 6, failed: 1, unavailable: 1, posted: "no", path: artifact,
        failure: null, slackFailure });
    assert.deepEqual(nightlyTaskSummary(0, `${slackFailure}\nSKIPPED ${artifact}\n`, log),
      { result: "SKIPPED", passed: 0, failed: 0, unavailable: 0, posted: "no", path: artifact,
        failure: null, slackFailure });
    assert.deepEqual(nightlyTaskSummary(69, "wrapper failed\n", log),
      { result: "FAILED", passed: 0, failed: 0, unavailable: 0, posted: "no", path: log,
        failure: "VIBE_NIGHTLY_INFRA_FAILURE nightly process exited with status 69" });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("scheduled task wrapper keeps T2 behind the local heavy slot", () => {
  const wrapper = readFileSync(join(import.meta.dirname, "../schedule/run-nightly.sh"), "utf8");
  assert.doesNotMatch(wrapper, /private_env|SLACK_BOT_TOKEN|SLACK_CHANNEL_ID/);
  assert.match(wrapper, /exec "\$heavy_slot" vibe-eval-nightly/);
  const script = join(import.meta.dirname, "../schedule/run-nightly.sh");
  const missing = spawnSync(script, ["/heavy", "/node", "/nightly", "/repo", "/run-root",
    "/results", "/claude", "/codex", "/uv", "/gh"],
  { encoding: "utf8" });
  assert.equal(missing.status, 69);
  assert.match(missing.stderr, /clean main checkout is missing/);
  assert.match(missing.stderr, /VIBE_NIGHTLY_SLACK_FAILURE/);
  const fixture = mkdtempSync(join(tmpdir(), "vibe-nightly-wrapper-"));
  try {
    const checkout = join(fixture, "repo");
    mkdirSync(checkout);
    const heavySlot = join(fixture, "heavy-slot.sh");
    const nightly = join(fixture, "eval-nightly.ts");
    const node = join(fixture, "node");
    const claude = join(fixture, "claude");
    const codex = join(fixture, "codex");
    const uv = join(fixture, "uv");
    const gh = join(fixture, "gh");
    const argumentsFile = join(fixture, "arguments.txt");
    const notificationFile = join(fixture, "notification.txt");
    const artifact = join(fixture, "eval-t2-result.json");
    writeFileSync(artifact, JSON.stringify({ cases: [{ outcomes: {
      claude: { recentNightlyOutcomes: [{ passes: 1, runs: 1 }] },
      codex: { recentNightlyOutcomes: [{ passes: 1, runs: 2 }] },
    } }] }));
    writeFileSync(heavySlot, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argumentsFile}'\n` +
      `printf '%s\\n' '${artifact}' 'VIBE_NIGHTLY_SLACK_POSTED'\n`);
    chmodSync(heavySlot, 0o700);
    writeFileSync(nightly, "// fixture\n");
    writeFileSync(node, `#!/bin/sh\nprintf '%s\\n' "$@" > '${notificationFile}'\n`);
    for (const executable of [claude, codex, uv, gh]) writeFileSync(executable, "#!/bin/sh\nexit 0\n");
    for (const executable of [node, claude, codex, uv, gh]) chmodSync(executable, 0o700);
    const dispatched = spawnSync(script, [heavySlot, node, nightly,
      checkout, "/run-root", "/results", claude, codex, uv, gh],
    { encoding: "utf8" });
    assert.equal(dispatched.status, 0, dispatched.stderr);
    assert.deepEqual(readFileSync(argumentsFile, "utf8").trim().split("\n"), [
      "vibe-eval-nightly", node, "--experimental-strip-types", nightly, checkout,
      "/run-root", "/results", claude, codex, uv, gh,
    ]);
    const wrapperLog = join(fixture, "wrapper.log");
    writeFileSync(wrapperLog, dispatched.stdout);
    const summaryCli = join(import.meta.dirname, "nightly-summary.ts");
    const summary = spawnSync(process.execPath, ["--experimental-strip-types", summaryCli,
      "0", wrapperLog], { encoding: "utf8" });
    assert.equal(summary.status, 0, summary.stderr);
    assert.match(summary.stdout,
      /^VIBE_NIGHTLY_SUMMARY \{"result":"RAN","passed":2,"failed":1,"unavailable":0,"posted":"yes",/);

    rmSync(codex);
    const missingBinary = spawnSync(script, [heavySlot, node, nightly,
      checkout, "/run-root", "/results", claude, codex, uv, gh], { encoding: "utf8" });
    assert.equal(missingBinary.status, 69);
    assert.match(missingBinary.stderr, /VIBE_NIGHTLY_INFRA_FAILURE.*Codex/);
    const notification = readFileSync(notificationFile, "utf8").trim().split("\n");
    const notifyIndex = notification.indexOf("--notify-infra");
    assert.deepEqual(notification.slice(notifyIndex, notifyIndex + 2), ["--notify-infra", claude]);
  } finally { rmSync(fixture, { recursive: true, force: true }); }
  const readme = readFileSync(join(import.meta.dirname, "../README.md"), "utf8");
  assert.match(readme, /visible ChatGPT scheduled task[\s\S]*Run on this computer/);
  assert.match(readme, /<home>\/\.config\/vibe-eval-nightly\/run-nightly\.sh/);
  assert.match(readme, /VIBE_NIGHTLY_SUMMARY[\s\S]*SKIPPED[\s\S]*RAN[\s\S]*FAILED/);
  assert.doesNotMatch(readme, /launchctl|LaunchAgent|\.plist/);
  assert.doesNotMatch(readme, /SLACK_BOT_TOKEN|SLACK_CHANNEL_ID|vibe-eval\.env/);
});

// Its one case left when its grader accepted a correct ending (operator ruling, 2026-12-01).
test("the committed quarantine holds no case", () => {
  assert.deepEqual(loadEvalQuarantine(), []);
});

test("T2 store rolls reliability forward and resolves only its atomic newest baseline", () => {
  const id = "case-a";
  const catalog = [{ id, skill: "vibe" as const, contentHash: "a".repeat(64) }];
  const first = buildEvalBaseline({ results: [comparisonEval("a".repeat(40), { [id]: true })],
    catalog, pluginVersion: "1.2.3", createdAt: "2026-10-29T00:00:00Z" });
  const second = buildEvalBaseline({ results: [comparisonEval("b".repeat(40), { [id]: true })],
    catalog, pluginVersion: "1.2.3", previous: first, createdAt: "2026-10-30T00:00:00Z" });
  assert.equal(second.cases[0].outcomes.claude?.observations, 2);
  assert.deepEqual(second.cases[0].outcomes.claude?.recentNightlyOutcomes,
    [{ passes: 1, runs: 1 }, { passes: 1, runs: 1 }]);
  assert.equal(second.cases[0].outcomes.claude?.reliable, false);
  const store = mkdtempSync(join(tmpdir(), "vibe-eval-store-"));
  try {
    publishEvalBaseline(store, first);
    const unrelated = buildEvalBaseline({ results: [comparisonEval("c".repeat(40), { [id]: true })],
      catalog, pluginVersion: "1.2.3" });
    assert.throws(() => publishEvalBaseline(store, unrelated), /lineage-mismatch/);
    publishEvalBaseline(store, second);
    const latest = resolveLatestEvalBaseline(store);
    assert.equal(latest.artifact.resultHash, second.resultHash);
    assert.equal(latest.index.history.length, 2);
    assert.deepEqual(resolveEvalBaselineHistory(store).map((item) => item.resultHash),
      [second.resultHash, first.resultHash]);
  } finally { rmSync(store, { recursive: true, force: true }); }
});

test("nightly store migration preserves the accepted baseline and its history", () => {
  const root = mkdtempSync(join(tmpdir(), "vibe-nightly-migration-"));
  const legacy = join(root, "legacy");
  const checkout = join(root, "durable");
  mkdirSync(legacy);
  mkdirSync(checkout);
  try {
    const id = "case-a";
    const catalog = [{ id, skill: "vibe" as const, contentHash: "a".repeat(64) }];
    const first = buildEvalBaseline({ results: [comparisonEval("a".repeat(40), { [id]: true })],
      catalog, pluginVersion: "1.2.3" });
    const second = buildEvalBaseline({ results: [comparisonEval("b".repeat(40), { [id]: false })],
      catalog, pluginVersion: "1.2.3", previous: first });
    publishEvalBaseline(legacy, first);
    publishEvalBaseline(legacy, second);
    writeFileSync(join(legacy, "unrelated.json"), "{}");
    const staged = stageNightlyStoreMigration(legacy, checkout);
    assert.equal(staged.at(-1), "eval-t2-latest.json");
    assert.equal(staged.length, 3);
    assert.equal(existsSync(join(checkout, "unrelated.json")), false);
    assert.deepEqual(resolveEvalBaselineHistory(checkout), [second, first]);
    assert.deepEqual(resolveLastGreenEvalBaseline(checkout), first);
    assert.doesNotThrow(() => requireLatestNightlyBenchmarkBaseline(second.pluginSha, checkout));
    assert.deepEqual(stageNightlyStoreMigration(legacy, checkout), staged);
    writeFileSync(join(checkout, staged[0]!), "{}");
    assert.throws(() => stageNightlyStoreMigration(legacy, checkout), /eval-store-migration-conflict/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("ISS-13720 unavailable unchanged prior is explicit and never counted as pass or failure", () => {
  const id = "upgrade-resume-unchanged-definition";
  const reason = `NO_VALID_PRIOR case=${id} released=1.1.38@${"a".repeat(40)} ` +
    `priorDigest=${"b".repeat(64)} currentDigest=${"c".repeat(64)}`;
  const local = unavailableEval("d".repeat(40), id, reason);
  assert.equal(local.success, false);
  assert.deepEqual(failedCases(local, "claude"), []);
  const report = buildLocalEvalReport(local);
  assert.match(report, /Verdict: INCOMPLETE\./);
  assert.match(report, new RegExp(`unavailable ${reason}`));
  const catalog: EvalCaseDefinition[] = [{ id, skill: "vibe",
    contentHash: "e".repeat(64), deterministic: true, kind: "upgrade-resume",
    definition: "unchanged", nightlyPrior: { version: "1.1.38", ref: "a".repeat(40),
      writerDigestSha256: "b".repeat(64) }, transitions: [
        { target: { version: "1.1.25", ref: "f".repeat(40) },
          prior: { version: "1.1.24", ref: "1".repeat(40) } },
        { target: { version: "1.1.38", ref: "a".repeat(40) },
          prior: { version: "1.1.25", ref: "f".repeat(40) } },
      ] }];
  const previous = buildEvalBaseline({ results: [comparisonEval("c".repeat(40), { [id]: true })],
    catalog, pluginVersion: "1.1.39" });
  const artifact = buildEvalBaseline({ results: [local], catalog,
    pluginVersion: "1.1.40", previous });
  verifyEvalBaseline(artifact);
  for (const runtime of ["claude", "codex"] as const) {
    const outcome = artifact.cases[0]?.outcomes[runtime];
    assert.equal(outcome?.observations, 1);
    assert.equal(outcome?.passes, 1);
    assert.deepEqual(outcome?.recentNightlyOutcomes, [{ passes: 1, runs: 1 }]);
    assert.deepEqual(outcome?.latestAvailability, { status: "unavailable", reason });
  }
  assert.equal(isGreenEvalBaseline(artifact), false);
  assert.deepEqual(deterministicNightlyFailures(artifact), []);
  assert.deepEqual(unavailableNightlyCases(artifact).map((item) =>
    `${item.runtime}:${item.case}:${item.reason}`), [
    `claude:${id}:${reason}`, `codex:${id}:${reason}`,
  ]);
});

test("a journaled nightly publication resumes without repeating model work", async () => {
  const store = mkdtempSync(join(tmpdir(), "vibe-eval-publication-"));
  try {
    const id = "case-a";
    const artifact = buildEvalBaseline({
      results: [comparisonEval("a".repeat(40), { [id]: true })],
      catalog: [{ id, skill: "vibe", contentHash: "a".repeat(64) }],
      pluginVersion: "1.2.3", createdAt: "2026-10-30T00:00:00Z",
    });
    const journal = join(store, `eval-t2-publication-${"a".repeat(12)}.json`);
    const retainedArtifact = `eval-t2-${artifact.pluginVersion}-${artifact.pluginSha.slice(0, 12)}-` +
      `${artifact.resultHash.slice(0, 12)}.json`;
    writeFileSync(join(store, retainedArtifact), `${JSON.stringify(artifact, null, 2)}\n`,
      { mode: 0o600 });
    writeFileSync(journal, `${JSON.stringify({ schemaVersion: 1, artifact,
      resetLineage: true, lastGreenSha: null, regressions: [] }, null, 2)}\n`, { mode: 0o600 });
    let posts = 0;
    const recovered = await recoverPendingNightlyPublications({ store, repo: "/unused",
      ghExecutable: "/unused" }, { report: async () => { posts += 1; } });
    assert.deepEqual(recovered, [journal]);
    assert.equal(posts, 0);
    assert.equal(existsSync(journal), false);
    assert.equal(resolveLatestEvalBaseline(store).artifact.resultHash, artifact.resultHash);
  } finally { rmSync(store, { recursive: true, force: true }); }
});

test("AC7 null-last-green deterministic publication uses the existing reporter once", async () => {
  const store = mkdtempSync(join(tmpdir(), "vibe-eval-first-night-"));
  try {
    const id = "upgrade-resume-unchanged-definition";
    const artifact = buildEvalBaseline({
      results: [comparisonEval("a".repeat(40), { [id]: false })],
      catalog: [{ id, skill: "vibe", contentHash: "a".repeat(64), deterministic: true,
        kind: "upgrade-resume" }], pluginVersion: "1.1.25",
    });
    const journal = join(store, `eval-t2-publication-${"a".repeat(12)}.json`);
    writeFileSync(journal, `${JSON.stringify({ schemaVersion: 1, artifact,
      resetLineage: false, lastGreenSha: null,
      regressions: [{ runtime: "claude", case: id }] }, null, 2)}\n`);
    const notices: NightlyRegressionNotice[] = [];
    await recoverPendingNightlyPublications({ store, repo: "/unused", ghExecutable: "/unused" },
      { report: async (notice) => { notices.push(notice); } });
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.baselineSha, artifact.pluginSha);
    assert.equal(notices[0]?.currentSha, artifact.pluginSha);
    assert.deepEqual(notices[0]?.mergedPullRequests, []);
    assert.deepEqual(notices[0]?.directCommits, []);
    await deliverPendingRegressionReports(store, { report: async (notice) => { notices.push(notice); } });
    assert.equal(notices.length, 1);
  } finally { rmSync(store, { recursive: true, force: true }); }
});

test("on-demand benchmark refuses a baseline older than the latest accepted nightly", () => {
  const store = mkdtempSync(join(tmpdir(), "vibe-eval-benchmark-freshness-"));
  try {
    const id = "case-a";
    const catalog = [{ id, skill: "vibe" as const, contentHash: "a".repeat(64) }];
    const latest = buildEvalBaseline({ results: [comparisonEval("b".repeat(40), { [id]: true })],
      catalog, pluginVersion: "1.2.3" });
    publishEvalBaseline(store, latest);
    assert.doesNotThrow(() => requireLatestNightlyBenchmarkBaseline("b".repeat(40), store));
    assert.throws(() => requireLatestNightlyBenchmarkBaseline("a".repeat(40), store),
      new RegExp(`benchmark-baseline-not-latest-nightly:${"b".repeat(40)}`));
  } finally { rmSync(store, { recursive: true, force: true }); }
});

test("the last-green pointer survives more red nights than bounded index history", () => {
  const store = mkdtempSync(join(tmpdir(), "vibe-eval-green-pointer-"));
  try {
    const id = "case-a";
    const catalog = [{ id, skill: "vibe" as const, contentHash: "a".repeat(64) }];
    let baseline = buildEvalBaseline({ results: [comparisonEval("1".repeat(40), { [id]: true })],
      catalog, pluginVersion: "1.2.3" });
    publishEvalBaseline(store, baseline);
    const greenHash = baseline.resultHash;
    for (let index = 2; index <= 8; index += 1) {
      baseline = buildEvalBaseline({ results: [comparisonEval(
        index.toString(16).repeat(40), { [id]: false })], catalog,
      pluginVersion: "1.2.3", previous: baseline });
      publishEvalBaseline(store, baseline);
    }
    assert.equal(resolveLatestEvalBaseline(store).index.history.length, 5);
    assert.equal(resolveLastGreenEvalBaseline(store)?.resultHash, greenHash);
  } finally { rmSync(store, { recursive: true, force: true }); }
});

test("must-pass reliability uses only the five most recent nightly outcomes", () => {
  const id = "case-a";
  const catalog = [{ id, skill: "vibe" as const, contentHash: "a".repeat(64) }];
  let baseline = buildEvalBaseline({ results: [comparisonEval("1".repeat(40), { [id]: true })],
    catalog, pluginVersion: "1.2.3" });
  for (let index = 2; index <= 20; index += 1) {
    baseline = buildEvalBaseline({ results: [comparisonEval(
      index.toString(16).padStart(40, "0"), { [id]: true })],
    catalog, pluginVersion: "1.2.3", previous: baseline });
  }
  baseline = buildEvalBaseline({ results: [comparisonEval("f".repeat(40), { [id]: false })],
    catalog, pluginVersion: "1.2.3", previous: baseline });
  assert.equal(baseline.cases[0].outcomes.claude!.passRate > 0.95, true);
  assert.equal(baseline.cases[0].outcomes.claude?.reliable, false);

  let recovered = buildEvalBaseline({ results: [comparisonEval("a".repeat(40), { [id]: false })],
    catalog, pluginVersion: "1.2.3" });
  for (let index = 0; index < 5; index += 1) {
    recovered = buildEvalBaseline({ results: [comparisonEval(
      (index + 10).toString(16).padStart(40, "0"), { [id]: true })],
    catalog, pluginVersion: "1.2.3", previous: recovered });
  }
  assert.equal(recovered.cases[0].outcomes.claude?.reliable, true);
  assert.deepEqual(recovered.cases[0].outcomes.claude?.recentNightlyOutcomes,
    Array.from({ length: 5 }, () => ({ passes: 1, runs: 1 })));
});

test("confirmed nightly regressions require a reliable green case with unchanged content", () => {
  const catalog = [{ id: "case-a", skill: "vibe" as const, contentHash: "a".repeat(64) }];
  let accepted = buildEvalBaseline({ results: [comparisonEval("1".repeat(40), { "case-a": true })],
    catalog, pluginVersion: "1.2.3" });
  for (const sha of ["2", "3"]) accepted = buildEvalBaseline({
    results: [comparisonEval(sha.repeat(40), { "case-a": true })], catalog,
    pluginVersion: "1.2.3", previous: accepted });
  const failed = buildEvalBaseline({ results: [comparisonEval("4".repeat(40), { "case-a": false })],
    catalog, pluginVersion: "1.2.3", previous: accepted });
  assert.equal(isGreenEvalBaseline(accepted), true);
  assert.equal(isGreenEvalBaseline(failed), false);
  assert.deepEqual(confirmedNightlyRegressions(accepted, failed), [
    { runtime: "claude", case: "case-a" }, { runtime: "codex", case: "case-a" },
  ]);
  const changed = buildEvalBaseline({ results: [comparisonEval("5".repeat(40), { "case-a": false })],
    catalog: [{ ...catalog[0], contentHash: "b".repeat(64) }], pluginVersion: "1.2.3",
    previous: accepted });
  assert.deepEqual(confirmedNightlyRegressions(accepted, changed), []);
});

test("nightly baseline accepts failure-only retries and rejects rerunning a passing case", () => {
  const sha = "a".repeat(40);
  const catalog = ["case-a", "case-b"].map((id) => ({ id, skill: "vibe" as const,
    contentHash: id[5].repeat(64) }));
  const initial = comparisonEval(sha, { "case-a": false, "case-b": true });
  const claudeRetry = comparisonEval(sha, { "case-a": true }, ["claude"]);
  const codexRetry = comparisonEval(sha, { "case-a": true }, ["codex"]);
  const baseline = buildEvalBaseline({ results: [initial, claudeRetry, codexRetry], catalog,
    pluginVersion: "1.2.3" });
  assert.equal(baseline.cases.find((item) => item.id === "case-a")?.outcomes.claude?.passes, 1);
  assert.equal(baseline.cases.find((item) => item.id === "case-b")?.outcomes.claude?.passes, 1);
  assert.throws(() => buildEvalBaseline({ results: [initial,
    comparisonEval(sha, { "case-b": true }, ["claude"])], catalog, pluginVersion: "1.2.3" }),
  /passing-case-rerun/);
});

test("expired quarantine remains readable, gates failures and is surfaced for Slack", () => {
  const catalog = [{ id: "case-a", skill: "vibe" as const, contentHash: "a".repeat(64) }];
  const baseline = buildEvalBaseline({ results: [comparisonEval("a".repeat(40), { "case-a": true })],
    catalog, pluginVersion: "1.2.3", createdAt: "2026-10-29T00:00:00Z" });
  assert.doesNotThrow(() => verifyEvalBaseline(baseline));
  const quarantine = evalQuarantineStatus(new Date("2026-11-14T00:00:00Z"));
  assert.deepEqual(quarantine.entries, []);
  assert.deepEqual(quarantine.expired, []);
  const failedAfterExpiry = buildEvalBaseline({
    results: [comparisonEval("b".repeat(40), { "case-a": false })], catalog,
    pluginVersion: "1.2.3", createdAt: "2026-11-14T00:00:00Z",
  });
  assert.equal(isGreenEvalBaseline(failedAfterExpiry), false);
  // An explicit non-empty quarantine, so this stays a real change once the committed file is empty.
  const extended = [{ runtime: "claude" as const, case: "case-a", reason: "fixture-reason",
    owner: "vibe-maintainers", deadline: "2026-12-01" }];
  const reconciled = reconcileEvalBaselineQuarantine(baseline, extended,
    "2026-11-14T00:00:00Z");
  assert.notEqual(reconciled.resultHash, baseline.resultHash);
  assert.equal(reconciled.historyResultHashes.at(-1), baseline.resultHash);
  assert.doesNotThrow(() => verifyEvalBaseline(reconciled));
});

test("nightly regression Slack message names cases, runtimes, PR authors and results", async () => {
  const notice: NightlyRegressionNotice = {
    baselineSha: "a".repeat(40), currentSha: "b".repeat(40),
    cases: [{ runtime: "claude", case: "vibe-route" },
      { runtime: "codex", case: "handoff-close" }],
    mergedPullRequests: [{ number: 368, title: "Start-to-PR benchmark\n<!channel>",
      url: "https://github.com/closedloop-ai/claude-plugins/pull/368", author: "octocat",
      mergeCommit: "b".repeat(40) }],
    directCommits: [], expiredQuarantine: [],
    quarantineOwner: "vibe-maintainers", resultsArtifact: "eval-t2-result.json",
  };
  const message = formatNightlyRegressionMessage(notice);
  assert.match(message, /claude: vibe-route/);
  assert.match(message, /codex: handoff-close/);
  assert.match(message, /#368> by @octocat/);
  assert.doesNotMatch(message, /<!channel>/);
  assert.match(message, /&lt;!channel&gt;/);
  assert.match(message, /Quarantine owner: vibe-maintainers/);
  assert.match(message, /coordinate a fix-forward or revert/);
  assert.match(message, /Full results: eval-t2-result.json/);
  const escaped = formatNightlyRegressionMessage({ ...notice,
    cases: [{ runtime: "claude", case: "case-<!channel>" }],
    quarantineOwner: "owner<@U123>", resultsArtifact: "result<@U123>.json" });
  assert.doesNotMatch(escaped, /<!channel>|<@U123>/);
  assert.match(escaped, /case-&lt;!channel&gt;/);
  const expiryMessage = formatNightlyRegressionMessage({ ...notice, cases: [],
    mergedPullRequests: [], directCommits: [], expiredQuarantine: [{ runtime: "claude",
      case: "vibe-route", owner: "vibe-maintainers", deadline: "2026-11-13",
      reason: "fixture" }] });
  assert.match(expiryMessage, /Expired quarantine entries are gating/);
  assert.match(expiryMessage, /claude: vibe-route, owner @vibe-maintainers, expired 2026-11-13/);

  const invocations: Array<{ command: string; args: string[]; input: string; timeout: number }> = [];
  const transcript = (text: string, extras: object[] = [], isError = false) => [
    { type: "system", subtype: "init" },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "tool-1",
      name: "mcp__plugin_slack_slack__slack_send_message",
      input: { channel_id: "C0CC9G7V01G", message: text } }] } },
    ...extras,
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-1",
      is_error: isError, content: isError ? "PreToolUse hook denied this tool call" :
        JSON.stringify({ message_context: { channel_id: "C0CC9G7V01G",
          message_ts: "1793393000.000100" },
        message_link: "https://closedloop.slack.com/archives/test" }) }] } },
    { type: "result", subtype: "success", is_error: false },
  ].map((event) => JSON.stringify(event)).join("\n") + "\n";
  const pluginList = JSON.stringify([{ id: "slack@anthropic-plugin-directory", enabled: true,
    installPath: "/plugins/slack" }]);
  const runConfiguredGate = (args: string[], options: { input: string },
    toolInput?: { channel_id: string; message: string }) => {
    const payload = JSON.parse(options.input.split("\n").at(-1)!) as {
      channel_id: string; message: string;
    };
    const relaySettings = JSON.parse(args[args.indexOf("--settings") + 1]);
    const gateCommand = relaySettings.hooks.PreToolUse[0].hooks[0].command as string;
    return spawnSync("/bin/sh", ["-c", gateCommand], { encoding: "utf8", input: JSON.stringify({
      tool_name: "mcp__plugin_slack_slack__slack_send_message", tool_input: toolInput ?? payload,
    }) });
  };
  const withPlugin = (delivery: (command: string, args: string[], options: {
    input: string; timeout: number;
  }) => { status: number | null; stdout: string; stderr: string; error?: Error }) =>
    (command: string, args: string[], options: { input: string; timeout: number }) => {
      if (args[0] === "plugin") return { status: 0, stdout: pluginList, stderr: "" };
      if (args.includes("mcp") && args.includes("list")) {
        return { status: 0, stdout: "plugin:slack:slack - ✔ Connected\n", stderr: "" };
      }
      const gated = runConfiguredGate(args, options);
      assert.equal(gated.status, 0, gated.stderr);
      assert.equal(JSON.parse(gated.stdout).hookSpecificOutput.permissionDecision, "allow");
      return delivery(command, args, options);
    };
  const run = (command: string, args: string[], options: { input: string; timeout: number }) => {
    invocations.push({ command, args, ...options });
    if (args[0] === "plugin") return { status: 0, stdout: pluginList, stderr: "" };
    if (args.includes("mcp") && args.includes("list")) {
      return { status: 0, stdout: "plugin:slack:slack - ✔ Connected\n", stderr: "" };
    }
    const payload = JSON.parse(options.input.split("\n").at(-1)!) as {
      channel_id: string; message: string;
    };
    const gated = runConfiguredGate(args, options, payload);
    assert.equal(gated.status, 0, gated.stderr);
    assert.equal(JSON.parse(gated.stdout).hookSpecificOutput.permissionDecision, "allow");
    return { status: 0, stdout: transcript(payload.message), stderr: "" };
  };
  await new SlackNightlyRegressionReporter("/opt/claude", run).report(notice);
  assert.deepEqual(invocations[0].args, ["plugin", "list", "--json"]);
  assert.equal(invocations[0].timeout, 5_000);
  assert.deepEqual(invocations[1].args, ["--plugin-dir", "/plugins/slack",
    "--setting-sources", "", "--settings", "{}", "mcp", "list"]);
  assert.equal(invocations[1].timeout, 10_000);
  const delivery = invocations[2];
  assert.equal(delivery.command, "/opt/claude");
  assert.equal(delivery.args[delivery.args.indexOf("--model") + 1],
    "claude-haiku-5-5");
  assert.equal(delivery.args[delivery.args.indexOf("--tools") + 1], "");
  assert.equal(delivery.args[delivery.args.indexOf("--allowedTools") + 1],
    "mcp__plugin_slack_slack__slack_send_message");
  assert.equal(delivery.args[delivery.args.indexOf("--max-budget-usd") + 1], "0.20");
  assert.equal(delivery.args[delivery.args.indexOf("--setting-sources") + 1], "");
  const settings = JSON.parse(delivery.args[delivery.args.indexOf("--settings") + 1]);
  assert.equal(settings.hooks.PreToolUse[0].matcher,
    "mcp__plugin_slack_slack__slack_send_message");
  assert.deepEqual(Object.keys(settings.hooks.PreToolUse[0].hooks[0]).sort(),
    ["command", "timeout", "type"]);
  assert.match(settings.hooks.PreToolUse[0].hooks[0].command, /slack-tool-gate\.ts/);
  assert.equal(delivery.args[delivery.args.indexOf("--plugin-dir") + 1], "/plugins/slack");
  assert.equal(delivery.args.includes("--no-session-persistence"), true);
  assert.equal(delivery.args.includes("stream-json"), true);
  assert.equal(delivery.timeout, 20_000);
  assert.deepEqual(JSON.parse(delivery.input.split("\n").at(-1)!),
    { channel_id: "C0CC9G7V01G", message });

  let deniedFailure: unknown;
  const deniedByGate = (command: string, args: string[], options: {
    input: string; timeout: number;
  }) => {
    if (args[0] === "plugin") return { status: 0, stdout: pluginList, stderr: "" };
    if (args.includes("mcp") && args.includes("list")) {
      return { status: 0, stdout: "plugin:slack:slack - ✔ Connected\n", stderr: "" };
    }
    const payload = JSON.parse(options.input.split("\n").at(-1)!) as {
      channel_id: string; message: string;
    };
    const gated = runConfiguredGate(args, options,
      { ...payload, message: `${payload.message} altered` });
    assert.equal(gated.status, 0, gated.stderr);
    assert.equal(JSON.parse(gated.stdout).hookSpecificOutput.permissionDecision, "deny");
    return { status: 0, stdout: transcript(payload.message, [], true), stderr: "" };
  };
  try {
    await new SlackNightlyRegressionReporter("/claude", deniedByGate).report(notice);
  } catch (error) { deniedFailure = error; }
  assert.match(String(deniedFailure), /eval-slack-gate-denied/);
  assert.equal(isRetrySafeSlackFailure(deniedFailure), true);

  const withoutGate = (command: string, args: string[]) => {
    if (args[0] === "plugin") return { status: 0, stdout: pluginList, stderr: "" };
    if (args.includes("mcp") && args.includes("list")) {
      return { status: 0, stdout: "plugin:slack:slack - ✔ Connected\n", stderr: "" };
    }
    return { status: 0, stdout: transcript(message), stderr: "" };
  };
  await assert.rejects(() => new SlackNightlyRegressionReporter("/claude",
    withoutGate).report(notice), /eval-slack-gate-not-confirmed/);

  const altered = () => ({ status: 0, stdout: transcript(`${message} altered`), stderr: "" });
  await assert.rejects(() => new SlackNightlyRegressionReporter("/claude",
    withPlugin(altered)).report(notice),
    /tool-call-altered/);
  const extra = { type: "assistant", message: { content: [{ type: "tool_use", id: "tool-2",
    name: "mcp__plugin_slack_slack__slack_send_message",
    input: { channel_id: "C0CC9G7V01G", message } }] } };
  const duplicated = () => ({ status: 0, stdout: transcript(message, [extra]), stderr: "" });
  await assert.rejects(() => new SlackNightlyRegressionReporter("/claude",
    withPlugin(duplicated)).report(notice),
    /tool-call-count-invalid/);
  const failed = () => ({ status: 1, stdout: "", stderr: "auth unavailable" });
  await assert.rejects(() => new SlackNightlyRegressionReporter("/claude",
    withPlugin(failed)).report(notice),
    /claude-failed/);
  const timedOut = () => ({ status: null, stdout: "", stderr: "",
    error: new Error("spawnSync /claude ETIMEDOUT") });
  await assert.rejects(() => new SlackNightlyRegressionReporter("/claude",
    withPlugin(timedOut)).report(notice),
    /claude-timeout/);
  const lockedKeychain = (_command: string, args: string[]) => {
    if (args[0] === "plugin") return { status: 0, stdout: pluginList, stderr: "" };
    if (args.includes("mcp") && args.includes("list")) {
      return { status: 0, stdout: "Checking MCP server health…\n\n" +
        "plugin:slack:slack: https://mcp.slack.com/mcp (HTTP) - ✘ Failed to connect — " +
        "Couldn't read the stored credentials because the Mac's keychain is locked.\n",
      stderr: "" };
    }
    return { status: 0, stdout: [
      { type: "system", subtype: "init", mcp_servers: [
        { name: "plugin:slack:slack", status: "failed", source: "plugin" },
      ] },
      { type: "result", subtype: "success", is_error: false },
    ].map((event) => JSON.stringify(event)).join("\n") + "\n", stderr: "" };
  };
  await assert.rejects(() => new SlackNightlyRegressionReporter("/claude",
    lockedKeychain).report(notice),
  /macOS login keychain is locked.*unlock the login keychain.*GUI session logged in/);
  const lockedLogs: string[] = [];
  await reportNightlyInfrastructureFailure("eval-fixture-failure",
    new SlackNightlyRegressionReporter("/claude", lockedKeychain),
    (line) => lockedLogs.push(line));
  assert.match(lockedLogs.join(""),
    /VIBE_NIGHTLY_SLACK_FAILURE eval-slack-credentials-unavailable: macOS login keychain is locked.*unlock the login keychain.*GUI session logged in/);
  const approved = await new SlackNightlyRegressionReporter("/opt/claude", run)
    .reportApprovedTest();
  assert.deepEqual(approved, { timestamp: "1793393000.000100",
    permalink: "https://closedloop.slack.com/archives/test" });
  assert.deepEqual(JSON.parse(invocations.at(-1)!.input.split("\n").at(-1)!),
    { channel_id: "C0CC9G7V01G", message: SLACK_DELIVERY_TEST_MESSAGE });
  assert.match(formatNightlyInfrastructureMessage({ reason: "eval-binary-missing",
    occurredAt: "2026-10-30T00:00:00Z" }), /eval-binary-missing/);
  await new SlackNightlyRegressionReporter("/opt/claude", run).reportInfrastructure({
    reason: "eval-binary-missing",
    occurredAt: "2026-10-30T00:00:00Z" });
  assert.match(invocations.at(-1)!.input, /Vibe nightly infrastructure failure/);
  assert.match(invocations.at(-1)!.input, /eval-binary-missing/);
  const logs: string[] = [];
  await reportNightlyInfrastructureFailure("eval-regression-pull-request-attribution-incomplete",
    { reportInfrastructure: async () => { throw new Error("eval-slack-post-failed"); } },
    (line) => logs.push(line));
  assert.match(logs.join(""), /VIBE_NIGHTLY_INFRA_FAILURE.*attribution-incomplete/);
  assert.match(logs.join(""), /VIBE_NIGHTLY_SLACK_FAILURE eval-slack-post-failed/);
  const successLogs: string[] = [];
  await reportNightlyInfrastructureFailure("eval-fetch-failed",
    { reportInfrastructure: async () => {} }, (line) => successLogs.push(line),
    (line) => successLogs.push(line));
  assert.match(successLogs.join(""), /VIBE_NIGHTLY_SLACK_POSTED/);
});

test("approved Slack relay test is fixed, one-shot and prints the Slack receipt", async () => {
  let claims = 0;
  let relayCalls = 0;
  const result = await runApprovedSlackTest(["/absolute/claude"], {
    claimAttempt: () => { claims += 1; },
    reporter: (claude) => {
      assert.equal(claude, "/absolute/claude");
      return { reportApprovedTest: async () => {
        relayCalls += 1;
        return { timestamp: "1793393000.000100",
          permalink: "https://closedloop.slack.com/archives/test" };
      } };
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(claims, 1);
  assert.equal(relayCalls, 1);
  assert.deepEqual(JSON.parse(result.line.slice("VIBE_NIGHTLY_SLACK_TEST ".length)), {
    result: "POSTED", timestamp: "1793393000.000100",
    permalink: "https://closedloop.slack.com/archives/test",
  });

  const duplicate = await runApprovedSlackTest(["/absolute/claude"], {
    claimAttempt: () => { throw new Error("eval-slack-approved-test-already-attempted"); },
    reporter: () => ({ reportApprovedTest: async () => {
      relayCalls += 1;
      return { timestamp: null, permalink: null };
    } }),
  });
  assert.equal(duplicate.exitCode, 1);
  assert.match(duplicate.line, /already-attempted/);
  assert.equal(relayCalls, 1);
  const locked = await runApprovedSlackTest(["/absolute/claude"], {
    claimAttempt: () => {},
    reporter: () => ({ reportApprovedTest: async () => {
      throw new Error("eval-slack-credentials-unavailable: macOS login keychain is locked; " +
        "unlock the login keychain or keep the GUI session logged in");
    } }),
  });
  assert.equal(locked.exitCode, 1);
  assert.deepEqual(JSON.parse(locked.line.slice("VIBE_NIGHTLY_SLACK_TEST ".length)), {
    result: "FAILED",
    error: "eval-slack-credentials-unavailable: macOS login keychain is locked; " +
      "unlock the login keychain or keep the GUI session logged in",
  });
  assert.equal((await runApprovedSlackTest(["/claude", "arbitrary message"])).exitCode, 64);
});

test("Slack pre-tool gate denies altered and repeated requests before execution", () => {
  const expected = { channel_id: "C0CC9G7V01G", message: "fixed message" };
  const exact = slackToolGateDecision({
    tool_name: "mcp__plugin_slack_slack__slack_send_message", tool_input: expected,
  }, expected);
  assert.equal(exact.hookSpecificOutput.permissionDecision, "allow");
  assert.deepEqual(exact.hookSpecificOutput.updatedInput, expected);
  const altered = slackToolGateDecision({
    tool_name: "mcp__plugin_slack_slack__slack_send_message",
    tool_input: { ...expected, message: "model changed it" },
  }, expected);
  assert.equal(altered.hookSpecificOutput.permissionDecision, "deny");

  const root = mkdtempSync(join(tmpdir(), "vibe-slack-gate-"));
  try {
    const expectedFile = join(root, "expected.json");
    const attemptFile = join(root, "attempted");
    writeFileSync(expectedFile, JSON.stringify(expected));
    const gate = join(import.meta.dirname, "slack-tool-gate.ts");
    const input = JSON.stringify({
      tool_name: "mcp__plugin_slack_slack__slack_send_message", tool_input: expected,
    });
    const first = spawnSync(process.execPath, ["--experimental-strip-types", gate,
      expectedFile, attemptFile], { input, encoding: "utf8" });
    assert.equal(JSON.parse(first.stdout).hookSpecificOutput.permissionDecision, "allow");
    const second = spawnSync(process.execPath, ["--experimental-strip-types", gate,
      expectedFile, attemptFile], { input, encoding: "utf8" });
    assert.equal(JSON.parse(second.stdout).hookSpecificOutput.permissionDecision, "deny");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a non-PR main commit is attributed directly instead of wedging alerts", () => {
  const root = mkdtempSync(join(tmpdir(), "vibe-eval-direct-commit-"));
  const priorPath = process.env.PATH;
  try {
    execFileSync("git", ["init", "-b", "main", root], { stdio: "ignore" });
    execFileSync("git", ["-C", root, "config", "user.name", "Direct Author"]);
    execFileSync("git", ["-C", root, "config", "user.email", "direct@example.com"]);
    writeFileSync(join(root, "file.txt"), "one\n");
    execFileSync("git", ["-C", root, "add", "."]);
    execFileSync("git", ["-C", root, "commit", "-m", "baseline"], { stdio: "ignore" });
    const baselineSha = execFileSync("git", ["-C", root, "rev-parse", "HEAD"],
      { encoding: "utf8" }).trim();
    writeFileSync(join(root, "file.txt"), "two\n");
    execFileSync("git", ["-C", root, "commit", "-am", "direct maintenance"], { stdio: "ignore" });
    writeFileSync(join(root, "file.txt"), "three\n");
    execFileSync("git", ["-C", root, "commit", "-am", "second direct maintenance"],
      { stdio: "ignore" });
    const currentSha = execFileSync("git", ["-C", root, "rev-parse", "HEAD"],
      { encoding: "utf8" }).trim();
    const gh = join(root, "gh");
    writeFileSync(gh, "#!/bin/sh\nif [ \"$1\" = repo ]; then printf 'closedloop-ai/claude-plugins\\n'; else printf '[]\\n'; fi\n",
      { mode: 0o700 });
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const bin = join(root, "bin");
    const gitLog = join(root, "git-calls.txt");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${gitLog}'\n` +
      `exec '${realGit}' "$@"\n`, { mode: 0o700 });
    process.env.PATH = `${bin}:${priorPath}`;
    const changes = nightlyChangesSince({ repo: root, ghExecutable: gh,
      baselineSha, currentSha });
    assert.deepEqual(changes.mergedPullRequests, []);
    assert.equal(changes.directCommits.length, 2);
    assert.deepEqual(changes.directCommits.map((item) => item.title),
      ["second direct maintenance", "direct maintenance"]);
    assert.match(changes.directCommits[0].author, /Direct Author/);
    assert.equal(readFileSync(gitLog, "utf8").split("\n")
      .filter((line) => line.includes("show -s")).length, 1);
  } finally {
    process.env.PATH = priorPath;
    rmSync(root, { recursive: true, force: true });
  }
});

test("nightly attribution rejects an over-limit commit range before GitHub lookup", () => {
  const root = mkdtempSync(join(tmpdir(), "vibe-eval-attribution-limit-"));
  const priorPath = process.env.PATH;
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    const git = join(bin, "git");
    writeFileSync(git, "#!/bin/sh\ni=0\nwhile [ $i -le 1000 ]; do printf '%040d\\n' \"$i\"; i=$((i + 1)); done\n",
      { mode: 0o700 });
    process.env.PATH = `${bin}:${priorPath}`;
    assert.throws(() => nightlyChangesSince({ repo: root, ghExecutable: "/never-called-gh",
      baselineSha: "a".repeat(40), currentSha: "b".repeat(40) }),
    /commit-range-too-large/);
  } finally {
    process.env.PATH = priorPath;
    rmSync(root, { recursive: true, force: true });
  }
});

test("only proven pre-send Slack failures retry; ambiguous attempts never replay", async () => {
  const store = mkdtempSync(join(tmpdir(), "vibe-eval-slack-pending-"));
  const file = join(store, `eval-t2-regression-${"b".repeat(12)}.json`);
  const notice: NightlyRegressionNotice = {
    baselineSha: "a".repeat(40), currentSha: "b".repeat(40),
    cases: [{ runtime: "claude", case: "vibe-route" }], mergedPullRequests: [],
    directCommits: [], expiredQuarantine: [],
    quarantineOwner: "vibe-maintainers", resultsArtifact: "eval-t2-result.json",
  };
  writeFileSync(file, `${JSON.stringify({ schemaVersion: 1, delivery: "pending",
    deliveredAt: null, notice })}\n`);
  try {
    await assert.rejects(() => deliverPendingRegressionReports(store,
      { report: async () => { throw new SlackDeliveryError("fixture-slack-unavailable", true); } }),
    /fixture-slack-unavailable/);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).delivery, "pending");
    const delivered: NightlyRegressionNotice[] = [];
    await deliverPendingRegressionReports(store,
      { report: async (item) => { delivered.push(item); } });
    assert.deepEqual(delivered, [notice]);
    const sentRecord = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(sentRecord.schemaVersion, 2);
    assert.equal(sentRecord.delivery, "sent");
    await deliverPendingRegressionReports(store,
      { report: async (item) => { delivered.push(item); } });
    assert.deepEqual(delivered, [notice]);

    const ambiguousFile = join(store, `eval-t2-regression-${"c".repeat(12)}.json`);
    writeFileSync(ambiguousFile, `${JSON.stringify({ schemaVersion: 1, delivery: "pending",
      attemptedAt: null, deliveredAt: null, notice })}\n`);
    let attempts = 0;
    await assert.rejects(() => deliverPendingRegressionReports(store, { report: async () => {
      attempts += 1;
      throw new Error("fixture-after-side-effect-timeout");
    } }), /after-side-effect-timeout/);
    assert.equal(JSON.parse(readFileSync(ambiguousFile, "utf8")).delivery, "attempting");
    await deliverPendingRegressionReports(store, { report: async () => { attempts += 1; } });
    assert.equal(attempts, 1);
  } finally { rmSync(store, { recursive: true, force: true }); }
});

test("Codex eval budget scales with the full corpus", () => {
  assert.equal(codexEvalBudgetSeconds(1), 1800);
  assert.equal(codexEvalBudgetSeconds(105), 9450);
});

test("focused Claude evals stage selected cases with their shared fixtures", () => {
  const root = mkdtempSync(join(tmpdir(), "vibe-eval-focused-"));
  try {
    const vibeDir = join(root, "plugins/vibe");
    for (const id of ["case-a", "case-b", "case-c"]) {
      const caseDir = join(vibeDir, "evals", id);
      mkdirSync(caseDir, { recursive: true });
      writeFileSync(join(caseDir, "prompt.md"), "fixture\n");
    }
    const shared = join(vibeDir, "evals/shared");
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, "stand-in-repo.sh"), "#!/bin/bash\n");
    writeFileSync(join(vibeDir, "evals/case-a/scaffold.sh"),
      'source "$HERE/../shared/stand-in-repo.sh"\n');
    assert.equal(stageFocusedClaudeEvalCases(vibeDir, ["case-b", "case-a"]),
      "vibe/evals-focused");
    assert.deepEqual(readdirSync(join(vibeDir, "evals-focused")).sort(),
      ["case-a", "case-b", "shared"]);
    assert.equal(existsSync(join(vibeDir,
      "evals-focused/case-a/../shared/stand-in-repo.sh")), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/** The plugins a case manifest's front matter lists, with each one's manifest name, version and real path. */
function caseManifestPlugins(caseDir: string): Array<{ name: string; version: string; path: string }> | null {
  const front = readFileSync(join(caseDir, "prompt.md"), "utf8").match(/^---\n([\s\S]*?)\n---/)?.[1];
  const line = front?.match(/^plugins:[ \t]*(.*)$/m)?.[1];
  if (line === undefined) return null;
  return (JSON.parse(line) as string[]).map((entry) => {
    const path = realpathSync(join(caseDir, entry));
    const manifest = JSON.parse(readFileSync(join(path, ".claude-plugin/plugin.json"), "utf8")) as {
      name: string; version: string;
    };
    return { name: manifest.name, version: manifest.version, path };
  });
}

function claudeNative(vibePath = "/snapshot/vibe", corePath = "/snapshot/core", passed = true,
  caseIds: string[] = [CASE], version = "1.2.3", coreVersion = "1.5.3") {
  return {
    schemaVersion: 1, claudeVersion: "2.1.311", durationSeconds: 12, costUsd: 0.1,
    partial: false, suite: { ablation: "none", modelOverride: "claude-sonnet-5-5", plugins: [
      { name: "vibe", version, path: vibePath },
      { name: "closedloop-core", version: coreVersion, path: corePath },
    ] }, cases: caseIds.map((name) => ({ name, runsPerCase: 1, arms: { with: [{ passed, error: null,
      costUsd: 0.1 / caseIds.length, judgeCostUsd: 0.02 / caseIds.length,
      skippedPaidGraders: false, graders: [{ name: "route", passed, scored: true }],
      tracePath: "" }] } })),
    aggregates: { casesTotal: caseIds.length, casesPassed: passed ? caseIds.length : 0 },
  };
}

function codexNative(vibePath = "/snapshot/vibe", passed = true, deterministicOnly = true,
  skipWording = false, caseIds: string[] = [CASE]) {
  return { run: { source_sha: "a".repeat(40), skill_sha256: "b".repeat(64), version: "1.2.3",
    cli_version: "codex-cli 0.163.0", plugin: vibePath, deterministic_only: deterministicOnly,
    model: EVAL_POLICY.codexModel, grader_model: "gpt-6-luna", elapsed_seconds: 10,
    usage: { input_tokens: 12 } }, cases: caseIds.map((id) => ({ case: codexCaseId(id),
      passed, checks: [{ grader: "route", passed }], skipped_graders: deterministicOnly && skipWording ?
        [{ grader: "plain-language", reason: "deterministic-only" }] : [] })) };
}

test("native collectors preserve a wrong route as red on both runtimes", () => {
  const claude = collectClaudeEval(claudeNative(undefined, undefined, false), [CASE], {
    version: "1.2.3", coreVersion: "1.5.3", cliVersion: "2.1.311",
    vibePath: "/snapshot/vibe", corePath: "/snapshot/core", model: "claude-sonnet-5-5",
  });
  const codex = collectCodexEval(codexNative(undefined, false), [CASE], {
    sourceSha: "a".repeat(40), skillSha: "b".repeat(64), version: "1.2.3",
    cliVersion: "codex-cli 0.163.0", vibePath: "/snapshot/vibe", deterministicOnly: true,
    model: EVAL_POLICY.codexModel, graderModel: "gpt-6-luna", wordingCases: [],
  });
  assert.deepEqual(claude.cases[0].failedGraders, ["route"]);
  assert.equal(claude.agentCostUsd, 0.1);
  assert.equal(claude.judgeCostUsd, 0.02);
  assert.ok(Math.abs((claude.costUsd ?? 0) - 0.12) < 0.000001);
  assert.deepEqual(codex.cases[0].failedGraders, ["route"]);
  assert.equal(codex.model, EVAL_POLICY.codexModel);
  const combined = finalizeLocalEval({ pluginSha: "a".repeat(40), createdAt: "2026-10-29T00:00:00Z",
    wallMs: 20_000, deterministicOnly: true, selectedCases: [CASE], runtimes: [
      { runtime: "claude", exitCode: 1, result: claude, invalidReason: null },
      { runtime: "codex", exitCode: 1, result: codex, invalidReason: null },
    ] });
  assert.equal(combined.success, false);
  assert.equal(combined.runtimes.find((item) => item.runtime === "codex")?.result?.model,
    EVAL_POLICY.codexModel);
  assert.match(buildLocalEvalReport(combined),
    new RegExp(`\\| codex \\| ${EVAL_POLICY.codexModel.replaceAll(".", "\\.")} \\|`));
  assert.match(combined.resultHash, /^[a-f0-9]{64}$/);
});

test("collectors reject partial, duplicate, identity-drifted and dishonest artifacts", () => {
  assert.throws(() => collectClaudeEval({ ...claudeNative(), partial: true }, [CASE], {
    version: "1.2.3", coreVersion: "1.5.3", cliVersion: "2.1.311",
    vibePath: "/snapshot/vibe", corePath: "/snapshot/core", model: "claude-sonnet-5-5",
  }), /eval-claude-partial:unknown/);
  const duplicate = claudeNative();
  duplicate.cases.push(duplicate.cases[0]);
  assert.throws(() => collectClaudeEval(duplicate, [CASE], {
    version: "1.2.3", coreVersion: "1.5.3", cliVersion: "2.1.311",
    vibePath: "/snapshot/vibe", corePath: "/snapshot/core", model: "claude-sonnet-5-5",
  }), /coverage-mismatch/);
  const aliased = claudeNative();
  aliased.suite.modelOverride = "sonnet";
  assert.throws(() => collectClaudeEval(aliased, [CASE], {
    version: "1.2.3", coreVersion: "1.5.3", cliVersion: "2.1.311",
    vibePath: "/snapshot/vibe", corePath: "/snapshot/core", model: "claude-sonnet-5-5",
  }), /mode-mismatch/);
  assert.throws(() => collectCodexEval(codexNative(), [CASE], {
    sourceSha: "a".repeat(40), skillSha: "b".repeat(64), version: "1.2.3",
    cliVersion: "codex-cli 0.163.0", vibePath: "/wrong", deterministicOnly: true,
    model: EVAL_POLICY.codexModel, graderModel: "gpt-6-luna", wordingCases: [],
  }), /identity-mismatch/);
  const infrastructureInvalid = codexNative();
  Object.assign(infrastructureInvalid.cases[0], {
    infrastructure_invalid: "eval-checker-output-invalid",
  });
  assert.throws(() => collectCodexEval(infrastructureInvalid, [CASE], {
    sourceSha: "a".repeat(40), skillSha: "b".repeat(64), version: "1.2.3",
    cliVersion: "codex-cli 0.163.0", vibePath: "/snapshot/vibe", deterministicOnly: true,
    model: EVAL_POLICY.codexModel, graderModel: "gpt-6-luna", wordingCases: [],
  }), /eval-checker-output-invalid/);
  const conflict = codexNative();
  conflict.cases[0].passed = true;
  conflict.cases[0].checks[0].passed = false;
  assert.throws(() => collectCodexEval(conflict, [CASE], {
    sourceSha: "a".repeat(40), skillSha: "b".repeat(64), version: "1.2.3",
    cliVersion: "codex-cli 0.163.0", vibePath: "/snapshot/vibe", deterministicOnly: true,
    model: EVAL_POLICY.codexModel, graderModel: "gpt-6-luna", wordingCases: [],
  }), /check-conflict/);
  const modelDrift = codexNative();
  modelDrift.run.model = "different-codex-model";
  assert.throws(() => collectCodexEval(modelDrift, [CASE], {
    sourceSha: "a".repeat(40), skillSha: "b".repeat(64), version: "1.2.3",
    cliVersion: "codex-cli 0.163.0", vibePath: "/snapshot/vibe", deterministicOnly: true,
    model: EVAL_POLICY.codexModel, graderModel: EVAL_POLICY.codexJudgeModel, wordingCases: [],
  }), /identity-mismatch/);
});

test("Codex deterministic-only artifacts record exactly the expected wording skips", () => {
  const expected = {
    sourceSha: "a".repeat(40), skillSha: "b".repeat(64), version: "1.2.3",
    cliVersion: "codex-cli 0.163.0", vibePath: "/snapshot/vibe", deterministicOnly: true,
    model: EVAL_POLICY.codexModel, graderModel: "gpt-6-luna", wordingCases: [CASE],
  };
  const collected = collectCodexEval(codexNative(undefined, true, true, true), [CASE], expected);
  assert.deepEqual(collected.cases[0].skippedGraders, ["plain-language"]);
  assert.throws(() => collectCodexEval(codexNative(), [CASE], expected), /skip-mismatch/);
  assert.throws(() => collectCodexEval(codexNative(undefined, true, true, true), [CASE], {
    ...expected, wordingCases: [],
  }), /skip-mismatch/);
});

class FakeCommands implements EvalCommands {
  readonly localModelExecution = false;
  readonly providesClaudeTraceArtifacts: boolean;
  private readonly writeReplyTraces: boolean;
  private readonly claudeMode: "valid" | "missing" | "malformed" | "schema" | "case" |
    "traversal" | "symlink" | "clobber" | "private";
  calls: Array<{ command: string; args: string[]; deadline: number | null }> = [];
  constructor(writeReplyTraces = false, claudeMode: FakeCommands["claudeMode"] = "valid") {
    this.writeReplyTraces = writeReplyTraces;
    this.providesClaudeTraceArtifacts = writeReplyTraces;
    this.claudeMode = claudeMode;
  }
  async run(command: string, args: string[], _cwd?: string, _options?: {
    deadline: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv;
  }): Promise<{
    status: number; stdout: string; stderr: string;
  }> {
    this.calls.push({ command, args, deadline: _options?.deadline ?? null });
    if (args.length === 1 && args[0] === "--version") {
      return { status: 0, stdout: command.includes("claude") ?
        "2.1.311 (Claude Code)\n" : "codex-cli 0.163.0\n", stderr: "" };
    }
    if (command.includes("claude")) {
      const vibePath = args.includes("--eval-dir") ? join(args[2], "vibe") : args[2];
      const resultFile = args[args.indexOf("--json") + 1];
      const evalRoot = join(args[2], args[args.indexOf("--eval-dir") + 1]);
      const caseIds = readdirSync(evalRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(join(evalRoot, entry.name, "prompt.md")))
        .map((entry) => entry.name).sort();
      const corePath = join(dirname(vibePath), "closedloop-core");
      const version = JSON.parse(readFileSync(join(vibePath, ".claude-plugin/plugin.json"), "utf8"))
        .version as string;
      const coreVersion = JSON.parse(readFileSync(join(corePath, ".claude-plugin/plugin.json"), "utf8"))
        .version as string;
      if (this.claudeMode === "missing") return { status: 0, stdout: "", stderr: "" };
      if (this.claudeMode === "malformed") {
        writeFileSync(resultFile, "{");
        return { status: 0, stdout: "", stderr: "" };
      }
      const native = claudeNative(vibePath, join(dirname(vibePath),
        "closedloop-core"), true, caseIds, version, coreVersion);
      // Report what the Claude eval process loads: the plugins the staged case manifest lists.
      const listed = caseManifestPlugins(join(evalRoot, caseIds[0]!));
      if (listed) native.suite.plugins = listed;
      if (this.claudeMode === "schema") native.partial = true;
      if (this.claudeMode === "case") native.cases[0]!.name = "pm-substituted-case";
      if (this.writeReplyTraces) {
        const temp = _options?.env?.TMPDIR;
        assert.equal(typeof temp, "string");
        for (const [index, item] of native.cases.entries()) {
          const traceRoot = this.claudeMode === "traversal" ? join(_cwd!, "outside-temp") :
            join(temp!, `e-${index}`);
          const tracePath = join(traceRoot, "out", "trace.jsonl");
          mkdirSync(dirname(tracePath), { recursive: true });
          const reply = this.claudeMode === "private" ?
            "Bearer secret-token-value at /private/var/eval/reply" : "fixture final reply";
          writeFileSync(tracePath, `${JSON.stringify({ type: "result", result: reply })}\n`);
          item.arms.with[0]!.tracePath = tracePath;
        }
        const caseDir = join(dirname(resultFile), codexCaseId(caseIds[0]!));
        if (this.claudeMode === "symlink") {
          const outside = join(_cwd!, "outside-case");
          mkdirSync(outside);
          symlinkSync(outside, caseDir);
        } else if (this.claudeMode === "clobber") {
          mkdirSync(caseDir);
          writeFileSync(join(caseDir, "reply.txt"), "existing\n");
        }
      }
      writeFileSync(resultFile, JSON.stringify(native));
      return { status: 0, stdout: "", stderr: "" };
    }
    const vibePath = args[args.indexOf("--plugin") + 1];
    const output = args[args.indexOf("--output") + 1];
    mkdirSync(output, { recursive: true });
    const sourceSha = args[args.indexOf("--source-sha") + 1];
    const skillSha = createHash("sha256").update(
      readFileSync(join(vibePath, "skills/vibe/SKILL.md"))).digest("hex");
    const deterministic = args.includes("--deterministic-only");
    const selectedCodex = args.flatMap((arg, index) => args[index - 1] === "--case" ? [arg] : []);
    const native = codexNative(vibePath, true, deterministic);
    native.cases = selectedCodex.map((name) => ({ case: name, passed: true,
      checks: [{ grader: "route", passed: true }], skipped_graders: [] }));
    native.run.deterministic_only = deterministic;
    native.run.source_sha = sourceSha;
    native.run.skill_sha256 = skillSha;
    writeFileSync(join(output, "results.json"), JSON.stringify(native));
    return { status: 0, stdout: "", stderr: "" };
  }
}

test("a nightly resumes after Claude finished without rerunning its saved cases", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-nightly-resume-")));
  try {
    const { repo, sha } = createEvalFixtureRepo(root);
    const outputDir = join(root, "store");
    const checkpointDir = join(outputDir, ".nightly-checkpoints", sha, "first", "run-1");
    const input = { repo, pluginSha: sha, runRoot: join(root, "run"), outputDir,
      claudeExecutable: "fixture-claude", codexExecutable: "fixture-codex",
      uvExecutable: "fixture-uv", ghExecutable: "fixture-gh", statefulRunner: new FakeStatefulRunner() };
    const reporter = { report: async () => {} };
    const interrupted = new class extends FakeCommands {
      override async run(...args: Parameters<FakeCommands["run"]>) {
        if (args[0] === "fixture-uv") {
          // The Claude fixture settles before the next event-loop iteration.
          await nextEventLoopTurn();
          const files = readdirSync(checkpointDir);
          assert.equal(files.length, 1);
          const saved = JSON.parse(readFileSync(join(checkpointDir, files[0]!), "utf8")) as LocalEvalResult;
          assert.deepEqual(saved.runtimes.flatMap((runtime) => runtime.result?.cases.map((item) => item.id) ?? []),
            [CASE]);
          assert.equal(existsSync(join(input.runRoot, "run-1", "claude-temp")), true);
          throw new Error("fixture nightly interrupted");
        }
        return super.run(...args);
      }
    }();
    await assert.rejects(() => runT2Evals(input, interrupted, reporter), /fixture nightly interrupted/);
    assert.equal(existsSync(join(outputDir, "eval-t2-latest.json")), false);

    const resumed = new FakeCommands();
    const finished = await runT2Evals(input, resumed, reporter);
    assert.equal(resumed.calls.filter(({ args }) => args.includes("--eval-dir")).length, 0);
    assert.equal(resumed.calls.filter(({ command }) => command === "fixture-uv").length, 1);
    const completedCase = finished.result.cases.find((item) => item.id === CASE);
    assert.equal(completedCase?.outcomes.claude?.passes, 1);
    assert.equal(completedCase?.outcomes.codex?.passes, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

class RejectingSiblingCommands extends FakeCommands {
  constructor() { super(true); }
  override async run(command: string, args: string[], cwd: string, options: {
    deadline: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv;
  }) {
    if (command.includes("uv") && !args.includes("--version")) {
      throw new Error("fixture sibling launch rejection");
    }
    return await super.run(command, args, cwd, options);
  }
}

class FakeStatefulRunner implements UpgradeResumeRunner {
  calls: UpgradeResumeRunInput[] = [];
  private readonly failFirstClaude: boolean;
  constructor(failFirstClaude = false) { this.failFirstClaude = failFirstClaude; }
  async run(input: UpgradeResumeRunInput): Promise<Partial<Record<EvalRuntime, EvalSuiteResult>>> {
    this.calls.push(input);
    return Object.fromEntries(input.runtimes.map((runtime) => {
      const passed = !(this.failFirstClaude && this.calls.length === 1 && runtime === "claude");
      const evidence: UpgradeCaseEvidence[] = input.cases.map((item) => ({
        caseId: item.id, runtime, passed, failureCode: passed ? null : "ORACLE_MISMATCH", wallMs: 5,
        agentCostUsd: runtime === "claude" ? 0 : null,
        tokens: runtime === "codex" ? { input_tokens: 2 } : null,
        cliVersion: runtime === "claude" ? "2.1.311" : "codex-cli 0.163.0",
        target: { version: "1.2.3", ref: input.pluginSha },
        prior: item.nightlyPrior!, oldArchiveRetained: true,
        proofLines: ["turn-one", "turn-two"], rootSessionId: "root-1",
        previousWriterId: "writer-1", finalWriterId: "writer-2", migrationCount: 1, trace: [],
      }));
      return [runtime, statefulSuite(runtime, evidence)];
    }));
  }
}

class InfrastructureStatefulRunner implements UpgradeResumeRunner {
  calls: UpgradeResumeRunInput[] = [];
  private readonly code: UpgradeFailureCode;
  constructor(code: UpgradeFailureCode) { this.code = code; }
  async run(input: UpgradeResumeRunInput): Promise<Partial<Record<EvalRuntime, EvalSuiteResult>>> {
    this.calls.push(input);
    return Object.fromEntries(input.runtimes.map((runtime) => {
      const evidence: UpgradeCaseEvidence[] = input.cases.map((item, index) => ({
        caseId: item.id, runtime, passed: runtime !== "claude" || index !== 0,
        failureCode: runtime === "claude" && index === 0 ? this.code : null, wallMs: 5,
        agentCostUsd: runtime === "claude" ? 0 : null,
        tokens: runtime === "codex" ? { input_tokens: 2 } : null,
        cliVersion: runtime === "claude" ? "2.1.311" : "codex-cli 0.163.0",
        target: { version: "1.1.26", ref: input.pluginSha }, prior: item.nightlyPrior!,
        oldArchiveRetained: true, proofLines: index === 0 ? ["turn-one"] : ["turn-one", "turn-two"],
        rootSessionId: `root-${runtime}`, previousWriterId: "writer-1",
        finalWriterId: index === 0 ? "writer-1" : "writer-2", migrationCount: index === 0 ? 0 : 1,
        trace: [],
      }));
      return [runtime, statefulSuite(runtime, evidence)];
    }));
  }
}

for (const code of ["AUTH_UNAVAILABLE", "INSTALL_INVALID", "TIMEOUT",
  "SANDBOX_REFUSAL"] as const) {
  test(`B1 ${code} uses the real local-runtime infrastructure boundary`, async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), `vibe-stateful-infra-${code.toLowerCase()}-`)));
    try {
      const sha = execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"],
        { encoding: "utf8" }).trim();
      const runner = new InfrastructureStatefulRunner(code);
      const selectedCases = [CASE, "upgrade-resume-changed-definition",
        "upgrade-resume-unchanged-definition"];
      const output = await runLocalEvals({ repo: REPO_ROOT, pluginSha: sha,
        runRoot: join(root, "run"), outputDir: join(root, "results"),
        claudeExecutable: "fixture-claude", codexExecutable: "fixture-codex",
        uvExecutable: "fixture-uv", snapshotMode: "worktree", selectedCases,
        runtimes: ["claude", "codex"], statefulRunner: runner }, new FakeCommands());
      const claude = output.result.runtimes.find((item) => item.runtime === "claude")!;
      assert.ok(claude.result, "completed ordinary and stateful evidence stays in the runtime record");
      assert.deepEqual(claude.result.cases.map((item) => item.id), [...selectedCases].sort());
      assert.equal(claude.result.cases.find((item) => item.id === CASE)?.passed, true);
      assert.equal(claude.invalidReason,
        `eval-stateful-infrastructure:${code}:upgrade-resume-changed-definition`);
      const report = readFileSync(output.reportFile, "utf8");
      assert.match(report, new RegExp(
        `eval-stateful-infrastructure:${code}:upgrade-resume-changed-definition`));
      assert.match(report, /\| claude \| .* \| 2 \| 1 \|/);
      assert.deepEqual(failedCases(output.result, "claude"), []);
      assert.equal(runner.calls.length, 1,
        "the stateful runner owns the bounded cell retry rather than a paid full-suite wave");
      assert.equal(runner.calls[0]?.currentSnapshot?.sha, sha,
        "the stateful runner receives the sealed candidate snapshot");
      const catalog = evalCaseCatalog(join(REPO_ROOT, "plugins/vibe"))
        .filter((item) => selectedCases.includes(item.id));
      assert.throws(() => buildEvalBaseline({ results: [output.result], catalog,
        pluginVersion: "1.1.26" }), /eval-baseline-runtime-incomplete/);
      assert.equal(readdirSync(join(root, "results")).some((name) =>
        /eval-t2-(?:publication|regression)-/.test(name)), false);
      const logs: string[] = [];
      let infrastructureReports = 0;
      await reportNightlyInfrastructureFailure(claude.invalidReason!,
        { reportInfrastructure: async () => { infrastructureReports += 1; } },
        (line) => logs.push(line));
      assert.equal(infrastructureReports, 1);
      assert.match(logs.join(""), new RegExp(`VIBE_NIGHTLY_INFRA_FAILURE.*${code}`));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("B1 vibe case regressions remain selected for failure-only reruns", () => {
  for (const code of ["STALE_PLUGIN_ROOT", "MODEL_BLOCK", "WRONG_SESSION", "ORACLE_MISMATCH"] as const) {
    const suite = statefulSuite("claude", [{ caseId: "upgrade-resume-changed-definition",
      runtime: "claude", passed: false, failureCode: code, wallMs: 1, agentCostUsd: 0,
      tokens: null, cliVersion: "2.1.311", target: { version: "1.1.26", ref: "a".repeat(40) },
      prior: { version: "1.1.23", ref: "b".repeat(40) }, oldArchiveRetained: true,
      proofLines: ["turn-one"], rootSessionId: "root", previousWriterId: "writer-1",
      finalWriterId: "writer-1", migrationCount: 0, trace: [] }]);
    const result = finalizeLocalEval({ pluginSha: "a".repeat(40),
      createdAt: "2026-11-02T00:00:00Z", wallMs: 1, deterministicOnly: false,
      selectedCases: ["upgrade-resume-changed-definition"], runtimes: [{ runtime: "claude",
        exitCode: 1, result: suite, invalidReason: null }] });
    assert.deepEqual(failedCases(result, "claude"), ["upgrade-resume-changed-definition"], code);
  }
});

class FailingSiblingCommands extends FakeCommands {
  siblingAborted = false;
  override async run(command: string, args: string[], _cwd?: string,
    options?: { deadline: number; signal?: AbortSignal }): Promise<{
      status: number; stdout: string; stderr: string;
    }> {
    if (args.length === 1 && args[0] === "--version") return super.run(command, args);
    if (command.includes("claude")) throw new Error("fixture-claude-launch-failed");
    return new Promise((_resolve, reject) => {
      const stop = () => {
        this.siblingAborted = true;
        reject(new Error("fixture-codex-aborted"));
      };
      if (options?.signal?.aborted) stop();
      else options?.signal?.addEventListener("abort", stop, { once: true });
    });
  }
}

class DriftingCommands extends FakeCommands {
  private changed = false;
  private readonly repo: string;
  constructor(repo: string) { super(); this.repo = repo; }
  override async run(command: string, args: string[], cwd?: string, options?: {
    deadline: number; signal?: AbortSignal;
  }): Promise<{ status: number; stdout: string; stderr: string }> {
    const result = await super.run(command, args, cwd, options);
    if (!this.changed && args.length !== 1) {
      this.changed = true;
      writeFileSync(join(this.repo, "plugins/vibe/agents/vibe-change-worker.md"),
        "---\nname: vibe-change-worker\nmodel: opus\n---\nchanged during run\n");
    }
    return result;
  }
}

/**
 * A committed fixture checkout on main with one ordinary and one stateful case.
 * With vibeCore, vibe also depends on a vibe-core plugin and the ordinary case
 * lists the two plugins every real case manifest lists.
 */
function createEvalFixtureRepo(root: string, options: { vibeCore?: boolean; editionCaseIds?: readonly string[] } = {}): {
  repo: string; sha: string;
} {
  const repo = join(root, "repo");
  mkdirSync(join(repo, "plugins/vibe/.claude-plugin"), { recursive: true });
  mkdirSync(join(repo, "plugins/vibe/.codex-plugin"), { recursive: true });
  mkdirSync(join(repo, "plugins/vibe/agents"), { recursive: true });
  mkdirSync(join(repo, "plugins/vibe/skills/vibe"), { recursive: true });
  mkdirSync(join(repo, "plugins/vibe/skills/vibe/scripts"), { recursive: true });
  mkdirSync(join(repo, `plugins/vibe/evals/${CASE}`), { recursive: true });
  mkdirSync(join(repo, "plugins/vibe/evals/upgrade-resume-unchanged-definition"), { recursive: true });
  mkdirSync(join(repo, "plugins/vibe/evals/codex"), { recursive: true });
  mkdirSync(join(repo, "plugins/closedloop-core/.claude-plugin"), { recursive: true });
  writeFileSync(join(repo, "plugins/vibe/.claude-plugin/plugin.json"), JSON.stringify({
    name: "vibe", version: "1.2.3",
    dependencies: options.vibeCore ? ["closedloop-core", "vibe-core"] : ["closedloop-core"],
  }));
  if (options.vibeCore) writeFixturePlugin(join(repo, "plugins"), "vibe-core", "1.0.0");
  writeFileSync(join(repo, "plugins/vibe/.codex-plugin/plugin.json"), JSON.stringify({
    name: "vibe", version: "1.2.3", skills: "./skills/",
  }));
  writeFileSync(join(repo, "plugins/closedloop-core/.claude-plugin/plugin.json"), JSON.stringify({
    name: "closedloop-core", version: "1.5.3",
  }));
  writeFileSync(join(repo, "plugins/vibe/agents/vibe-change-worker.md"),
    "---\nname: vibe-change-worker\nmodel: opus\n---\n");
  writeFileSync(join(repo, "plugins/vibe/skills/vibe/SKILL.md"), "fixture skill\n");
  for (const name of ["tested-head.mjs", "session-record.mjs"]) {
    // The identity helper's code lives in vibe's lib/; the fixture places its bytes where the driver runs it.
    cpSync(join(import.meta.dirname, `../../../plugins/vibe/lib/vibe/scripts/${name}`),
      join(repo, `plugins/vibe/skills/vibe/scripts/${name}`));
  }
  writeFileSync(join(repo, `plugins/vibe/evals/${CASE}/prompt.md`), options.vibeCore
    ? "---\nplugins: [\"../..\", \"../../../closedloop-core\"]\ntags: []\n---\n/vibe:vibe\nfixture\n"
    : "---\ntags: []\n---\n/vibe:vibe\nfixture\n");
  if (options.editionCaseIds) {
    const providerManifestDir = join(repo, "plugins/vibe-closedloop/.claude-plugin");
    mkdirSync(providerManifestDir, { recursive: true });
    writeFileSync(join(providerManifestDir, "plugin.json"), JSON.stringify({
      name: "vibe", version: "2.0.0", dependencies: ["closedloop-core"],
    }));
    for (const id of options.editionCaseIds) {
      const casePath = join("plugins/vibe/evals", id);
      cpSync(join(REPO_ROOT, casePath), join(repo, casePath), { recursive: true });
    }
  }
  writeFileSync(join(repo, "plugins/vibe/evals/upgrade-resume-unchanged-definition/case.yaml"),
    JSON.stringify({ schemaVersion: 1, kind: "upgrade-resume", skill: "vibe", deterministic: true,
      definition: "unchanged", nightlyPrior: { version: "1.1.24", ref: "b".repeat(40),
        writerDigestSha256: "c".repeat(64) },
      transitions: [
        { target: { version: "1.1.23", ref: "c".repeat(40) },
          prior: { version: "1.1.22", ref: "d".repeat(40) } },
        { target: { version: "1.1.25", ref: "a".repeat(40) },
          prior: { version: "1.1.24", ref: "b".repeat(40) } },
      ] }));
  writeFileSync(join(repo, "plugins/vibe/evals/codex/run.py"), "# fixture\n");
  execFileSync("git", ["init", "-b", "main", repo], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "-c", "user.name=fixture", "-c",
    "user.email=fixture@invalid.local", "commit", "-m", "fixture"], { stdio: "ignore" });
  const sha = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  execFileSync("git", ["-C", repo, "update-ref", "refs/remotes/origin/main", sha]);
  return { repo, sha };
}

test("Claude eval routes provider and generic cases separately and resumes their exact coverage", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-eval-diagnostic-writer-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sampleData = "exec-sample-data-question-is-plain";
  const generic = "exec-generic-repo-start-describes-change";
  const providerPlan = "pm-ticket-plan-local-path-refused";
  const { repo, sha } = createEvalFixtureRepo(root, { editionCaseIds: [sampleData, generic, providerPlan] });
  const statefulRunner = new FakeStatefulRunner();
  const input = { repo, pluginSha: sha, runRoot: join(root, "full"), outputDir: join(root, "results"),
    claudeExecutable: "fixture-claude", codexExecutable: "fixture-codex", uvExecutable: "fixture-uv",
    checkpointRoot: join(root, "checkpoints"), statefulRunner, runtimes: ["claude"] as EvalRuntime[] };
  const readSuite = (file: string) => JSON.parse(readFileSync(file, "utf8")) as ReturnType<typeof claudeNative>;

  const full = await runLocalEvals(input, new FakeCommands());
  const expected = [CASE, sampleData, generic, providerPlan, "upgrade-resume-unchanged-definition"].sort();
  assert.deepEqual(full.result.selectedCases, expected);
  assert.deepEqual(full.result.runtimes[0]?.result?.cases.map(({ id }) => id).sort(), expected);
  assert.equal(full.result.success, true);
  const genericSuite = readSuite(join(input.runRoot, "claude", "result.json"));
  const providerSuite = readSuite(join(input.runRoot, "claude-provider", "claude", "result.json"));
  assert.deepEqual(genericSuite.cases.map(({ name }) => name), [generic]);
  assert.deepEqual(providerSuite.cases.map(({ name }) => name), [CASE, sampleData, providerPlan].sort());
  assert.equal(genericSuite.suite.plugins.find(({ name }) => name === "vibe")?.version, "1.2.3");
  assert.equal(providerSuite.suite.plugins.find(({ name }) => name === "vibe")?.version, "2.0.0");

  const resumedCommands = new FakeCommands();
  const resumed = await runLocalEvals({ ...input, runRoot: join(root, "resumed"),
    outputDir: join(root, "resumed-results") }, resumedCommands);
  assert.deepEqual(resumed.result.runtimes[0]?.result?.cases, full.result.runtimes[0]?.result?.cases);
  assert.ok(resumedCommands.calls.every(({ args }) => args[0] === "--version"));
  assert.equal(statefulRunner.calls.length, 1);

  const partialRoot = join(root, "partial");
  const partial = await runLocalEvals({ ...input, runRoot: partialRoot, outputDir: join(root, "partial-results"),
    selectedCases: [sampleData] }, new FakeCommands());
  assert.deepEqual(partial.result.runtimes[0]?.result?.cases.map(({ id }) => id), [sampleData]);
  const partialSuite = readSuite(join(partialRoot, "claude", "result.json"));
  assert.equal(partialSuite.suite.plugins.find(({ name }) => name === "vibe")?.version, "2.0.0");
  assert.equal(statefulRunner.calls.length, 1);
});

test("the ordinary Claude launch uses the lane's readable PATH and preserves isolation", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-eval-diagnostic-writer-")));
  const inherited = process.env.PATH;
  t.after(() => {
    if (inherited === undefined) delete process.env.PATH;
    else process.env.PATH = inherited;
    rmSync(root, { recursive: true, force: true });
  });
  const { repo, sha } = createEvalFixtureRepo(root);
  const first = join(root, "first");
  const second = join(root, "second");
  const missing = join(root, "missing");
  const file = join(root, "file");
  mkdirSync(first);
  mkdirSync(second);
  writeFileSync(file, "");
  process.env.PATH = [first, missing, ".", "", file, second, inherited ?? ""].join(delimiter);
  const runRoot = join(root, "run");
  const launches: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
  const commands = new class extends FakeCommands {
    override async run(...args: Parameters<FakeCommands["run"]>) {
      launches.push({ command: args[0], args: args[1], env: args[3]?.env });
      return super.run(...args);
    }
  }();
  const output = await runLocalEvals({ repo, pluginSha: sha, runRoot,
    outputDir: join(root, "results"), claudeExecutable: "fixture-claude",
    codexExecutable: "fixture-codex", uvExecutable: "fixture-uv",
    selectedCases: [CASE], runtimes: ["claude", "codex"] }, commands);
  assert.equal(output.result.success, true);
  const native = launches.find(({ args }) => args[0] === "plugin" && args[1] === "eval");
  assert.ok(native);
  const wrapper = join(runRoot, "claude-isolation", "bin", "claude");
  assert.equal(native.command, wrapper);
  const directories = native.env?.PATH?.split(delimiter);
  assert.deepEqual(directories?.slice(0, 2), [first, second]);
  for (const removed of [missing, file, ".", ""]) assert.ok(!directories?.includes(removed));
  assert.equal(native.env?.TMPDIR, join(runRoot, "claude-temp"));
  assert.equal(native.args.includes("--allow-tools"), true);
  const script = readFileSync(wrapper, "utf8");
  assert.match(script, /export PATH="\$wrapper_bin:\$source_path"/);
  assert.match(script, /--strict-mcp-config/);
  assert.equal(launches.find(({ command }) => command === "fixture-uv")?.env?.PATH, undefined);
});

test("an unclassified Claude failure emits bounded redacted stderr and real CLI termination details", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-eval-diagnostic-writer-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { repo, sha } = createEvalFixtureRepo(root);
  const lines: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
    const line = String(chunk);
    // Synchronous fixture commands can mirror an empty stderr buffer.
    if (line !== "") lines.push(line);
    return true;
  });
  const secret = "fixture-only-secret-that-must-be-redacted";
  const prefix = "VIBE_CLAUDE_UNCLASSIFIED_FAILURE ";
  for (const [status, exitCode, signal, error, classification] of [
    [17, 17, null, `child unexpectedly stopped\nAPI_KEY=${secret}`, "other"],
    [128, null, "SIGTERM", "child unexpectedly stopped", "other"],
    [1, 1, null, "HTTP 401", "not-logged-in"],
  ] as const) {
    const commands = new class extends FakeCommands {
      override async run(...args: Parameters<FakeCommands["run"]>) {
        const result = await super.run(...args);
        const jsonPath = args[1][args[1].indexOf("--json") + 1];
        if (!args[1].includes("--json")) return result;
        const native = JSON.parse(readFileSync(jsonPath, "utf8"));
        native.cases[0].arms.with[0].error = error;
        writeFileSync(jsonPath, JSON.stringify(native));
        return { status, exitCode, signal,
          stdout: `old stdout\n${"recent stdout\n".repeat(7)}last stdout\n`,
          stderr: `Authorization: Bearer ${secret}\n${"x".repeat(300)}last stderr\n` };
      }
    }();
    const output = await runLocalEvals({ repo, pluginSha: sha, runRoot: join(root, `run-${status}`),
      outputDir: join(root, `results-${status}`), claudeExecutable: "fixture-claude",
      codexExecutable: "fixture-codex", uvExecutable: "fixture-uv",
      selectedCases: [CASE], runtimes: ["claude"] }, commands);
    assert.equal(output.result.runtimes[0]?.invalidReason, `eval-claude-run-incomplete:run-error:${classification}:${CASE}`);
    assert.doesNotMatch(JSON.stringify(output.result), /unexpectedly stopped|fixture-only-secret/);
    if (classification !== "other") continue;
    const line = lines.pop()!;
    assert.ok(line?.startsWith(prefix));
    assert.ok(!line.includes(secret));
    const detail = JSON.parse(line.slice(prefix.length));
    assert.equal(detail.cliExitCode, exitCode);
    assert.equal(detail.cliSignal, signal);
    assert.deepEqual(detail.stdoutTail, [...Array(7).fill("recent stdout"), "last stdout"]);
    assert.match(detail.stderrTail[0], /<redacted>/);
    assert.equal(detail.stderrTail[1].length, 240);
    assert.match(detail.stderrTail[1], /last stderr$/);
    assert.deepEqual(detail.nativeErrorTail, exitCode === 17
      ? ["child unexpectedly stopped", "API_KEY=<redacted>"] : ["child unexpectedly stopped"]);
  }
  assert.deepEqual(lines, []);
});

test("local driver snapshots one committed tree and writes one immutable dual-runtime result", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-eval-driver-")));
  try {
    const { repo, sha } = createEvalFixtureRepo(root);
    const commands = new FakeCommands(true);
    const statefulRunner = new FakeStatefulRunner();
    const output = await runLocalEvals({ repo, pluginSha: sha, runRoot: join(root, "run"),
      outputDir: join(root, "results"), claudeExecutable: "fixture-claude",
      codexExecutable: "fixture-codex", uvExecutable: "fixture-uv",
      deterministicOnly: true, statefulRunner }, commands);
    assert.equal(output.result.success, true);
    assert.equal(output.result.runtimes.find((item) => item.runtime === "codex")?.result?.model,
      EVAL_POLICY.codexModel);
    assert.deepEqual(output.result.runtimes.map((item) => item.runtime), ["claude", "codex"]);
    assert.match(output.result.resultHash, /^[a-f0-9]{64}$/);
    assert.doesNotMatch(readFileSync(output.reportFile, "utf8"), /\/Users\/|\/private\/tmp|laptop/);
    assert.ok(commands.calls.every((call) => !call.args.some((arg) => arg.includes(".codex/plugins/cache"))));
    const modelCalls = commands.calls.filter((call) => !call.args.includes("--version"));
    assert.equal(modelCalls.length, 2);
    assert.equal(statefulRunner.calls.length, 1);
    assert.deepEqual(output.result.selectedCases,
      [CASE, "upgrade-resume-unchanged-definition"].sort());
    assert.ok(output.result.runtimes.every((item) => item.result?.cases.length === 2));
    assert.equal(modelCalls.find((call) => call.command.includes("claude"))!.args[
      modelCalls.find((call) => call.command.includes("claude"))!.args.indexOf("--concurrency") + 1], "3");
    assert.equal(modelCalls.find((call) => call.command.endsWith("fixture-uv"))!.args[
      modelCalls.find((call) => call.command.endsWith("fixture-uv"))!.args.indexOf("--concurrency") + 1], "2");
    const claudeCall = modelCalls.find((call) => call.command.includes("claude"))!;
    assert.equal(claudeCall.args[2].endsWith("/plugin-snapshot/plugins"), true);
    assert.equal(claudeCall.args[2], realpathSync(claudeCall.args[2]));
    assert.equal(claudeCall.args[claudeCall.args.indexOf("--eval-dir") + 1], "vibe/evals-focused");
    assert.deepEqual(claudeCall.args.slice(claudeCall.args.indexOf("--allow-tools") + 1,
      claudeCall.args.indexOf("--trust-plugin")), ["Bash", "Write", "Edit"]);
    assert.equal(claudeCall.args.includes("--keep-temp"), true);
    assert.equal(claudeCall.args.includes("--case"), false);
    const codexCall = modelCalls.find((call) => call.command.endsWith("fixture-uv"))!;
    assert.deepEqual(codexCall.args.slice(0, 6),
      ["run", "--with", "Pillow==12.3.0", "--with", "PyYAML", "python"]);
    assert.equal(codexCall.args[6], codexEvalRunnerPath());
    assert.equal(codexCall.args[6].includes("/plugin-snapshot/"), false);
    assert.equal(codexCall.args[codexCall.args.indexOf("--model") + 1], EVAL_POLICY.codexModel);
    assert.equal(codexCall.args[codexCall.args.indexOf("--grader-model") + 1],
      EVAL_POLICY.codexJudgeModel);
    const reply = join(root, "run/claude", codexCaseId(CASE), "reply.txt");
    assert.equal(readFileSync(reply, "utf8"), "fixture final reply\n");
    assert.equal(existsSync(join(root, "run/claude-temp")), false);
    assert.doesNotMatch(JSON.stringify(output.result), /fixture final reply|reply\.txt/);

    for (const mode of ["missing", "malformed", "schema", "case", "traversal", "symlink",
      "clobber", "private"] as const) {
      const runRoot = join(root, `run-${mode}`);
      const invalid = await runLocalEvals({ repo, pluginSha: sha, runRoot,
        outputDir: join(root, `results-${mode}`), claudeExecutable: "fixture-claude",
        codexExecutable: "fixture-codex", uvExecutable: "fixture-uv",
        deterministicOnly: true, selectedCases: [CASE], runtimes: ["claude", "codex"] },
      new FakeCommands(true, mode));
      const claude = invalid.result.runtimes.find((item) => item.runtime === "claude")!;
      const codex = invalid.result.runtimes.find((item) => item.runtime === "codex")!;
      if (mode === "private") {
        // ISS-14116: a private reply fails its own case with the category, not the whole runtime.
        assert.equal(claude.invalidReason, null);
        assert.deepEqual(claude.result?.cases.map((item) => [item.id, item.passed, item.failedGraders]),
          [[CASE, false, ["private-reply:absolute-path"]]]);
      } else {
        assert.match(claude.invalidReason ?? "", /^eval-(?:case|claude|private|native)-/);
      }
      assert.ok(codex.result, `${mode} lost usable Codex settlement`);
      assert.equal(existsSync(join(runRoot, "claude-temp")), false);
      assert.equal(existsSync(join(runRoot, "claude", codexCaseId(CASE), "reply.txt")),
        mode === "clobber", `${mode} unexpectedly retained a new reply`);
    }
    const rejectedRoot = join(root, "run-sibling-rejected");
    await assert.rejects(() => runLocalEvals({ repo, pluginSha: sha, runRoot: rejectedRoot,
      outputDir: join(root, "results-sibling-rejected"), claudeExecutable: "fixture-claude",
      codexExecutable: "fixture-codex", uvExecutable: "fixture-uv",
      deterministicOnly: true, selectedCases: [CASE], runtimes: ["claude", "codex"] },
    new RejectingSiblingCommands()), /fixture sibling launch rejection/);
    assert.equal(existsSync(join(rejectedRoot, "claude-temp")), false);
    const failing = new FailingSiblingCommands();
    await assert.rejects(() => runLocalEvals({ repo, pluginSha: sha, runRoot: join(root, "failed-run"),
      outputDir: join(root, "failed-results"), claudeExecutable: "fixture-claude",
      codexExecutable: "fixture-codex", uvExecutable: "fixture-uv",
      deterministicOnly: true }, failing), /fixture-claude-launch-failed/);
    assert.equal(failing.siblingAborted, true);
    await assert.rejects(() => runLocalEvals({ repo, pluginSha: sha, runRoot: join(root, "run"),
      outputDir: join(root, "results"), claudeExecutable: "fixture-claude",
      codexExecutable: "fixture-codex", uvExecutable: "fixture-uv" }, commands),
    /run-root-exists/);

    const t2Commands = new FakeCommands();
    const store = join(root, "t2-store");
    assert.equal(execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" }), "");
    assert.equal(execFileSync("git", ["-C", repo, "branch", "--show-current"],
      { encoding: "utf8" }).trim(), "main");
    assert.equal(execFileSync("git", ["-C", repo, "rev-parse", "origin/main"],
      { encoding: "utf8" }).trim(), sha);
    const nightly = await runT2Evals({ repo, pluginSha: sha, runRoot: join(root, "t2-nightly"),
      outputDir: store, claudeExecutable: "fixture-claude",
      codexExecutable: "fixture-codex", uvExecutable: "fixture-uv",
      ghExecutable: "fixture-gh", statefulRunner: new FakeStatefulRunner() }, t2Commands);
    assert.equal(nightly.skipped, false);
    assert.equal(t2Commands.calls.filter((call) => call.args.includes("--eval-dir")).length, 1);
    assert.equal(t2Commands.calls.filter((call) => call.command.includes("fixture-uv")).length, 1);
    const acceptedHash = resolveLatestEvalBaseline(store).artifact.resultHash;
    assert.equal(nightly.result.costs?.claude?.agentUsd, 0.1);
    assert.equal(nightly.result.costs?.claude?.judgeUsd, 0.02);
    assert.equal(nightly.result.models.codex, EVAL_POLICY.codexModel);
    const flakyStateful = new FakeStatefulRunner(true);
    const retryCommands = new FakeCommands();
    const retryNightly = await runT2Evals({ repo, pluginSha: sha,
      runRoot: join(root, "t2-stateful-retry"), outputDir: join(root, "t2-retry-store"),
      claudeExecutable: "fixture-claude", codexExecutable: "fixture-codex",
      uvExecutable: "fixture-uv", ghExecutable: "fixture-gh",
      statefulRunner: flakyStateful }, retryCommands);
    assert.equal(retryNightly.result.cases.find((item) =>
      item.id === "upgrade-resume-unchanged-definition")?.outcomes.claude?.passes, 1);
    assert.equal(flakyStateful.calls.length, 2);
    assert.deepEqual(flakyStateful.calls[1]?.runtimes, ["claude"]);
    assert.deepEqual(flakyStateful.calls[1]?.cases.map((item) => item.id),
      ["upgrade-resume-unchanged-definition"]);
    assert.equal(retryCommands.calls.filter((call) => call.args.includes("--eval-dir")).length, 1);

    const legacyStore = join(root, "t2-legacy-store");
    mkdirSync(legacyStore);
    publishEvalBaseline(legacyStore, withJudgeModel(nightly.result, "claude-haiku-4-5"));
    const lineageCommands = new FakeCommands();
    const notices: unknown[] = [];
    const lineage = await runT2Evals({ repo, pluginSha: sha,
      runRoot: join(root, "t2-new-judge-lineage"), outputDir: legacyStore,
      claudeExecutable: "fixture-claude", codexExecutable: "fixture-codex",
      uvExecutable: "fixture-uv", ghExecutable: "fixture-gh",
      statefulRunner: new FakeStatefulRunner() }, lineageCommands,
    { report: async (notice) => { notices.push(notice); } });
    assert.equal(lineage.skipped, false);
    assert.equal(lineage.lineageReset, true);
    assert.match(lineage.lineageReason ?? "", /model-policy-changed:/);
    assert.match(lineage.lineageReason ?? "",
      /claudeJudge=claude-haiku-4-5\/claude-opus-5-5/);
    assert.deepEqual(notices, []);
    assert.equal(lineage.regressionReportFile, null);
    assert.equal(resolveLatestEvalBaseline(legacyStore).index.history.length, 1);
    const lineageClaude = lineageCommands.calls.find((call) => call.args.includes("--judge-model"));
    assert.equal(lineageClaude?.args[lineageClaude.args.indexOf("--judge-model") + 1],
      "claude-opus-5-5");
    const oldCodexStore = join(root, "t2-old-codex-model-store");
    mkdirSync(oldCodexStore);
    publishEvalBaseline(oldCodexStore, withCodexModel(nightly.result, "previous-codex-model"));
    const modelNotices: unknown[] = [];
    const modelLineage = await runT2Evals({ repo, pluginSha: sha,
      runRoot: join(root, "t2-new-codex-model-lineage"), outputDir: oldCodexStore,
      claudeExecutable: "fixture-claude", codexExecutable: "fixture-codex",
      uvExecutable: "fixture-uv", ghExecutable: "fixture-gh",
      statefulRunner: new FakeStatefulRunner() }, new FakeCommands(),
    { report: async (notice) => { modelNotices.push(notice); } });
    assert.equal(modelLineage.lineageReset, true);
    assert.match(modelLineage.lineageReason ?? "",
      new RegExp(`codex=previous-codex-model/${EVAL_POLICY.codexModel.replaceAll(".", "\\.")}`));
    assert.equal(modelLineage.result.models.codex, EVAL_POLICY.codexModel);
    assert.equal(modelLineage.result.historyResultHashes.length, 0);
    assert.equal(modelLineage.regressionReportFile, null);
    assert.deepEqual(modelNotices, []);
    const pendingFile = join(store, `eval-t2-regression-${sha.slice(0, 12)}.json`);
    const pendingNotice: NightlyRegressionNotice = { baselineSha: sha, currentSha: sha,
      cases: [{ runtime: "claude", case: CASE }], mergedPullRequests: [], directCommits: [],
      expiredQuarantine: [], quarantineOwner: "vibe-maintainers",
      resultsArtifact: "fixture-result.json" };
    writeFileSync(pendingFile, `${JSON.stringify({ schemaVersion: 1, delivery: "pending",
      deliveredAt: null, notice: pendingNotice })}\n`);
    const skippedCommands = new FakeCommands();
    let failedDeliveryAttempts = 0;
    const skipped = await runT2Evals({ repo, pluginSha: sha, runRoot: join(root, "t2-skipped"),
      outputDir: store, claudeExecutable: "fixture-claude",
      codexExecutable: "fixture-codex", uvExecutable: "fixture-uv",
      ghExecutable: "fixture-gh" }, skippedCommands, { report: async () => {
        failedDeliveryAttempts += 1;
        throw new Error("fixture-slack-unavailable");
      } });
    assert.equal(skipped.skipped, true);
    assert.equal(skippedCommands.calls.length, 0);
    assert.equal(failedDeliveryAttempts, 1);
    assert.equal(JSON.parse(readFileSync(pendingFile, "utf8")).delivery, "attempting");
    assert.equal(resolveLatestEvalBaseline(store).artifact.resultHash, acceptedHash);

    const driftStore = join(root, "t2-drift-store");
    await assert.rejects(() => runT2Evals({ repo, pluginSha: sha,
      runRoot: join(root, "t2-drift"), outputDir: driftStore,
      claudeExecutable: "fixture-claude", codexExecutable: "fixture-codex",
      uvExecutable: "fixture-uv", ghExecutable: "fixture-gh",
      statefulRunner: new FakeStatefulRunner() }, new DriftingCommands(repo)),
    /benchmark-plugin-checkout-dirty|eval-t2-main-snapshot-invalid/);
    assert.equal(existsSync(join(driftStore, "eval-t2-latest.json")), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/**
 * Driver exports that the base driver of the today-code proof lacks. That proof
 * runs this file against the base eval-driver.ts; a static import of these names
 * would stop the whole file loading there, so these tests load them on use.
 */
async function laterDriverExports() {
  return await import("./eval-driver.ts");
}

// The Claude eval process names its sandbox e-<id> on macOS and claude-eval-<id> elsewhere.
const SANDBOX_PREFIX = process.platform === "darwin" ? "e-" : "claude-eval-";
const OTHER_PLATFORM_SANDBOX_PREFIX = process.platform === "darwin" ? "claude-eval-" : "e-";

/** One line of the Claude eval process's real kept-sandbox notice. */
function keptSandboxNotice(root: string): string {
  return `\u26A0 kept ${root}: home/ and tmp/ in it were written by the plugin under test and are ` +
    `sealed in ${root}/sealed (mode 000; the kept directory is read-only) \u2014 open them with ` +
    `\`chmod 700 ${root} ${root}/sealed\` to inspect, and do not run git (or anything that loads ` +
    "configuration from its working directory) anywhere inside the kept directory";
}

/** Build a kept sandbox the way the Claude eval process leaves one: read-only, with a sealed tree. */
function sealKeptSandbox(root: string, reply = "fixture final reply"): void {
  mkdirSync(join(root, "out"), { recursive: true });
  writeFileSync(join(root, "out", "trace.jsonl"),
    `${JSON.stringify({ type: "result", result: reply })}\n`);
  mkdirSync(join(root, "sealed", "home"), { recursive: true });
  writeFileSync(join(root, "sealed", "home", "written-by-plugin"), "fixture\n");
  chmodSync(join(root, "sealed"), 0o000);
  chmodSync(root, 0o500);
}

/** Remove a test root whose kept-parent folder may still hold read-only sandboxes. */
function removeKeptSandboxFixture(root: string): void {
  const parent = join(root, "kept-parent");
  if (existsSync(parent)) chmodSync(parent, 0o700);
  if (existsSync(join(root, "outside-target"))) chmodSync(join(root, "outside-target"), 0o700);
  const entries = existsSync(parent) ? readdirSync(parent, { withFileTypes: true }) : [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    chmodSync(join(parent, entry.name), 0o700);
    if (existsSync(join(parent, entry.name, "sealed"))) {
      chmodSync(join(parent, entry.name, "sealed"), 0o700);
    }
  }
  rmSync(root, { recursive: true, force: true });
}

type KeptSandboxMode = "reported" | "unreported" | "older" | "symlink" | "mid-line" |
  "other-platform-name" | "link-to-outside" | "cannot-remove" | "under-run-temp";

/** A Claude eval process that keeps its sandboxes outside the TMPDIR it was given. */
class KeptSandboxCommands extends FakeCommands {
  override readonly providesClaudeTraceArtifacts = true;
  readonly sandboxes: string[] = [];
  passedTmpdir: string | null = null;
  unreportedSandbox: string | null = null;
  private readonly parent: string;
  private readonly mode: KeptSandboxMode;
  private readonly olderSandbox: string | null;
  constructor(parent: string, mode: KeptSandboxMode, olderSandbox: string | null = null) {
    super();
    this.parent = parent;
    this.mode = mode;
    this.olderSandbox = olderSandbox;
  }
  override async run(command: string, args: string[], cwd?: string, options?: {
    deadline: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv;
  }): Promise<{ status: number; stdout: string; stderr: string }> {
    const result = await super.run(command, args, cwd, options);
    if (!command.includes("claude") || !args.includes("--json")) return result;
    this.passedTmpdir = options?.env?.TMPDIR ?? null;
    const resultFile = args[args.indexOf("--json") + 1]!;
    const native = JSON.parse(readFileSync(resultFile, "utf8")) as {
      cases: Array<{ arms: { with: Array<{ tracePath: string }> } }>;
    };
    const notices: string[] = [];
    for (const item of native.cases) {
      let root: string;
      if (this.mode === "older") {
        root = this.olderSandbox!;
      } else if (this.mode === "symlink") {
        const target = mkdtempSync(join(this.parent, "target-"));
        sealKeptSandbox(target);
        root = join(this.parent, `${SANDBOX_PREFIX}linked`);
        symlinkSync(target, root);
      } else if (this.mode === "link-to-outside") {
        const outside = join(dirname(this.parent), "outside-target");
        mkdirSync(outside);
        writeFileSync(join(outside, "keep"), "outside content\n");
        chmodSync(join(outside, "keep"), 0o400);
        chmodSync(outside, 0o500);
        root = mkdtempSync(join(this.parent, SANDBOX_PREFIX));
        mkdirSync(join(root, "out"));
        symlinkSync(outside, join(root, "out", "escape"));
        sealKeptSandbox(root);
      } else {
        const parent = this.mode === "under-run-temp" ? this.passedTmpdir! : this.parent;
        root = mkdtempSync(join(parent, this.mode === "other-platform-name"
          ? OTHER_PLATFORM_SANDBOX_PREFIX : SANDBOX_PREFIX));
        sealKeptSandbox(root);
        // A parent that refuses changes keeps even a proven sandbox in place.
        if (this.mode === "cannot-remove") chmodSync(this.parent, 0o500);
      }
      this.sandboxes.push(root);
      if (this.mode === "under-run-temp") {
        this.unreportedSandbox = mkdtempSync(join(this.passedTmpdir!, SANDBOX_PREFIX));
        sealKeptSandbox(this.unreportedSandbox, "fixture unreported reply");
      }
      item.arms.with[0]!.tracePath = join(this.unreportedSandbox ?? root, "out", "trace.jsonl");
      if (this.mode === "mid-line") notices.push(`note: ${keptSandboxNotice(root)}`);
      else if (this.mode !== "unreported") notices.push(keptSandboxNotice(root));
    }
    writeFileSync(resultFile, JSON.stringify(native));
    return { ...result, stderr: notices.map((line) => `${line}\n`).join("") };
  }
}

async function runWithKeptSandboxes(root: string, mode: KeptSandboxMode,
  olderSandbox: string | null = null) {
  const sha = execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const parent = join(root, "kept-parent");
  if (!existsSync(parent)) mkdirSync(parent);
  const commands = new KeptSandboxCommands(parent, mode, olderSandbox);
  const runRoot = join(root, "run");
  const output = await runLocalEvals({ repo: REPO_ROOT, pluginSha: sha, runRoot,
    outputDir: join(root, "results"), claudeExecutable: "fixture-claude",
    codexExecutable: "fixture-codex", uvExecutable: "fixture-uv", snapshotMode: "worktree",
    selectedCases: [CASE], runtimes: ["claude", "codex"] }, commands);
  return { output, commands, runRoot,
    claude: output.result.runtimes.find((item) => item.runtime === "claude")! };
}

test("ISS-14142 AC-1 AC-2 AC-3 a kept sandbox the Claude process reported outside TMPDIR is accepted, then removed", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-kept-reported-")));
  try {
    const { output, commands, runRoot, claude } = await runWithKeptSandboxes(root, "reported");
    assert.equal(commands.sandboxes.length, 1);
    const sandbox = commands.sandboxes[0]!;
    assert.equal(commands.passedTmpdir, join(runRoot, "claude-temp"));
    assert.equal(sandbox.startsWith(`${commands.passedTmpdir}/`), false,
      "the real layout keeps the sandbox outside the TMPDIR the driver passed");
    assert.equal(claude.invalidReason, null);
    assert.ok(claude.result, "the Claude runtime result is accepted");
    assert.equal(readFileSync(join(runRoot, "claude", codexCaseId(CASE), "reply.txt"), "utf8"),
      "fixture final reply\n");
    assert.equal(existsSync(sandbox), false, "the proven kept sandbox is removed");
    assert.deepEqual(output.claudeKeptFolders, { reported: 1, removed: 1, remaining: [] });
    assert.equal(existsSync(join(runRoot, "claude-temp")), false);
  } finally { removeKeptSandboxFixture(root); }
});

test("a sealed Claude sandbox under the run temp folder is restored before cleanup", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-kept-run-temp-")));
  const temp = join(root, "run", "claude-temp");
  try {
    const { output, commands, runRoot, claude } = await runWithKeptSandboxes(root, "under-run-temp");
    assert.equal(dirname(commands.sandboxes[0]!), temp);
    assert.ok(commands.unreportedSandbox);
    assert.equal(dirname(commands.unreportedSandbox), temp);
    assert.equal(claude.invalidReason, null);
    assert.equal(claude.result?.cases.length, 1);
    assert.equal(readFileSync(join(runRoot, "claude", codexCaseId(CASE), "reply.txt"), "utf8"),
      "fixture unreported reply\n");
    assert.deepEqual(output.claudeKeptFolders, { reported: 1, removed: 1, remaining: [] });
    assert.equal(existsSync(commands.sandboxes[0]!), false);
    assert.equal(existsSync(commands.unreportedSandbox), false);
    assert.equal(existsSync(temp), false);
  } finally {
    if (existsSync(temp)) {
      for (const entry of readdirSync(temp)) {
        const sandbox = join(temp, entry);
        chmodSync(sandbox, 0o700);
        if (existsSync(join(sandbox, "sealed"))) chmodSync(join(sandbox, "sealed"), 0o700);
      }
    }
    removeKeptSandboxFixture(root);
  }
});

test("ISS-14142 AC-1 AC-3 a sandbox the Claude process did not report is refused and left in place", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-kept-unreported-")));
  try {
    const { output, commands, runRoot, claude } = await runWithKeptSandboxes(root, "unreported");
    const sandbox = commands.sandboxes[0]!;
    assert.equal(claude.invalidReason, "eval-claude-reply-trace-path-invalid");
    assert.equal(claude.result, null);
    assert.equal(existsSync(join(runRoot, "claude", codexCaseId(CASE), "reply.txt")), false);
    assert.equal(statSync(sandbox).isDirectory(), true, "an unreported folder is never removed");
    assert.deepEqual(output.claudeKeptFolders, { reported: 0, removed: 0, remaining: [] });
  } finally { removeKeptSandboxFixture(root); }
});

test("ISS-14142 AC-1 AC-3 a kept notice that does not start its line reports nothing", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-kept-mid-line-")));
  try {
    const { output, commands, claude } = await runWithKeptSandboxes(root, "mid-line");
    assert.equal(claude.invalidReason, "eval-claude-reply-trace-path-invalid");
    assert.equal(statSync(commands.sandboxes[0]!).isDirectory(), true);
    assert.deepEqual(output.claudeKeptFolders, { reported: 0, removed: 0, remaining: [] });
  } finally { removeKeptSandboxFixture(root); }
});

test("ISS-14142 AC-1 AC-3 a reported sandbox older than the run is refused, kept and never named", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-kept-older-")));
  try {
    mkdirSync(join(root, "kept-parent"));
    const older = mkdtempSync(join(root, "kept-parent", SANDBOX_PREFIX));
    sealKeptSandbox(older);
    // The run's own temp folder must be measurably newer than this sandbox.
    await new Promise((resolve) => setTimeout(resolve, 250));
    const { output, claude } = await runWithKeptSandboxes(root, "older", older);
    assert.equal(claude.invalidReason, "eval-claude-reply-trace-path-invalid");
    assert.equal(statSync(older).isDirectory(), true, "a folder from before the run is never removed");
    assert.equal(statSync(older).mode & 0o777, 0o500, "an unproven folder keeps its modes");
    assert.deepEqual(output.claudeKeptFolders, { reported: 1, removed: 0, remaining: [] });
    const { keptSandboxLogLines } = await laterDriverExports();
    assert.deepEqual(keptSandboxLogLines(output.claudeKeptFolders),
      ["VIBE_NIGHTLY_KEPT_SANDBOXES runtime=claude reported=1 removed=0 remaining=0"],
      "a folder the run cannot prove is counted as reported and its path is not printed");
  } finally { removeKeptSandboxFixture(root); }
});

test("ISS-14142 AC-1 AC-3 a reported symlink to a sandbox is refused and neither link nor target is removed", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-kept-symlink-")));
  try {
    const { output, commands, claude } = await runWithKeptSandboxes(root, "symlink");
    const link = commands.sandboxes[0]!;
    const target = realpathSync(link);
    assert.notEqual(target, link);
    assert.equal(claude.invalidReason, "eval-claude-reply-trace-path-invalid");
    assert.equal(statSync(target).mode & 0o777, 0o500, "the link's target keeps its modes");
    assert.equal(existsSync(join(target, "out", "trace.jsonl")), true);
    assert.equal(realpathSync(link), target, "the link itself is left in place");
    assert.deepEqual(output.claudeKeptFolders, { reported: 1, removed: 0, remaining: [] });
  } finally { removeKeptSandboxFixture(root); }
});

test("ISS-14142 AC-1 AC-3 a sandbox named for the other platform is refused and left in place", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-kept-other-name-")));
  try {
    const { output, commands, claude } = await runWithKeptSandboxes(root, "other-platform-name");
    assert.equal(claude.invalidReason, "eval-claude-reply-trace-path-invalid");
    assert.equal(statSync(commands.sandboxes[0]!).mode & 0o777, 0o500);
    assert.deepEqual(output.claudeKeptFolders, { reported: 1, removed: 0, remaining: [] });
  } finally { removeKeptSandboxFixture(root); }
});

test("ISS-14142 AC-1 the sandbox name is e-<id> on macOS and claude-eval-<id> elsewhere", async () => {
  const { isClaudeSandboxName } = await laterDriverExports();
  assert.equal(isClaudeSandboxName("e-2NfSlf", "darwin"), true);
  assert.equal(isClaudeSandboxName("claude-eval-2NfSlf", "darwin"), false);
  assert.equal(isClaudeSandboxName("claude-eval-2NfSlf", "linux"), true);
  assert.equal(isClaudeSandboxName("e-2NfSlf", "linux"), false);
  for (const platform of ["darwin", "linux"] as const) {
    const prefix = platform === "darwin" ? "e-" : "claude-eval-";
    for (const id of ["2NfSl", "2NfSlf7", "2Nf_lf", "2Nf-lf", "", "2NfSlf/x"]) {
      assert.equal(isClaudeSandboxName(`${prefix}${id}`, platform), false, `${platform} ${id}`);
    }
    assert.equal(isClaudeSandboxName(`x${prefix}2NfSlf`, platform), false);
  }
});

test("ISS-14142 AC-3 removal does not follow a link inside a proven sandbox that points outside it", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-kept-link-outside-")));
  try {
    const { output, commands, claude } = await runWithKeptSandboxes(root, "link-to-outside");
    const outside = join(root, "outside-target");
    assert.equal(claude.invalidReason, null);
    assert.equal(existsSync(commands.sandboxes[0]!), false, "the proven sandbox and its link are removed");
    assert.deepEqual(output.claudeKeptFolders, { reported: 1, removed: 1, remaining: [] });
    assert.equal(statSync(outside).mode & 0o777, 0o500, "the link's target keeps its mode");
    assert.equal(statSync(join(outside, "keep")).mode & 0o777, 0o400);
    assert.equal(readFileSync(join(outside, "keep"), "utf8"), "outside content\n");
  } finally { removeKeptSandboxFixture(root); }
});

test("ISS-14142 AC-3 a proven sandbox that cannot be removed is counted and named as remaining", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-kept-cannot-remove-")));
  try {
    const { output, commands, claude } = await runWithKeptSandboxes(root, "cannot-remove");
    const sandbox = commands.sandboxes[0]!;
    assert.equal(claude.invalidReason, null);
    assert.equal(statSync(sandbox).isDirectory(), true);
    assert.deepEqual(output.claudeKeptFolders, { reported: 1, removed: 0, remaining: [sandbox] });
    const { keptSandboxLogLines } = await laterDriverExports();
    assert.deepEqual(keptSandboxLogLines(output.claudeKeptFolders), [
      "VIBE_NIGHTLY_KEPT_SANDBOXES runtime=claude reported=1 removed=0 remaining=1",
      `VIBE_NIGHTLY_KEPT_SANDBOX_REMAINING path=${sandbox}`,
    ]);
    assert.deepEqual(keptSandboxLogLines({ reported: 121, removed: 121, remaining: [] }),
      ["VIBE_NIGHTLY_KEPT_SANDBOXES runtime=claude reported=121 removed=121 remaining=0"]);
  } finally { removeKeptSandboxFixture(root); }
});

test("ISS-14142 AC-1 a kept sandbox trace is read only at its exact path under a proven folder", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-kept-exact-")));
  const reply = { type: "result", result: "kept reply" };
  const item = (name: string, tracePath: string) => ({ name, arms: { with: [{ tracePath }] } });
  const write = (file: string): string => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(reply)}\n`);
    return file;
  };
  try {
    const runTemp = join(root, "claude-temp");
    mkdirSync(runTemp);
    const kept = join(root, "elsewhere", "e-kept");
    const exact = write(join(kept, "out", "trace.jsonl"));
    for (const name of ["accepted", "unlisted", "nested", "sibling", "linked"]) {
      mkdirSync(join(root, name));
    }
    preserveClaudeReplies({ cases: [item("pm-missing-tests-host-adapters", exact)] },
      join(root, "accepted"), ["pm-missing-tests-host-adapters"], runTemp, [kept]);
    assert.equal(readFileSync(join(root, "accepted",
      "product-manager-missing-tests-host-adapters", "reply.txt"), "utf8"), "kept reply\n");

    assert.throws(() => preserveClaudeReplies({
      cases: [item("pm-missing-tests-host-adapters", exact)],
    }, join(root, "unlisted"), ["pm-missing-tests-host-adapters"], runTemp, []),
    /^Error: eval-claude-reply-trace-path-invalid$/);

    const nested = write(join(kept, "extra", "out", "trace.jsonl"));
    assert.throws(() => preserveClaudeReplies({
      cases: [item("pm-missing-tests-host-adapters", nested)],
    }, join(root, "nested"), ["pm-missing-tests-host-adapters"], runTemp, [kept]),
    /^Error: eval-claude-reply-trace-path-invalid$/);

    const sibling = write(join(root, "elsewhere", "e-kept-other", "out", "trace.jsonl"));
    assert.throws(() => preserveClaudeReplies({
      cases: [item("pm-missing-tests-host-adapters", sibling)],
    }, join(root, "sibling"), ["pm-missing-tests-host-adapters"], runTemp, [kept]),
    /^Error: eval-claude-reply-trace-path-invalid$/);

    const linkedRoot = join(root, "elsewhere", "e-linked");
    mkdirSync(join(linkedRoot, "out"), { recursive: true });
    symlinkSync(exact, join(linkedRoot, "out", "trace.jsonl"));
    assert.throws(() => preserveClaudeReplies({
      cases: [item("pm-missing-tests-host-adapters", join(linkedRoot, "out", "trace.jsonl"))],
    }, join(root, "linked"), ["pm-missing-tests-host-adapters"], runTemp, [linkedRoot]),
    /^Error: eval-claude-reply-trace-path-invalid$/);
    for (const name of ["unlisted", "nested", "sibling", "linked"]) {
      assert.deepEqual(readdirSync(join(root, name)), [], `${name} wrote no reply`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("ISS-14142 AC-4 the baseline reason and the alert name the rejected runtime and its reason", () => {
  const sha = "a".repeat(40);
  const catalog = [{ id: "case-a", skill: "vibe" as const, contentHash: "a".repeat(64) }];
  const complete = comparisonEval(sha, { "case-a": true });
  const rejecting = (runtime: EvalRuntime, invalidReason: string, keepResult = false) =>
    finalizeLocalEval({ pluginSha: sha, createdAt: complete.createdAt, wallMs: complete.wallMs,
      deterministicOnly: false, selectedCases: complete.selectedCases,
      runtimes: complete.runtimes.map((item) => item.runtime !== runtime ? item
        : { runtime, exitCode: 1, result: keepResult ? item.result : null, invalidReason }) });
  const reasonOf = (result: LocalEvalResult): string => {
    try { buildEvalBaseline({ results: [result], catalog, pluginVersion: "1.2.3" }); }
    catch (error) { return error instanceof Error ? error.message : String(error); }
    return "no error";
  };
  assert.equal(reasonOf(complete), "no error");
  assert.equal(reasonOf(rejecting("claude", "eval-claude-reply-trace-path-invalid")),
    "eval-baseline-runtime-incomplete:claude:eval-claude-reply-trace-path-invalid");
  assert.equal(reasonOf(rejecting("codex", "eval-codex-artifact-invalid")),
    "eval-baseline-runtime-incomplete:codex:eval-codex-artifact-invalid");
  assert.equal(reasonOf(rejecting("claude", "eval-stateful-infrastructure:AUTH_UNAVAILABLE:case-a", true)),
    "eval-baseline-runtime-incomplete:claude:eval-stateful-infrastructure:auth-unavailable:case-a",
    "a stateful infrastructure reason is folded to one forwardable token, code included");
  assert.equal(reasonOf(rejecting("claude", "eval-claude-x\nReason: injected <!here>")),
    "eval-baseline-runtime-incomplete:claude",
    "a reason with any other character is left out, the runtime stays");
  const forwarded = /(?:eval|benchmark)-[a-z0-9:-]+/.exec(
    `Error: ${reasonOf(rejecting("claude", "eval-claude-reply-trace-path-invalid"))}\n    at stack`)?.[0];
  assert.equal(forwarded, "eval-baseline-runtime-incomplete:claude:eval-claude-reply-trace-path-invalid");
  assert.equal(formatNightlyInfrastructureMessage({ reason: forwarded!,
    occurredAt: "2026-11-13T00:00:00Z" }), [
    ":warning: Vibe nightly infrastructure failure",
    "Reason: eval-baseline-runtime-incomplete:claude:eval-claude-reply-trace-path-invalid",
    "Occurred at: 2026-11-13T00:00:00Z",
    "Inspect the nightly machine log before the next run.",
  ].join("\n"));
});

/** The Codex launch is rejected only after the Claude process has returned. */
class CodexRejectedAfterClaudeCommands extends KeptSandboxCommands {
  private releaseCodex: () => void = () => {};
  private readonly claudeReturned = new Promise<void>((resolve) => { this.releaseCodex = resolve; });
  constructor(parent: string) { super(parent, "reported"); }
  override async run(command: string, args: string[], cwd?: string, options?: {
    deadline: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv;
  }): Promise<{ status: number; stdout: string; stderr: string }> {
    if (args.length === 1 && args[0] === "--version") return await super.run(command, args, cwd, options);
    if (command.includes("claude")) {
      const result = await super.run(command, args, cwd, options);
      this.releaseCodex();
      return result;
    }
    await this.claudeReturned;
    throw new Error("fixture codex launch rejected after claude returned");
  }
}

test("ISS-14142 AC-3 kept sandboxes of a finished Claude process are removed and counted when the Codex launch is rejected", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-kept-codex-rejected-")));
  try {
    const sha = execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    mkdirSync(join(root, "kept-parent"));
    const commands = new CodexRejectedAfterClaudeCommands(join(root, "kept-parent"));
    const kept: Array<{ reported: number; removed: number; remaining: string[] }> = [];
    await assert.rejects(() => runLocalEvals({ repo: REPO_ROOT, pluginSha: sha,
      runRoot: join(root, "run"), outputDir: join(root, "results"),
      claudeExecutable: "fixture-claude", codexExecutable: "fixture-codex",
      uvExecutable: "fixture-uv", snapshotMode: "worktree", selectedCases: [CASE],
      runtimes: ["claude", "codex"],
      onClaudeKeptFolders: (item) => { kept.push(item); } }, commands),
    /fixture codex launch rejected after claude returned/);
    assert.equal(commands.sandboxes.length, 1, "the Claude process returned and kept one sandbox");
    assert.equal(existsSync(commands.sandboxes[0]!), false, "its proven sandbox is still removed");
    assert.deepEqual(kept, [{ reported: 1, removed: 1, remaining: [] }]);
  } finally { removeKeptSandboxFixture(root); }
});

/** The first Claude eval fails its case, so the nightly runs one Claude retry; each keeps one sandbox. */
class FailFirstClaudeKeptCommands extends KeptSandboxCommands {
  private claudeEvals = 0;
  constructor(parent: string) { super(parent, "reported"); }
  override async run(command: string, args: string[], cwd?: string, options?: {
    deadline: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv;
  }): Promise<{ status: number; stdout: string; stderr: string }> {
    const result = await super.run(command, args, cwd, options);
    if (!command.includes("claude") || !args.includes("--json")) return result;
    this.claudeEvals += 1;
    if (this.claudeEvals !== 1) return result;
    const resultFile = args[args.indexOf("--json") + 1]!;
    const native = JSON.parse(readFileSync(resultFile, "utf8")) as {
      cases: Array<{ arms: { with: Array<{ passed: boolean; graders: Array<{ passed: boolean }> }> } }>;
      aggregates: { casesPassed: number };
    };
    for (const item of native.cases) {
      item.arms.with[0]!.passed = false;
      item.arms.with[0]!.graders[0]!.passed = false;
    }
    native.aggregates.casesPassed = 0;
    writeFileSync(resultFile, JSON.stringify(native));
    return { ...result, status: 1 };
  }
}

test("ISS-14142 AC-3 the nightly prints the kept sandbox lines once, summed across its runs", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-kept-nightly-")));
  try {
    const { repo, sha } = createEvalFixtureRepo(root);
    mkdirSync(join(root, "kept-parent"));
    const commands = new FailFirstClaudeKeptCommands(join(root, "kept-parent"));
    const written: string[] = [];
    const nightly = await runT2Evals({ repo, pluginSha: sha, runRoot: join(root, "t2"),
      outputDir: join(root, "store"), claudeExecutable: "fixture-claude",
      codexExecutable: "fixture-codex", uvExecutable: "fixture-uv", ghExecutable: "fixture-gh",
      statefulRunner: new FakeStatefulRunner() }, commands, { report: async () => {} },
    (text) => { written.push(text); });
    assert.equal(commands.calls.filter((call) => call.args.includes("--eval-dir")).length, 2,
      "the failed case ran once more, so two Claude evals each kept a sandbox");
    assert.equal(commands.sandboxes.length, 2);
    assert.deepEqual(commands.sandboxes.map((sandbox) => existsSync(sandbox)), [false, false]);
    assert.deepEqual(written,
      ["VIBE_NIGHTLY_KEPT_SANDBOXES runtime=claude reported=2 removed=2 remaining=0\n"]);
    assert.deepEqual(nightly.claudeKeptFolders, { reported: 2, removed: 2, remaining: [] });
  } finally { removeKeptSandboxFixture(root); }
});

test("ISS-14142 AC-3 a failed nightly child still gets its kept sandbox lines into the log and keeps its reason", async () => {
  const kept = "VIBE_NIGHTLY_KEPT_SANDBOXES runtime=claude reported=2 removed=1 remaining=1";
  const remaining = "VIBE_NIGHTLY_KEPT_SANDBOX_REMAINING path=/tmp/claude-eval-abc123";
  const reason = "eval-baseline-runtime-incomplete:claude:eval-claude-reply-trace-path-invalid";
  const child = (exitCode: number) => [
    `process.stdout.write(${JSON.stringify(`${kept}\n${remaining}\nanother stdout line\n/store/eval-t2.json\n`)});`,
    `process.stderr.write(${JSON.stringify(`Error: ${reason}\n`)});`,
    `process.exitCode = ${exitCode};`,
  ].join("\n");
  const forwarded: string[] = [];
  const commands = new SystemNightlyCommands((text) => { forwarded.push(text); });
  await assert.rejects(() => commands.node(["-e", child(1)]),
    (error: unknown) => error instanceof Error && error.message === reason);
  assert.deepEqual(forwarded, [`${kept}\n`, `${remaining}\n`],
    "only the kept sandbox lines are forwarded, each once, unchanged");
  forwarded.length = 0;
  assert.equal(await commands.node(["-e", child(0)]),
    `${kept}\n${remaining}\nanother stdout line\n/store/eval-t2.json`);
  assert.deepEqual(forwarded, [],
    "a child that succeeded returns its output whole; nothing is printed a second time");
});

test("ISS-14142 AC-4 a stateful infrastructure rejection reaches the alert with its code", async () => {
  const sha = "a".repeat(40);
  const catalog = [{ id: "case-a", skill: "vibe" as const, contentHash: "a".repeat(64) }];
  const complete = comparisonEval(sha, { "case-a": true });
  const rejected = finalizeLocalEval({ pluginSha: sha, createdAt: complete.createdAt,
    wallMs: complete.wallMs, deterministicOnly: false, selectedCases: complete.selectedCases,
    runtimes: complete.runtimes.map((item) => item.runtime !== "claude" ? item
      : { ...item, exitCode: 1, invalidReason: "eval-stateful-infrastructure:TIMEOUT:case-a" }) });
  let message = "no error";
  try { buildEvalBaseline({ results: [rejected], catalog, pluginVersion: "1.2.3" }); }
  catch (error) { message = error instanceof Error ? error.message : String(error); }
  // The scheduler reads the reason from a failed child's stderr through its real forwarder.
  const child = [`process.stderr.write(${JSON.stringify(`Error: ${message}\n    at stack\n`)});`,
    "process.exitCode = 1;"].join("\n");
  let forwarded = "";
  await assert.rejects(() => new SystemNightlyCommands(() => {}).node(["-e", child]),
    (error: unknown) => { forwarded = error instanceof Error ? error.message : ""; return true; });
  assert.equal(forwarded,
    "eval-baseline-runtime-incomplete:claude:eval-stateful-infrastructure:timeout:case-a");
  assert.match(formatNightlyInfrastructureMessage({ reason: forwarded,
    occurredAt: "2026-11-13T00:00:00Z" }),
  /^Reason: eval-baseline-runtime-incomplete:claude:eval-stateful-infrastructure:timeout:case-a$/m);
});

test("ISS-14142 AC-3 a nightly whose publish step fails still logs its kept sandbox lines once", async () => {
  const kept = "VIBE_NIGHTLY_KEPT_SANDBOXES runtime=claude reported=2 removed=1 remaining=1";
  const remaining = "VIBE_NIGHTLY_KEPT_SANDBOX_REMAINING path=/tmp/claude-eval-abc123";
  const output = `VIBE_NIGHTLY_CASE_UNAVAILABLE runtime=codex case=c reason=r\n${kept}\n${remaining}\n` +
    "/store/eval-t2-1.2.3-aaaaaaaaaaaa-bbbbbbbbbbbb.json";
  const args = ["/repo", "/runs", "/store", "/claude", "/codex", "/uv", "/gh"];
  const written: string[] = [];
  const published: string[] = [];
  await assert.rejects(() => finishNightly(output, args, "2026-11-13T00:00:00Z",
    async (received) => { published.push(received); throw new Error("eval-publish-gh-failed"); },
    (text) => { written.push(text); }),
  (error: unknown) => error instanceof Error && error.message === "eval-publish-gh-failed");
  assert.deepEqual(published, [output], "the publish step reads the child's output unchanged");
  assert.deepEqual(written, [`${kept}\n`, `${remaining}\n`]);

  written.length = 0;
  await finishNightly(output, args, "2026-11-13T00:00:00Z", async () => "VIBE_NIGHTLY_PUBLISH_NONE",
    (text) => { written.push(text); });
  assert.deepEqual(written, [`${kept}\n`, `${remaining}\n`,
    "VIBE_NIGHTLY_PUBLISH_NONE\nVIBE_NIGHTLY_CASE_UNAVAILABLE runtime=codex case=c reason=r\n" +
      "/store/eval-t2-1.2.3-aaaaaaaaaaaa-bbbbbbbbbbbb.json\n"],
  "on success each kept line is printed once and the rest of the output follows the publication");
});

/**
 * Both runtimes fail their first eval, so both retry. The Codex retry is
 * rejected while the Claude retry is still running.
 *
 * Between the Codex retry's rejection and a driver that stops waiting
 * printing its count, the driver does only synchronous work and promise
 * steps, so one turn of the event loop (setImmediate) is enough for such a
 * driver to have printed. No fixed sleep is needed in either direction.
 */
function nextEventLoopTurn(): Promise<void> {
  return new Promise((resolve) => { setImmediate(resolve); });
}

class SiblingRetryRejectedCommands extends FailFirstClaudeKeptCommands {
  private claudeEvalCalls = 0;
  private codexEvalCalls = 0;
  private codexRetryRejected: () => void = () => {};
  private readonly codexRejected = new Promise<void>((resolve) => { this.codexRetryRejected = resolve; });
  private claudeRetryEnded: () => void = () => {};
  readonly claudeRetryDone = new Promise<void>((resolve) => { this.claudeRetryEnded = resolve; });
  override async run(command: string, args: string[], cwd?: string, options?: {
    deadline: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv;
  }): Promise<{ status: number; stdout: string; stderr: string }> {
    const isEval = !(args.length === 1 && args[0] === "--version");
    if (isEval && command.includes("claude")) {
      const call = ++this.claudeEvalCalls;
      if (call !== 2) return await super.run(command, args, cwd, options);
      await this.codexRejected;
      await nextEventLoopTurn();
      try { return await super.run(command, args, cwd, options); }
      finally { this.claudeRetryEnded(); }
    }
    if (isEval && command.endsWith("fixture-uv")) {
      const call = ++this.codexEvalCalls;
      if (call === 2) {
        this.codexRetryRejected();
        throw new Error("fixture codex retry rejected");
      }
      const result = await super.run(command, args, cwd, options);
      const resultsFile = join(args[args.indexOf("--output") + 1]!, "results.json");
      const native = JSON.parse(readFileSync(resultsFile, "utf8")) as {
        cases: Array<{ passed: boolean; checks: Array<{ passed: boolean }> }>;
      };
      for (const item of native.cases) {
        item.passed = false;
        for (const check of item.checks) check.passed = false;
      }
      writeFileSync(resultsFile, JSON.stringify(native));
      return { ...result, status: 1 };
    }
    return await super.run(command, args, cwd, options);
  }
}

test("ISS-14142 AC-3 a Claude retry still running when its sibling retry is rejected is counted", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-kept-sibling-retry-")));
  const { repo, sha } = createEvalFixtureRepo(root);
  mkdirSync(join(root, "kept-parent"));
  const commands = new SiblingRetryRejectedCommands(join(root, "kept-parent"));
  try {
    const written: string[] = [];
    await assert.rejects(() => runT2Evals({ repo, pluginSha: sha, runRoot: join(root, "t2"),
      outputDir: join(root, "store"), claudeExecutable: "fixture-claude",
      codexExecutable: "fixture-codex", uvExecutable: "fixture-uv", ghExecutable: "fixture-gh",
      statefulRunner: new FakeStatefulRunner() }, commands, { report: async () => {} },
    (text) => { written.push(text); }), /fixture codex retry rejected/);
    assert.equal(commands.sandboxes.length, 2, "the first Claude eval and its retry each kept a sandbox");
    assert.deepEqual(commands.sandboxes.map((sandbox) => existsSync(sandbox)), [false, false]);
    assert.deepEqual(written,
      ["VIBE_NIGHTLY_KEPT_SANDBOXES runtime=claude reported=2 removed=2 remaining=0\n"]);
  } finally {
    // A driver that stops waiting would leave the Claude retry running. Its
    // run ends with synchronous cleanup once the fake Claude process returns.
    await commands.claudeRetryDone;
    await nextEventLoopTurn();
    removeKeptSandboxFixture(root);
  }
});

/** Write one fixture plugin manifest under a plugins folder. */
function writeFixturePlugin(pluginsRoot: string, name: string, version: string, dependencies?: string[]): void {
  mkdirSync(join(pluginsRoot, name, ".claude-plugin"), { recursive: true });
  writeFileSync(join(pluginsRoot, name, ".claude-plugin/plugin.json"),
    JSON.stringify({ name, version, ...(dependencies ? { dependencies } : {}) }));
}

test("ISS-14142 AC-1 staged Claude cases list every plugin vibe depends on, transitively, and the sources stay unchanged", () => {
  const root = mkdtempSync(join(tmpdir(), "vibe-eval-closure-"));
  try {
    const plugins = join(root, "plugins");
    writeFixturePlugin(plugins, "vibe", "1.2.3", ["closedloop-core", "vibe-core"]);
    writeFixturePlugin(plugins, "closedloop-core", "1.5.3");
    writeFixturePlugin(plugins, "vibe-core", "1.0.0", ["chain-a"]);
    writeFixturePlugin(plugins, "chain-a", "1.0.0", ["chain-b"]);
    // chain-b leads back to chain-a and vibe: a cycle the closure must end.
    writeFixturePlugin(plugins, "chain-b", "1.0.0", ["chain-a", "vibe"]);
    const vibeDir = join(plugins, "vibe");
    const listedSource = "---\nruns: 1\nplugins: [\"../..\", \"../../../closedloop-core\"]\nmax_turns: 8\n---\n" +
      "/vibe:vibe\nplugins: [\"body text, not front matter\"]\n";
    const unlistedSource = "---\ntags: []\n---\n/vibe:vibe\n";
    for (const [id, text] of [["case-listed", listedSource], ["case-unlisted", unlistedSource]] as const) {
      mkdirSync(join(vibeDir, "evals", id), { recursive: true });
      writeFileSync(join(vibeDir, "evals", id, "prompt.md"), text);
    }
    assert.equal(stageFocusedClaudeEvalCases(vibeDir, ["case-listed", "case-unlisted"]), "vibe/evals-focused");
    assert.equal(readFileSync(join(vibeDir, "evals-focused/case-listed/prompt.md"), "utf8"),
      "---\nruns: 1\nplugins: [\"../..\", \"../../../closedloop-core\", \"../../../vibe-core\", " +
      "\"../../../chain-a\", \"../../../chain-b\"]\nmax_turns: 8\n" +
      "append_system_prompt: \"Use the installed vibe:vibe skill.\"\n---\n" +
      "/vibe:vibe\nplugins: [\"body text, not front matter\"]\n");
    // Q-14162-4 (2026-11-14): every staged case also carries the skill-use line.
    assert.equal(readFileSync(join(vibeDir, "evals-focused/case-unlisted/prompt.md"), "utf8"),
      "---\ntags: []\nappend_system_prompt: \"Use the installed vibe:vibe skill.\"\n---\n/vibe:vibe\n",
      "a case without a plugins list keeps its plugins as they are");
    assert.equal(readFileSync(join(vibeDir, "evals/case-listed/prompt.md"), "utf8"), listedSource,
      "the source case manifest is byte-unchanged");
    assert.equal(readFileSync(join(vibeDir, "evals/case-unlisted/prompt.md"), "utf8"), unlistedSource);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("ISS-14142 AC-1 staging refuses a dependency the snapshot lacks", () => {
  const root = mkdtempSync(join(tmpdir(), "vibe-eval-closure-missing-"));
  try {
    const plugins = join(root, "plugins");
    writeFixturePlugin(plugins, "vibe", "1.2.3", ["closedloop-core", "vibe-core"]);
    writeFixturePlugin(plugins, "closedloop-core", "1.5.3");
    const vibeDir = join(plugins, "vibe");
    mkdirSync(join(vibeDir, "evals/case-listed"), { recursive: true });
    writeFileSync(join(vibeDir, "evals/case-listed/prompt.md"),
      "---\nplugins: [\"../..\", \"../../../closedloop-core\"]\n---\n/vibe:vibe\n");
    assert.throws(() => stageFocusedClaudeEvalCases(vibeDir, ["case-listed"]),
      /^Error: eval-plugin-dependency-missing$/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("ISS-14142 AC-1 the Claude collector accepts exactly the expected plugin closure", () => {
  const closure = [
    { name: "vibe", version: "1.2.3", path: "/snapshot/vibe" },
    { name: "closedloop-core", version: "1.5.3", path: "/snapshot/core" },
    { name: "vibe-core", version: "1.0.0", path: "/snapshot/vibe-core" },
  ];
  const expected = { version: "1.2.3", coreVersion: "1.5.3", cliVersion: "2.1.311",
    vibePath: "/snapshot/vibe", corePath: "/snapshot/core", model: "claude-sonnet-5-5", plugins: closure };
  const loading = (plugins: Array<{ name: string; version: string; path: string }>) => {
    const raw = claudeNative();
    raw.suite.plugins = plugins;
    return raw;
  };
  assert.equal(collectClaudeEval(loading([...closure].reverse()), [CASE], expected).passed, 1,
    "the exact closure is accepted in any order");
  assert.throws(() => collectClaudeEval(loading(closure.slice(0, 2)), [CASE], expected),
    /eval-claude-plugin-identity-mismatch/, "vibe-core missing is refused");
  assert.throws(() => collectClaudeEval(loading([...closure,
    { name: "other", version: "1.0.0", path: "/snapshot/other" }]), [CASE], expected),
  /eval-claude-plugin-identity-mismatch/, "an extra plugin is refused");
  assert.throws(() => collectClaudeEval(loading([closure[0]!, closure[1]!,
    { name: "vibe-core", version: "0.9.0", path: "/snapshot/vibe-core" }]), [CASE], expected),
  /eval-claude-plugin-identity-mismatch/, "a dependency at another version is refused");
});

test("ISS-14142 AC-1 the driver accepts a Claude suite that loads vibe with its whole dependency closure", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-eval-closure-driver-")));
  try {
    const { repo, sha } = createEvalFixtureRepo(root, { vibeCore: true });
    const runRoot = join(root, "run");
    const output = await runLocalEvals({ repo, pluginSha: sha, runRoot,
      outputDir: join(root, "results"), claudeExecutable: "fixture-claude",
      codexExecutable: "fixture-codex", uvExecutable: "fixture-uv",
      deterministicOnly: true, selectedCases: [CASE], runtimes: ["claude", "codex"] },
    new FakeCommands(true));
    const claude = output.result.runtimes.find((item) => item.runtime === "claude")!;
    assert.equal(claude.invalidReason, null);
    assert.ok(claude.result, "the Claude record is accepted");
    const native = JSON.parse(readFileSync(join(runRoot, "claude", "result.json"), "utf8")) as {
      suite: { plugins: Array<{ name: string }> };
    };
    assert.deepEqual(native.suite.plugins.map((item) => item.name).sort(),
      ["closedloop-core", "vibe", "vibe-core"], "the staged case made the suite load all three");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

/** A Claude eval process whose kept sandbox belongs to a user other than the one the run expects. */
class OtherOwnerKeptCommands extends KeptSandboxCommands {
  readonly sandboxOwnerUid = (process.getuid?.() ?? 0) + 1;
  constructor(parent: string) { super(parent, "reported"); }
}

test("ISS-14142 AC-1 AC-3 a reported sandbox owned by another user is refused, kept and never named", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-kept-other-owner-")));
  try {
    const sha = execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    mkdirSync(join(root, "kept-parent"));
    const commands = new OtherOwnerKeptCommands(join(root, "kept-parent"));
    const output = await runLocalEvals({ repo: REPO_ROOT, pluginSha: sha, runRoot: join(root, "run"),
      outputDir: join(root, "results"), claudeExecutable: "fixture-claude",
      codexExecutable: "fixture-codex", uvExecutable: "fixture-uv", snapshotMode: "worktree",
      selectedCases: [CASE], runtimes: ["claude", "codex"] }, commands);
    const claude = output.result.runtimes.find((item) => item.runtime === "claude")!;
    const sandbox = commands.sandboxes[0]!;
    assert.notEqual(statSync(sandbox).uid, commands.sandboxOwnerUid,
      "the sandbox's real owner differs from the user the run expects");
    assert.equal(claude.invalidReason, "eval-claude-reply-trace-path-invalid");
    assert.equal(statSync(sandbox).mode & 0o777, 0o500, "the folder is left in place, modes unchanged");
    assert.deepEqual(output.claudeKeptFolders, { reported: 1, removed: 0, remaining: [] },
      "counted as reported, never removed or named");
  } finally { removeKeptSandboxFixture(root); }
});

test("ISS-14142 AC-1 staging refuses a case manifest with two plugins lines or a value that is not a list of strings", () => {
  const manifests = {
    "two-lines": "---\nplugins: [\"../..\"]\nplugins: [\"../..\", \"../../../closedloop-core\"]\n---\n/vibe:vibe\n",
    "not-strings": "---\nplugins: [\"../..\", 7]\n---\n/vibe:vibe\n",
    "not-a-list": "---\nplugins: ../..\n---\n/vibe:vibe\n",
    "json-not-a-list": "---\nplugins: \"../..\"\n---\n/vibe:vibe\n",
  };
  for (const [name, text] of Object.entries(manifests)) {
    const root = mkdtempSync(join(tmpdir(), `vibe-eval-plugins-${name}-`));
    try {
      const plugins = join(root, "plugins");
      // Valid manifests, so only the plugins line itself can be the reason.
      writeFixturePlugin(plugins, "vibe", "1.2.3", ["closedloop-core"]);
      writeFixturePlugin(plugins, "closedloop-core", "1.5.3");
      const vibeDir = join(plugins, "vibe");
      mkdirSync(join(vibeDir, "evals/case-listed"), { recursive: true });
      writeFileSync(join(vibeDir, "evals/case-listed/prompt.md"), text);
      assert.throws(() => stageFocusedClaudeEvalCases(vibeDir, ["case-listed"]),
        /^Error: eval-focused-case-plugins-invalid$/, name);
      assert.equal(readFileSync(join(vibeDir, "evals/case-listed/prompt.md"), "utf8"), text);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

import { cloudNightlyCommand, cloudNightlySuite, runCloudNightlyHalf, withCloudNightlyLock } from "./eval-cloud-coordinator.ts";

test("the system cloud dispatcher preserves exit-one artifacts and marks exit one without an artifact failed", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "vibe-cloud-diagnostic-writer-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { pluginSha, selectedCases, createdAt, wallMs } = cloudNightlyFixture;
  const incomplete = finalizeLocalEval({ pluginSha, selectedCases, createdAt, wallMs,
    deterministicOnly: false, runtimes: [{ runtime: "claude", exitCode: 1,
      invalidReason: "eval-claude-fixture-incomplete", result: null }] });
  const executable = join(root, "dispatch");
  writeFileSync(executable, `#!/bin/sh
if [ "$5" = with-artifact ]; then printf '%s\\n' '${JSON.stringify(incomplete)}' > "$6"; fi
exit 1
`, { mode: 0o700 });
  const dispatch = cloudNightlyCommand(executable);
  const request = { runtime: "claude" as const, repo: root, pluginSha, selectedCases,
    scheduledAt: createdAt, runDate: "2026-12-01", deadline: Date.now() + 10_000 };
  const savedPath = join(root, "incomplete.json");
  assert.deepEqual(await dispatch({ ...request, wave: "with-artifact", resultPath: savedPath }), incomplete);
  const absentPath = join(root, "absent.json");
  assert.equal(await dispatch({ ...request, wave: "without-artifact", resultPath: absentPath }), "failed");
  assert.equal(existsSync(absentPath), false);
});

test("the cloud coordinator persists each runtime outcome and resumes only the missing half", async () => {
  const root = mkdtempSync(join(tmpdir(), "vibe-cloud-dispatch-"));
  try {
    const { pluginSha, createdAt, selectedCases } = cloudNightlyFixture;
    const claude = comparisonEval(pluginSha, { "case-a": true }, ["claude"]);
    const codex = comparisonEval(pluginSha, { "case-a": true }, ["codex"]);
    const requests: EvalRuntime[] = [];
    let codexOutcome: LocalEvalResult | "failed" | undefined;
    let timedOut = false;
    const run = cloudNightlySuite(createdAt, {
      claude: async (request) => {
        requests.push(request.runtime);
        assert.equal(request.pluginSha, pluginSha);
        assert.equal(request.wave, "run-1");
        assert.equal(request.runDate, "2026-12-01");
        return claude;
      },
      codex: async (request) => {
        requests.push(request.runtime);
        if (timedOut) throw new Error("benchmark-batch-budget-exhausted");
        return codexOutcome;
      },
    });
    const input = { pluginSha, selectedCases, repo: root, runRoot: join(root, "run-1"),
      outputDir: root, wave: "run-1", checkpointRoot: join(root, "checkpoints"),
      runtimes: ["claude", "codex"] as EvalRuntime[],
      claudeExecutable: "fixture-claude", codexExecutable: "fixture-codex", uvExecutable: "fixture-uv" };
    const missing = await run(input);
    const file = join(root, `eval-cloud-2026-12-01-${pluginSha.slice(0, 12)}-run-1.json`);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), missing);
    assert.deepEqual(missing.runtimes.map((item) => item.invalidReason), [null, "eval-cloud-half-missing"]);
    timedOut = true;
    assert.equal((await run(input)).runtimes[1]?.invalidReason, "eval-cloud-half-timed-out");
    timedOut = false;
    codexOutcome = "failed";
    assert.equal((await run(input)).runtimes[1]?.invalidReason, "eval-cloud-half-failed");
    codexOutcome = codex;
    const combined = await run(input);
    assert.equal(combined.success, true);
    assert.deepEqual(combined.runtimes, [...claude.runtimes, ...codex.runtimes]);
    assert.deepEqual(requests, ["claude", "codex", "codex", "codex", "codex"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test("ISS-16221 one coordinator dispatches per results checkout and a failed run frees the next one", async () => {
  const root = mkdtempSync(join(tmpdir(), "vibe-cloud-run-lock-"));
  try {
    const dispatched: string[] = [];
    let finish = () => {};
    const first = withCloudNightlyLock(root, () => new Promise<void>((_resolve, reject) => {
      dispatched.push("first");
      finish = () => reject(new Error("provider failed"));
    }));
    while (!dispatched.length) await new Promise((resolve) => setTimeout(resolve, 10));
    await assert.rejects(withCloudNightlyLock(root, async () => { dispatched.push("second"); }, 300), /eval-cloud-run-already-running/);
    finish();
    await assert.rejects(first, /provider failed/);
    await withCloudNightlyLock(root, async () => { dispatched.push("third"); }, 300);
    assert.deepEqual(dispatched, ["first", "third"]);
    assert.deepEqual(readdirSync(root), []);
    chmodSync(root, 0o500);
    await assert.rejects(withCloudNightlyLock(root, async () => {}, 300), /EACCES/, "only a held lock reads as a running coordinator");
  } finally { chmodSync(root, 0o700); rmSync(root, { recursive: true, force: true }); }
});

test("cloud half preserves an incomplete result and refuses to run over it", async () => {
  const root = mkdtempSync(join(tmpdir(), "vibe-cloud-half-outcome-"));
  let scratch: string | undefined;
  try {
    const { pluginSha, selectedCases, createdAt, wallMs } = cloudNightlyFixture;
    const artifact = "vibe-nightly-half-fixture.json";
    const result = finalizeLocalEval({ pluginSha, selectedCases, createdAt, wallMs,
      deterministicOnly: false, runtimes: [{ runtime: "claude", exitCode: 1,
        invalidReason: "eval-claude-fixture-incomplete", result: null }] });
    const input = { repo: root, runtime: "claude" as const, pluginSha, artifact, cases: selectedCases };
    let attempts = 0;
    const run = async (options: Parameters<typeof runLocalEvals>[0]) => {
      attempts += 1;
      assert.equal(options.providerWorker, true);
      scratch = dirname(options.runRoot);
      return { result };
    };
    await assert.rejects(() => runCloudNightlyHalf(input, run),
      /eval-cloud-half-incomplete:eval-claude-fixture-incomplete/);
    assert.deepEqual(JSON.parse(readFileSync(join(root, artifact), "utf8")), result);
    await assert.rejects(() => runCloudNightlyHalf(input, run), /eval-cloud-half-result-exists/);
    assert.equal(attempts, 1);
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
