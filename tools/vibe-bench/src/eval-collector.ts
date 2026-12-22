import { createHash } from "node:crypto";
import { claudeNativeFailure, claudeRunHitTurnLimit, claudeRunIncomplete, isClaudeNativeFailure } from "./eval-nightly-diagnostics.ts";

/** One shared corpus case and its runtime-specific grading evidence. */
export interface EvalCaseResult {
  id: string;
  passed: boolean;
  failedGraders: string[];
  skippedGraders: string[];
  /** A harness availability gap, distinct from both pass and product failure. */
  unavailableReason?: string;
}

/** Native suite result normalized without manufacturing missing token data. */
export interface EvalSuiteResult {
  runtime: "claude" | "codex";
  cliVersion: string;
  /** Validated native agent model for ordinary cases; stateful-only suites omit it. */
  model?: string;
  /** Validated native wording-grader model when the runtime reports one. */
  judgeModel?: string;
  cases: EvalCaseResult[];
  passed: number;
  failed: number;
  unavailable?: number;
  wallMs: number;
  agentCostUsd: number | null;
  judgeCostUsd: number | null;
  costUsd: number | null;
  tokens: Record<string, number> | null;
  nativeHash: string;
  deterministicOverride?: { sha256: string; graders: string[];
    checkerVersion: string; checkerSha256: string };
}

/** One native process outcome, including invalid artifacts that must stay red. */
export interface EvalRuntimeRecord {
  runtime: "claude" | "codex";
  exitCode: number;
  result: EvalSuiteResult | null;
  invalidReason: string | null;
}

/** Immutable result for one or both local eval runtimes. */
export interface LocalEvalResult {
  schemaVersion: 1;
  pluginSha: string;
  createdAt: string;
  wallMs: number;
  deterministicOnly: boolean;
  selectedCases: string[];
  runtimes: EvalRuntimeRecord[];
  success: boolean;
  resultHash: string;
}

export function evalObject(value: unknown, reason: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(reason);
  return value as Record<string, unknown>;
}

export function evalArray(value: unknown, reason: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(reason);
  return value;
}

const object = evalObject;
const array = evalArray;

function finite(value: unknown, reason: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(reason);
  return value;
}

/** Map only the three existing persona prefixes used by the Codex mirror. */
export function codexCaseId(id: string): string {
  if (id.startsWith("exec-")) return `executive-${id.slice(5)}`;
  if (id.startsWith("pm-")) return `product-manager-${id.slice(3)}`;
  if (id.startsWith("orch-")) return `orchestrator-${id.slice(5)}`;
  throw new Error(`eval-unknown-case-prefix:${id}`);
}

function exactCoverage(actual: string[], expected: string[]): void {
  if (actual.length !== expected.length || new Set(actual).size !== actual.length ||
      [...actual].sort().join("\0") !== [...expected].sort().join("\0")) {
    throw new Error("eval-case-coverage-mismatch");
  }
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Reject a modified combined eval artifact before publication. */
export function verifyLocalEvalHash(result: LocalEvalResult): void {
  const { resultHash, ...payload } = result;
  if (!/^[a-f0-9]{64}$/.test(resultHash) || hash(payload) !== resultHash) {
    throw new Error("eval-result-hash-mismatch");
  }
}

/** Keep safe native failure codes intact and bound all other collector diagnostics to runtime tokens. */
export function stableEvalFailureReason(error: unknown, runtime: "claude" | "codex"): string {
  const message = error instanceof Error ? error.message : "";
  return (runtime === "claude" && isClaudeNativeFailure(message)) || /^eval-[a-z0-9:-]+$/.test(message)
    ? message : `eval-${runtime}-artifact-invalid`;
}

/** One plugin a Claude eval suite must load: its manifest name and version and its canonical path. */
export interface ExpectedEvalPlugin {
  name: string;
  version: string;
  path: string;
}

/** Parse one complete native Claude eval JSON against the snapshot's manifest IDs. */
export function collectClaudeEval(raw: unknown, expectedCases: string[], expected: {
  version: string; coreVersion: string; cliVersion: string; vibePath: string; corePath: string;
  model?: string; runs?: number;
  /** Every plugin the suite must load, vibe's dependencies included; defaults to vibe and closedloop-core. */
  plugins?: readonly ExpectedEvalPlugin[];
}, onUnclassifiedRunError?: (detail: string) => void): EvalSuiteResult {
  const root = object(raw, "eval-claude-json-invalid");
  const failure = claudeNativeFailure(root.schemaVersion, root.partial, root.partialReason);
  if (failure) throw new Error(failure);
  if (root.claudeVersion !== expected.cliVersion) throw new Error("eval-claude-cli-mismatch");
  const suite = object(root.suite, "eval-claude-suite-missing");
  if (suite.ablation !== "none" || suite.modelOverride !== (expected.model ?? "sonnet")) {
    throw new Error("eval-claude-mode-mismatch");
  }
  const plugins = array(suite.plugins, "eval-claude-plugins-missing").map((item) =>
    object(item, "eval-claude-plugin-invalid"));
  const wanted = expected.plugins ?? [
    { name: "vibe", version: expected.version, path: expected.vibePath },
    { name: "closedloop-core", version: expected.coreVersion, path: expected.corePath },
  ];
  const loaded = plugins.map((item) => JSON.stringify([item.name, item.version, item.path]));
  const want = wanted.map((item) => JSON.stringify([item.name, item.version, item.path]));
  // Exactly the expected set: none missing, none extra, none twice.
  if (loaded.length !== want.length || new Set(loaded).size !== loaded.length ||
      want.some((item) => !loaded.includes(item))) {
    throw new Error("eval-claude-plugin-identity-mismatch");
  }
  const native = array(root.cases, "eval-claude-cases-missing").map((value) =>
    object(value, "eval-claude-case-invalid"));
  exactCoverage(native.map((item) => String(item.name ?? "")), expectedCases);
  let agentCostUsd = 0;
  let judgeCostUsd = 0;
  const cases = native.map((item): EvalCaseResult => {
    const expectedRuns = expected.runs ?? 1;
    if (item.runsPerCase !== expectedRuns) throw new Error("eval-claude-runs-mismatch");
    const arm = array(object(item.arms, "eval-claude-arms-missing").with,
      "eval-claude-with-arm-missing");
    if (arm.length !== expectedRuns) throw new Error("eval-claude-with-arm-count");
    const failed = new Set<string>();
    let passed = false;
    for (const value of arm) {
      const run = object(value, "eval-claude-run-invalid");
      const turnLimit = claudeRunHitTurnLimit(run, item.maxTurns);
      if (!turnLimit) {
        const incomplete = claudeRunIncomplete(run, item.name, onUnclassifiedRunError);
        if (incomplete) throw new Error(incomplete);
      }
      agentCostUsd += finite(run.costUsd, "eval-claude-agent-cost-invalid");
      judgeCostUsd += finite(run.judgeCostUsd, "eval-claude-judge-cost-invalid");
      if (turnLimit) {
        failed.add("turn-limit");
        continue;
      }
      const graders = array(run.graders, "eval-claude-graders-missing").map((grader) =>
        object(grader, "eval-claude-grader-invalid"));
      if (graders.length === 0 || graders.some((grader) => typeof grader.name !== "string" ||
          typeof grader.passed !== "boolean")) throw new Error("eval-claude-graders-invalid");
      const runFailures = graders.filter((grader) => grader.scored !== false &&
        !grader.passed).map((grader) => String(grader.name));
      if (run.passed !== (runFailures.length === 0)) throw new Error("eval-claude-grader-conflict");
      runFailures.forEach((grader) => failed.add(grader));
      passed ||= run.passed;
    }
    return { id: String(item.name), passed, failedGraders: passed ? [] : [...failed].sort(),
      skippedGraders: [] };
  });
  const aggregate = object(root.aggregates, "eval-claude-aggregate-missing");
  const passed = cases.filter((item) => item.passed).length;
  if (aggregate.casesTotal !== cases.length || aggregate.casesPassed !== passed) {
    throw new Error("eval-claude-aggregate-mismatch");
  }
  const rootAgentCost = finite(root.costUsd, "eval-claude-cost-invalid");
  if (Math.abs(rootAgentCost - agentCostUsd) > 0.000001) {
    throw new Error("eval-claude-agent-cost-mismatch");
  }
  return { runtime: "claude", cliVersion: expected.cliVersion,
    model: String(suite.modelOverride), cases, passed,
    failed: cases.length - passed, wallMs: finite(root.durationSeconds, "eval-claude-duration-invalid") * 1000,
    agentCostUsd, judgeCostUsd, costUsd: agentCostUsd + judgeCostUsd, tokens: null,
    nativeHash: hash(raw) };
}

/** Parse the existing Codex runner's result without counting skipped wording as failure. */
export function collectCodexEval(raw: unknown, expectedCases: string[], expected: {
  sourceSha: string; skillSha: string; version: string; cliVersion: string;
  vibePath: string; deterministicOnly: boolean; model: string; graderModel: string;
  wordingCases: string[];
}): EvalSuiteResult {
  const root = object(raw, "eval-codex-json-invalid");
  const run = object(root.run, "eval-codex-run-missing");
  if (run.source_sha !== expected.sourceSha || run.skill_sha256 !== expected.skillSha ||
      run.version !== expected.version || run.cli_version !== expected.cliVersion ||
      run.plugin !== expected.vibePath || run.deterministic_only !== expected.deterministicOnly ||
      run.model !== expected.model || run.grader_model !== expected.graderModel) {
    throw new Error("eval-codex-identity-mismatch");
  }
  const native = array(root.cases, "eval-codex-cases-missing").map((value) =>
    object(value, "eval-codex-case-invalid"));
  exactCoverage(native.map((item) => String(item.case ?? "")), expectedCases.map(codexCaseId));
  const cases = native.map((item): EvalCaseResult => {
    if (typeof item.infrastructure_invalid === "string") {
      if (!/^eval-checker-[a-z-]+$/.test(item.infrastructure_invalid)) {
        throw new Error("eval-codex-infrastructure-invalid");
      }
      throw new Error(item.infrastructure_invalid);
    }
    if (typeof item.passed !== "boolean") throw new Error("eval-codex-pass-missing");
    const checks = array(item.checks, "eval-codex-checks-missing").map((value) =>
      object(value, "eval-codex-check-invalid"));
    if (checks.length === 0 || checks.some((check) => typeof check.grader !== "string" ||
        typeof check.passed !== "boolean")) throw new Error("eval-codex-checks-invalid");
    const failedGraders = checks.filter((check) => !check.passed).map((check) => String(check.grader));
    const skipped = array(item.skipped_graders, "eval-codex-skips-missing").map((value) =>
      object(value, "eval-codex-skip-invalid"));
    if (skipped.some((skip) => skip.grader !== "plain-language" ||
        skip.reason !== "deterministic-only") ||
        (!expected.deterministicOnly && skipped.length > 0)) throw new Error("eval-codex-skip-invalid");
    if (item.passed !== (failedGraders.length === 0)) throw new Error("eval-codex-check-conflict");
    const source = expectedCases.find((id) => codexCaseId(id) === item.case);
    if (!source) throw new Error("eval-codex-case-unmapped");
    const skipExpected = expected.deterministicOnly && expected.wordingCases.includes(source);
    if (skipped.length !== (skipExpected ? 1 : 0)) throw new Error("eval-codex-skip-mismatch");
    return { id: source, passed: item.passed, failedGraders,
      skippedGraders: skipped.map((skip) => String(skip.grader)) };
  });
  const tokens = object(run.usage, "eval-codex-usage-missing");
  const normalizedTokens: Record<string, number> = {};
  for (const [key, value] of Object.entries(tokens)) normalizedTokens[key] = finite(value,
    `eval-codex-token-invalid:${key}`);
  const passed = cases.filter((item) => item.passed).length;
  return { runtime: "codex", cliVersion: expected.cliVersion,
    model: String(run.model), judgeModel: String(run.grader_model), cases, passed,
    failed: cases.length - passed, wallMs: finite(run.elapsed_seconds,
      "eval-codex-duration-invalid") * 1000, agentCostUsd: null, judgeCostUsd: null,
    costUsd: null, tokens: normalizedTokens,
    nativeHash: hash(raw) };
}


/** Finalize one or both runtime results while preserving red cases. */
export function finalizeLocalEval(input: Omit<LocalEvalResult, "schemaVersion" | "success" |
  "resultHash" | "runtimes"> & { runtimes: EvalRuntimeRecord[] }): LocalEvalResult {
  if (!/^[a-f0-9]{40}$/.test(input.pluginSha)) throw new Error("eval-plugin-sha-invalid");
  exactCoverage(input.selectedCases, [...input.selectedCases].sort());
  if (input.runtimes.length < 1 || input.runtimes.length > 2 ||
      new Set(input.runtimes.map((item) => item.runtime)).size !== input.runtimes.length) {
    throw new Error("eval-runtime-coverage-mismatch");
  }
  const runtimes = [...input.runtimes].sort((left, right) => left.runtime.localeCompare(right.runtime));
  for (const record of runtimes) {
    if (record.result) {
      const override = record.result.deterministicOverride;
      if (override && (!/^[a-f0-9]{64}$/.test(override.sha256) ||
          !/^\d+\.\d+\.\d+$/.test(override.checkerVersion) ||
          !/^[a-f0-9]{64}$/.test(override.checkerSha256) || override.graders.length === 0 ||
          new Set(override.graders).size !== override.graders.length)) {
        throw new Error("eval-checker-provenance-invalid");
      }
      if (record.result.runtime !== record.runtime || (record.invalidReason !== null &&
          !record.invalidReason.startsWith("eval-stateful-infrastructure:"))) {
        throw new Error("eval-runtime-record-conflict");
      }
      exactCoverage(record.result.cases.map((item) => item.id), input.selectedCases);
      if (record.result.cases.some((item) => item.unavailableReason !== undefined &&
          (item.passed || item.failedGraders.length > 0 || item.skippedGraders.length > 0))) {
        throw new Error("eval-runtime-availability-conflict");
      }
      const passed = record.result.cases.filter((item) => item.passed).length;
      const unavailable = record.result.cases.filter((item) => item.unavailableReason !== undefined).length;
      const failed = record.result.cases.length - passed - unavailable;
      if (record.result.passed !== passed || record.result.failed !== failed ||
          (record.result.unavailable ?? 0) !== unavailable) {
        throw new Error("eval-runtime-count-mismatch");
      }
      const expectedExit = record.invalidReason || record.result.failed > 0 ? 1 : 0;
      if (record.exitCode !== expectedExit) throw new Error("eval-runtime-exit-mismatch");
    } else if (!record.invalidReason) {
      throw new Error("eval-runtime-invalid-reason-missing");
    }
  }
  const payload = {
    schemaVersion: 1 as const,
    pluginSha: input.pluginSha,
    createdAt: input.createdAt,
    wallMs: finite(input.wallMs, "eval-wall-invalid"),
    deterministicOnly: input.deterministicOnly,
    selectedCases: [...input.selectedCases],
    runtimes,
    success: runtimes.every((item) => item.invalidReason === null && item.result?.failed === 0 &&
      (item.result.unavailable ?? 0) === 0),
  };
  return { ...payload, resultHash: hash(payload) };
}

/** Human report with identities and counts, but no developer-machine paths. */
export function buildLocalEvalReport(result: LocalEvalResult): string {
  const hasFailure = result.runtimes.some((item) => item.invalidReason !== null ||
    (item.result?.failed ?? 0) > 0);
  const hasUnavailable = result.runtimes.some((item) => (item.result?.unavailable ?? 0) > 0);
  const verdict = result.success ? "PASS" : hasUnavailable && !hasFailure ? "INCOMPLETE" : "FAIL";
  const deterministicOverrides = result.runtimes.flatMap((record) =>
    record.result?.deterministicOverride?.graders ?? []);
  const lines = [
    "# Vibe local model eval",
    "",
    `Plugin ${result.pluginSha}; result hash \`${result.resultHash}\`.`,
    `Cases ${result.selectedCases.length}; wall ${result.wallMs} ms; ` +
      `Codex deterministic-only ${result.deterministicOnly ? "yes" : "no"}.`,
    `Verdict: ${verdict}.`,
    ...(deterministicOverrides.length ? [
      `Authoritative deterministic reply-format overrides: ${[...new Set(deterministicOverrides)].join(", ")}.`,
    ] : []),
    "",
    "| runtime | model | status | passed | failed | unavailable | agent USD | judge USD | total USD | CLI | native hash |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |",
  ];
  for (const record of result.runtimes) {
    const suite = record.result;
    const status = record.invalidReason ?? (suite
      ? (suite.unavailable ?? 0) > 0 ? "complete-with-unavailable" : "complete"
      : "incomplete");
    lines.push(`| ${record.runtime} | ${suite?.model ?? "not reported"} | ${status} | ` +
      `${suite?.passed ?? 0} | ${suite?.failed ?? result.selectedCases.length} | ` +
      `${suite?.unavailable ?? 0} | ` +
      `${suite?.agentCostUsd ?? "unavailable"} | ${suite?.judgeCostUsd ?? "unavailable"} | ` +
      `${suite?.costUsd ?? "unavailable"} | ` +
      `${suite?.cliVersion ?? "unknown"} | ${suite?.nativeHash ?? "unavailable"} |`);
  }
  lines.push("", "## Failed or skipped graders", "");
  const findings = result.runtimes.flatMap((record) => record.result?.cases.flatMap((item) => [
    ...item.failedGraders.map((grader) => `${record.runtime} ${item.id}: failed ${grader}`),
    ...item.skippedGraders.map((grader) => `${record.runtime} ${item.id}: skipped ${grader}`),
    ...(item.unavailableReason
      ? [`${record.runtime} ${item.id}: unavailable ${item.unavailableReason}`] : []),
  ]) ?? []);
  lines.push(...(findings.length ? findings.map((item) => `- ${item}`) : ["None."]));
  return `${lines.join("\n")}\n`;
}
