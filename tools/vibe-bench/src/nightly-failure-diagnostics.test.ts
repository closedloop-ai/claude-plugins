import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildEvalBaseline } from "./eval-baseline.ts";
import { collectClaudeEval, finalizeLocalEval, stableEvalFailureReason } from "./eval-collector.ts";
import { failedCases } from "./eval-driver.ts";
import { reportNightlyInfrastructureFailure, SystemNightlyCommands } from "./eval-nightly.ts";
import { retainedClaudeFailureEvidenceLine } from "./eval-nightly-diagnostics.ts";
import { isRetrySafeSlackFailure, SlackNightlyRegressionReporter } from "./eval-slack.ts";
import type { SlackClaudeResult } from "./eval-slack.ts";
import { formatNightlyTaskSummary, nightlyTaskSummary } from "./nightly-summary.ts";

const expected = { version: "1.1.103", coreVersion: "1.6.3", cliVersion: "2.1.328",
  vibePath: "/fixture/vibe", corePath: "/fixture/core" };
const evidencePrefix = "VIBE_NIGHTLY_CLAUDE_FAILURE_EVIDENCE ";
const partial = "eval-claude-partial:auth_failed";
const reason = "eval-baseline-runtime-incomplete:claude:" + partial;
const infra = "VIBE_NIGHTLY_INFRA_FAILURE " + reason;
const slackFailure = "VIBE_NIGHTLY_SLACK_FAILURE eval-slack-claude-auth-unavailable";

test("AC-086 emits the exact schema sentinel before applying partial-run semantics", () => {
  assert.throws(() => collectClaudeEval({ schemaVersion: 2, partial: true, partialReason: "auth_failed" }, [], expected),
    { message: "eval-claude-schema:2" });
  assert.throws(() => collectClaudeEval({ schemaVersion: "tainted\nsecret", partial: false }, [], expected),
    { message: "eval-claude-schema:unknown" });
});

test("AC-086 reports a partial reason without publishing malformed native input", () => {
  for (const partialReason of ["auth_failed", "cost_ceiling", "interrupted"]) {
    assert.throws(() => collectClaudeEval({ schemaVersion: 1, partial: true, partialReason }, [], expected),
      { message: "eval-claude-partial:" + partialReason });
  }
  for (const partialReason of [undefined, 7, "private\nfixture"]) {
    assert.throws(() => collectClaudeEval({ schemaVersion: 1, partial: true, partialReason }, [], expected),
      { message: "eval-claude-partial:unknown" });
  }
  assert.throws(() => collectClaudeEval({ schemaVersion: 1, partial: "false" }, [], expected),
    { message: "eval-claude-schema:1" });
});

test("AC-086 preserves auth_failed through baseline and the real failed scheduler child", async () => {
  const catalog = [{ id: "fixture", skill: "vibe" as const, contentHash: "a".repeat(64) }];
  const initial = finalizeLocalEval({ pluginSha: "a".repeat(40), createdAt: "2026-11-20T00:00:00Z",
    wallMs: 1, deterministicOnly: false, selectedCases: ["fixture"],
    runtimes: [{ runtime: "claude", exitCode: 2, result: null, invalidReason: partial },
      { runtime: "codex", exitCode: 1, result: null, invalidReason: "eval-codex-artifact-invalid" }] });
  assert.throws(() => buildEvalBaseline({ results: [initial], catalog, pluginVersion: expected.version }),
    { message: reason });
  const forwarded: string[] = [];
  const commands = new SystemNightlyCommands((line) => forwarded.push(line));
  const child = "process.stderr.write(" + JSON.stringify("Error: " + reason + "\n") + ");process.exitCode=1;";
  await assert.rejects(() => commands.node(["-e", child]), { message: reason });
  assert.deepEqual(forwarded, []);
});

test("AC-086 failed summary keeps exactly the owning evidence pair and both failure diagnostics", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "vibe-nightly-failure-evidence-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = join(root, "run 1");
  mkdirSync(join(run, "claude"), { recursive: true });
  const evidence = { claudeResultPath: join(run, "claude", "result.json"), claudeProcessLogPath: join(run, "claude-process.log") };
  assert.equal(retainedClaudeFailureEvidenceLine(run), null);
  for (const file of Object.values(evidence)) writeFileSync(file, "{}");
  const log = join(root, "schedule.log");
  const record = evidencePrefix + JSON.stringify(evidence);
  assert.equal(retainedClaudeFailureEvidenceLine(run), record);
  const malformed = evidencePrefix + JSON.stringify({ ...evidence, claudeProcessLogPath: "/wrong/claude-process.log" });
  const extra = evidencePrefix + JSON.stringify({ ...evidence, unintended: "private fixture information" });
  const forwarded: string[] = [];
  const child = "process.stdout.write(" + JSON.stringify([record, malformed, extra, "noise\n"].join("\n")) +
    ");process.stderr.write(" + JSON.stringify("Error: " + reason + "\n") + ");process.exitCode=1;";
  await assert.rejects(() => new SystemNightlyCommands((line) => forwarded.push(line)).node(["-e", child]), { message: reason });
  assert.deepEqual(forwarded, [record + "\n"]);
  const summary = nightlyTaskSummary(1, forwarded.join("") + infra + "\n" + slackFailure + "\n", log);
  const line = formatNightlyTaskSummary(summary);
  const parsed = JSON.parse(line.slice("VIBE_NIGHTLY_SUMMARY ".length));
  assert.equal(parsed.failure, infra);
  assert.equal(parsed.slackFailure, slackFailure);
  assert.deepEqual(parsed.claudeFailureEvidence, [evidence]);
  assert.equal(nightlyTaskSummary(1, malformed + "\n" + infra, log).claudeFailureEvidence, undefined);
  assert.equal(nightlyTaskSummary(0, "SKIPPED " + log + "\n" + record, log).claudeFailureEvidence, undefined);
});

const ANSWERED = { passed: true, error: null, skippedPaidGraders: false, costUsd: 0, judgeCostUsd: 0,
  graders: [{ name: "answers", passed: true }] };

test("a pending Slack error cannot replace the last terminal failure in the log or summary", async () => {
  const logs: string[] = [];
  const terminal = "eval-baseline-runtime-incomplete:claude:eval-claude-artifact-invalid";
  const stderr = `${slackFailure}\nError: ${terminal}\n`;
  const command = new SystemNightlyCommands((line) => logs.push(line));
  const child = `process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = 1;`;
  await assert.rejects(async () => {
    try { await command.node(["-e", child]); }
    catch (error) {
      await reportNightlyInfrastructureFailure((error as Error).message, {
        reportInfrastructure: async () => { throw new Error("eval-slack-post-failed"); },
      }, (line) => logs.push(line));
      throw error;
    }
  }, { message: terminal });
  assert.deepEqual(logs.map((line) => line.trim()), [slackFailure,
    "VIBE_NIGHTLY_SLACK_FAILURE eval-slack-post-failed", `VIBE_NIGHTLY_INFRA_FAILURE ${terminal}`]);
  const summary = nightlyTaskSummary(1, logs.join(""), "/fixture/schedule.log");
  assert.equal(summary.result, "FAILED");
  assert.equal(summary.failure, `VIBE_NIGHTLY_INFRA_FAILURE ${terminal}`);
  assert.equal(Object.keys(summary).at(-1), "failure");
});

/** One native eval result with one run per case, as the Claude plugin eval writes it. */
function nativeEval(runs: Record<string, object>) {
  return { schemaVersion: 1, partial: false, claudeVersion: expected.cliVersion, costUsd: 0, durationSeconds: 1,
    suite: { ablation: "none", modelOverride: "sonnet", plugins: [
      { name: "vibe", version: expected.version, path: expected.vibePath },
      { name: "closedloop-core", version: expected.coreVersion, path: expected.corePath }] },
    cases: Object.entries(runs).map(([name, run]) => ({ name, runsPerCase: 1, arms: { with: [{ ...ANSWERED, ...run }] } })),
    aggregates: { casesTotal: Object.keys(runs).length, casesPassed: Object.keys(runs).length } };
}

function collected(runs: Record<string, object>): string {
  try { collectClaudeEval(nativeEval(runs), Object.keys(runs), expected); }
  catch (error) { return stableEvalFailureReason(error, "claude"); }
  return "collected";
}

test("a Claude turn limit keeps completed cases and retries only the capped case", () => {
  const native = nativeEval({ "pm-first": {}, "pm-second": { passed: false,
    error: "exit 1: Reached maximum number of turns (16)", graders: [] } });
  const cases = native.cases.map((item) => ({ ...item, maxTurns: 16 }));
  const suite = collectClaudeEval({ ...native, cases,
    aggregates: { ...native.aggregates, casesPassed: 1 } }, ["pm-first", "pm-second"], expected);
  assert.deepEqual(suite.cases, [
    { id: "pm-first", passed: true, failedGraders: [], skippedGraders: [] },
    { id: "pm-second", passed: false, failedGraders: ["turn-limit"], skippedGraders: [] },
  ]);
  const wave = finalizeLocalEval({ pluginSha: "a".repeat(40), createdAt: "2026-12-01T00:00:00Z",
    wallMs: 1, deterministicOnly: false, selectedCases: ["pm-first", "pm-second"],
    runtimes: [{ runtime: "claude", exitCode: 1, result: suite, invalidReason: null }] });
  assert.deepEqual(failedCases(wave, "claude"), ["pm-second"]);
});

/** The reason as the nightly child throws it, the scheduler forwards it and the summary line carries it. */
async function nightlyFailure(invalidReason: string): Promise<string> {
  const record = finalizeLocalEval({ pluginSha: "a".repeat(40), createdAt: "2026-12-01T00:00:00Z", wallMs: 1,
    deterministicOnly: false, selectedCases: ["fixture"], runtimes: [
      { runtime: "claude", exitCode: 1, result: null, invalidReason },
      { runtime: "codex", exitCode: 1, result: null, invalidReason: "eval-codex-artifact-invalid" }] });
  let thrown = "";
  try {
    buildEvalBaseline({ results: [record], pluginVersion: expected.version,
      catalog: [{ id: "fixture", skill: "vibe", contentHash: "a".repeat(64) }] });
  } catch (error) { thrown = String((error as Error).stack); }
  const child = "process.stderr.write(" + JSON.stringify(thrown) + ");process.exitCode=1;";
  const forwarded = await new SystemNightlyCommands(() => {}).node(["-e", child]).then(() => "", (error: Error) => error.message);
  const logs: string[] = [];
  const posted: string[] = [];
  await reportNightlyInfrastructureFailure(forwarded,
    { reportInfrastructure: async (notice) => { posted.push(notice.reason); } }, (line) => logs.push(line), () => {});
  assert.deepEqual(posted, [forwarded], "the alert carries the same reason as the log");
  return nightlyTaskSummary(1, logs.join(""), "/fixture/schedule.log").failure ?? "";
}

const incomplete: Array<[string, object, string]> = [
  ["no passed value", { passed: undefined }, "no-verdict"],
  ["skipped paid graders", { skippedPaidGraders: true }, "paid-graders-skipped"],
  ["a sign-in error", { passed: undefined, error: "exit 1: Not logged in · Please run /login" }, "run-error:not-logged-in"],
  ["a usage limit error", { error: { type: "rate_limit", message: "You have hit your weekly limit" } }, "run-error:usage-limit"],
  ["a timeout error", { error: "run timed out after 600s" }, "run-error:timeout"],
  ["any other error", { error: "exit 7" }, "run-error:other"],
];

for (const [kind, run, cause] of incomplete) {
  test("an incomplete Claude run says its cause and case in the nightly failure line: " + kind, async () => {
    const reason = "eval-claude-run-incomplete:" + cause + ":pm-second";
    assert.equal(collected({ "pm-first": {}, "pm-second": run }), reason);
    assert.equal(await nightlyFailure(reason), "VIBE_NIGHTLY_INFRA_FAILURE eval-baseline-runtime-incomplete:claude:" + reason);
  });
}

test("an incomplete Claude run never prints its error text, a path or a token", async () => {
  const path = "/Users/fixture/private/reply.json", token = "ghp_" + "a1B2".repeat(9);
  for (const error of [`open ${path}: bearer ${token}`, { message: path, detail: { token } }, [token, path]]) {
    const reason = collected({ "pm-second": { error } });
    assert.equal(reason, "eval-claude-run-incomplete:run-error:other:pm-second");
    const failure = await nightlyFailure(reason);
    for (const text of [path, token, "fixture/private", "bearer"]) assert.ok(!failure.includes(text), failure);
  }
  for (const name of [path, token, "ghp_abcdefgh12", "pm-second <!here>"]) {
    assert.equal(collected({ [name]: { error: "exit 7" } }), "eval-claude-run-incomplete:run-error:other:unnamed-case",
      "a case name that is not a plain case id is left out");
  }
});

function relay(result: SlackClaudeResult): SlackNightlyRegressionReporter {
  return new SlackNightlyRegressionReporter("/inert-fixture", (_command, args) => {
    if (args[0] === "plugin") return { status: 0, stderr: "",
      stdout: JSON.stringify([{ id: "slack@anthropic-plugin-directory", enabled: true, installPath: "/fixture/slack" }]) };
    if (args.includes("mcp")) return { status: 0, stderr: "", stdout: "plugin:slack:slack - ✔ Connected\n" };
    return result;
  });
}

const cases: Array<[string, SlackClaudeResult, string]> = [
  ["auth", { status: 1, stdout: "", stderr: "Not logged in · Please run /login" }, "eval-slack-claude-auth-unavailable"],
  ["usage", { status: 1, stdout: '{"type":"result","result":"You have reached your usage limit"}', stderr: "" }, "eval-slack-claude-usage-limit"],
  ["timeout", { status: null, stdout: "", stderr: "", error: new Error("spawnSync timeout ETIMEDOUT") }, "eval-slack-claude-timeout"],
  ["unknown error", { status: 17, stdout: "", stderr: "fixture private process message" }, "eval-slack-claude-failed"],
  ["successful process without a hook", { status: 0, stdout: "", stderr: "" }, "eval-slack-gate-not-confirmed"],
];

for (const [kind, result, code] of cases) {
  test("AC-087 classifies " + kind + " before interpreting an absent gate", async () => {
    await assert.rejects(() => relay(result).reportApprovedTest(), (error: unknown) => {
      assert.equal((error as Error).message, code);
      assert.equal(isRetrySafeSlackFailure(error), false);
      return true;
    });
  });
}
