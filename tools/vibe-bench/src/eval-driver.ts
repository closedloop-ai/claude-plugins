import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import type { Stats } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { comparisonVerdicts, nextComparisonIds } from "../../../plugins/vibe/evals/codex/arm-comparison.mjs";
import type { ComparisonWave } from "../../../plugins/vibe/evals/codex/arm-comparison.mjs";
import { buildLocalEvalReport, codexCaseId, collectClaudeEval, collectCodexEval,
  finalizeLocalEval, stableEvalFailureReason } from "./eval-collector.ts";
import { claudeRunHitTurnLimit, claudeUnclassifiedFailureLine,
  isClaudeNativeFailure, retainedClaudeFailureEvidenceLine } from "./eval-nightly-diagnostics.ts";
import type { EvalRuntimeRecord, EvalSuiteResult, ExpectedEvalPlugin,
  LocalEvalResult } from "./eval-collector.ts";
import { EVAL_POLICY, requireDeveloperMachine } from "./eval-policy.ts";
import type { EvalRuntime } from "./eval-policy.ts";
import { providerVibeDir, snapshotPluginsAtHead, snapshotPluginsAtWorktree } from "./plugin-snapshot.ts";
import type { PluginSnapshot } from "./plugin-snapshot.ts";
import { buildEvalBaseline, evalBaselineFileName, evalBaselineModelsMatchPolicy, publishEvalBaseline,
  evalQuarantineEntryIsActive, evalQuarantineStatus, reconcileEvalBaselineQuarantine,
  resolveLastGreenEvalBaseline,
  resolveLatestEvalBaseline } from "./eval-baseline.ts";
import type { EvalBaselineArtifact, EvalQuarantineEntry } from "./eval-baseline.ts";
import { nightlyCaseCheckpoint } from "./eval-nightly-checkpoint.ts";
import { evalPluginClosure } from "./eval-plugin-closure.ts";
import { evalCaseCatalog } from "./eval-selection.ts";
import type { EvalCaseDefinition } from "./eval-selection.ts";
import { classifyVibeChangeScopeBetween } from "./vibe-change-scope.ts";
import { isRetrySafeSlackFailure, KEPT_SANDBOX_LINE_PREFIX, nightlyChangesSince,
  SlackNightlyRegressionReporter } from "./eval-slack.ts";
import type { NightlyRegressionCase, NightlyRegressionReporter } from "./eval-slack.ts";
import { runOwnedProcess } from "./owned-process.ts";
import { mergeEvalSuiteResults, statefulInfrastructureInvalidReason,
  SystemUpgradeResumeRunner } from "./upgrade-resume-eval.ts";
import type { UpgradeResumeRunner } from "./upgrade-resume-eval.ts";
import { claudeEvalSearchPath, createClaudeEvalIsolation } from "./eval-claude-isolation.ts";
import { privateReplyDestination, privateReplyProblem, writePrivateReply } from "./private-artifact.ts";
import { splitCodexArms } from "./eval-codex-arms.ts";
import type { CodexArm, CodexArmRun } from "./eval-codex-arms.ts";
import { evalCaseInputText, failPrivateReplyCases } from "./eval-private-reply.ts";
import { USER_MODEL_KEYS } from "../../../plugins/vibe/lib/vibe/scripts/cloud-session-eval.mjs";
import type { PrivateReplyRejection } from "./eval-private-reply.ts";
import { applyClaudeReplyCheckers, deterministicClaudeRecord,
  hasMappedReplyCheckers } from "./reply-checker.ts";

/** Explicit inputs for a local-only dual-runtime model eval. */
export interface LocalEvalOptions {
  repo: string;
  pluginSha: string;
  runRoot: string;
  outputDir: string;
  claudeExecutable: string;
  codexExecutable: string;
  uvExecutable: string;
  selectedCases?: string[];
  deterministicOnly?: boolean;
  snapshotMode?: "head" | "worktree";
  runtimes?: EvalRuntime[];
  concurrency?: number;
  /** Set by a Claude or Codex cloud worker, whose environment may carry a bare CI. */
  providerWorker?: boolean;
  deadline?: number;
  signal?: AbortSignal;
  statefulRunner?: UpgradeResumeRunner;
  statefulTargetRef?: string;
  /** Nightly-only storage for completed case verdicts, scoped to the wave. */
  checkpointRoot?: string;
  /** Told what became of the Claude process's kept sandboxes, also when the run then throws. */
  onClaudeKeptFolders?: (kept: ClaudeKeptFolders) => void;
  /** Observe the temp directory before cleanup can change its access mode. */
  onClaudeTempBeforeCleanup?: (stat: Stats | undefined) => void;
  /** Log the retained pair for a rejected native result before the nightly can fail. */
  onClaudeFailureEvidence?: (line: string) => void;
}

/** Process boundary injected by tests so no model command is launched there. */
export interface EvalCommands {
  readonly localModelExecution: boolean;
  readonly providesClaudeTraceArtifacts: boolean;
  /** The user a kept sandbox must belong to; the running process's user when absent. */
  readonly sandboxOwnerUid?: number;
  run(command: string, args: string[], cwd: string, options: {
    deadline: number;
    signal?: AbortSignal;
    env?: NodeJS.ProcessEnv;
  }): Promise<{ status: number; stdout: string; stderr: string;
    exitCode?: number | null; signal?: NodeJS.Signals | null }>;
}

/** Give model and grader processes only the documented local-runtime environment. */
export function evalModelProcessEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const cloudSession = env.CLAUDE_CODE_REMOTE === "true";
  // A cloud session sets these for itself. They are recognized there, and the model gets them nowhere.
  const cloudInfrastructure = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "ANTHROPIC_BASE_URL"];
  const forbidden = [...USER_MODEL_KEYS, ...(cloudSession ? [] : cloudInfrastructure)];
  const present = forbidden.find((name) => env[name]?.trim());
  if (present) throw new Error(`eval-model-api-credential-forbidden:${present}`);
  // Never CLAUDE_CODE_REMOTE: a Claude Code that sees it runs its commands without its own sandbox.
  const allowed = ["HOME", "USER", "LOGNAME", "PATH", "TMPDIR", "TMP", "TEMP", "SHELL",
    "LANG", "LC_ALL", "LC_CTYPE", "TERM", "CLAUDE_CONFIG_DIR", "CODEX_HOME",
    "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS"];
  return Object.fromEntries(allowed.flatMap((name) => env[name] === undefined
    ? [] : [[name, env[name]]])) as NodeJS.ProcessEnv;
}

class SystemEvalCommands implements EvalCommands {
  readonly localModelExecution = true;
  readonly providesClaudeTraceArtifacts = true;
  async run(command: string, args: string[], cwd: string, options: {
    deadline: number;
    signal?: AbortSignal;
    env?: NodeJS.ProcessEnv;
  }) {
    const abort = new AbortController();
    const onAbort = () => abort.abort();
    const onSignal = () => abort.abort();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      const result = await runOwnedProcess(command, args, { cwd, deadline: options.deadline,
        signal: abort.signal, maxBuffer: 16 * 1024 * 1024,
        env: evalModelProcessEnv({ ...process.env, ...options.env }) });
      return { status: result.exitCode ?? 128, ...result };
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
  }
}

function json(path: string): unknown {
  if (!existsSync(path)) throw new Error("eval-native-artifact-missing");
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch { throw new Error("eval-native-artifact-malformed"); }
}

function nativeObject(value: unknown, reason: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(reason);
  return Object.fromEntries(Object.entries(value));
}

function nativeArray(value: unknown, reason: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(reason);
  return value;
}

function manifestVersion(pluginDir: string): string {
  const manifest = nativeObject(JSON.parse(readFileSync(
    join(pluginDir, ".claude-plugin/plugin.json"), "utf8")), "eval-plugin-manifest-invalid");
  if (typeof manifest.version !== "string") throw new Error("eval-plugin-version-invalid");
  return manifest.version;
}

/** What became of the sandbox folders one finished Claude eval process said it kept. */
interface ClaudeKeptFolders {
  /** Kept folders the process reported. */
  reported: number;
  /** Reported folders this run proved its own and removed. */
  removed: number;
  /** Proven folders that could not be removed. A folder the run cannot prove is never named. */
  remaining: string[];
}

// The Claude eval process prints one notice per kept sandbox on stderr. On
// macOS it creates the sandbox under /tmp whatever TMPDIR says, so the run's
// own temp folder cannot be the only accepted parent.
const CLAUDE_KEPT_NOTICE = /^\u26A0 kept (\/[^\s:]+): /;

/**
 * Whether a folder name is one the Claude eval process gives its sandbox on
 * this platform: e-<id> on macOS and claude-eval-<id> elsewhere, the id being
 * the six characters a temp folder gets.
 */
export function isClaudeSandboxName(name: string,
  platform: NodeJS.Platform = process.platform): boolean {
  return (platform === "darwin" ? /^e-[a-zA-Z0-9]{6}$/ : /^claude-eval-[a-zA-Z0-9]{6}$/).test(name);
}

function sumClaudeKeptFolders(runs: readonly ClaudeKeptFolders[]): ClaudeKeptFolders {
  return {
    reported: runs.reduce((sum, item) => sum + item.reported, 0),
    removed: runs.reduce((sum, item) => sum + item.removed, 0),
    remaining: runs.flatMap((item) => item.remaining),
  };
}

/** Scheduler log lines for one nightly's kept sandboxes. Only proven folders are named. */
export function keptSandboxLogLines(kept: ClaudeKeptFolders): string[] {
  return [
    `${KEPT_SANDBOX_LINE_PREFIX}SANDBOXES runtime=claude reported=${kept.reported} ` +
      `removed=${kept.removed} remaining=${kept.remaining.length}`,
    ...kept.remaining.map((path) => `${KEPT_SANDBOX_LINE_PREFIX}SANDBOX_REMAINING path=${path}`),
  ];
}

function createdMs(stat: Stats): number {
  return stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.ctimeMs;
}

/** List the kept sandbox paths a Claude eval process reported, exactly as printed. */
function reportedClaudeKeptRoots(stderr: string): string[] {
  return [...new Set(stderr.split(/\r?\n/).flatMap((line) => {
    const root = CLAUDE_KEPT_NOTICE.exec(line)?.[1];
    return root ? [root] : [];
  }))];
}

/**
 * Keep only the reported sandboxes this run can prove are its own.
 *
 * A printed line proves nothing alone. The folder must also be a real
 * directory at its canonical path, carry a sandbox name, belong to this user
 * and be no older than the temp folder this run made before the launch.
 */
function provenClaudeKeptRoots(stderr: string, createdNotBeforeMs: number,
  uid: number | undefined): string[] {
  if (uid === undefined) return [];
  return reportedClaudeKeptRoots(stderr).filter((root) => {
    try {
      const stat = lstatSync(root);
      return stat.isDirectory() && !stat.isSymbolicLink() && realpathSync(root) === root &&
        isClaudeSandboxName(basename(root)) && stat.uid === uid &&
        createdMs(stat) >= createdNotBeforeMs;
    } catch { return false; }
  });
}

function isRealDirectoryWithin(path: string, provenRoot: string): boolean {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  const canonical = realpathSync(path);
  return canonical === provenRoot || canonical.startsWith(`${provenRoot}${sep}`);
}

/** Give the owner access to the real directories of one proven sandbox, never through a link. */
function restoreOwnerAccess(path: string, provenRoot: string): void {
  if (!isRealDirectoryWithin(path, provenRoot)) return;
  chmodSync(path, 0o700);
  for (const entry of readdirSync(path)) restoreOwnerAccess(join(path, entry), provenRoot);
}

/** Remove the proven sandboxes; report the proven ones that are still there. */
function removeClaudeKeptRoots(stderr: string, createdNotBeforeMs: number,
  uid: number | undefined): ClaudeKeptFolders {
  const reported = reportedClaudeKeptRoots(stderr);
  const proven = provenClaudeKeptRoots(stderr, createdNotBeforeMs, uid);
  for (const root of proven) {
    try {
      // The process leaves the folder read-only and its sealed tree unreadable.
      // Removal unlinks a link it meets; it never descends through one.
      restoreOwnerAccess(root, root);
      rmSync(root, { recursive: true, force: true });
    } catch { /* still there, so listed as remaining */ }
  }
  const remaining = proven.filter((root) => {
    try { lstatSync(root); return true; }
    catch { return false; }
  });
  return { reported: reported.length, removed: proven.length - remaining.length, remaining };
}

function traceIsUnderRunTemp(tracePath: string, canonicalTrace: string,
  allowedTempParent: string): boolean {
  const outputDir = dirname(canonicalTrace);
  const tempRoot = dirname(outputDir);
  return !lstatSync(tracePath).isSymbolicLink() && basename(canonicalTrace) === "trace.jsonl" &&
    basename(outputDir) === "out" && /^(?:e|claude-eval)-[a-zA-Z0-9_-]+$/.test(basename(tempRoot)) &&
    realpathSync(dirname(tempRoot)) === realpathSync(allowedTempParent);
}

function traceIsUnderKeptRoot(tracePath: string, canonicalTrace: string,
  provenKeptRoots: readonly string[]): boolean {
  if (canonicalTrace !== tracePath ||
      !provenKeptRoots.some((root) => tracePath === join(root, "out", "trace.jsonl"))) return false;
  const outputStat = lstatSync(dirname(tracePath));
  const traceStat = lstatSync(tracePath);
  return outputStat.isDirectory() && !outputStat.isSymbolicLink() &&
    traceStat.isFile() && !traceStat.isSymbolicLink();
}

function readClaudeTrace(tracePath: string, allowedTempParent: string,
  provenKeptRoots: readonly string[]): Buffer {
  const canonicalTrace = realpathSync(tracePath);
  if (!traceIsUnderRunTemp(tracePath, canonicalTrace, allowedTempParent) &&
      !traceIsUnderKeptRoot(tracePath, canonicalTrace, provenKeptRoots)) {
    throw new Error("eval-claude-reply-trace-path-invalid");
  }
  return readFileSync(canonicalTrace);
}

function claudeReplyText(trace: Buffer): string {
  let reply = "";
  for (const line of trace.toString("utf8").split(/\r?\n/).filter(Boolean)) {
    let event: Record<string, unknown>;
    try { event = nativeObject(JSON.parse(line), "eval-claude-reply-trace-invalid"); }
    catch { throw new Error("eval-claude-reply-trace-invalid"); }
    if (event.type === "result" && typeof event.result === "string" && event.result.trim()) {
      reply = event.result;
      continue;
    }
    if (event.type !== "assistant") continue;
    const message = nativeObject(event.message, "eval-claude-reply-trace-invalid");
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    const text = message.content.flatMap((block) => {
      const item = nativeObject(block, "eval-claude-reply-trace-invalid");
      return item.type === "text" && typeof item.text === "string" ? [item.text] : [];
    }).join("\n");
    if (text.trim()) reply = text;
  }
  if (!reply.trim()) throw new Error("eval-claude-reply-missing");
  return reply;
}

/** Materialize every validated Claude final reply in the same private case shape as Codex. */
export function preserveClaudeReplies(raw: unknown, outputDir: string,
  expectedCases: string[], allowedTempParent: string,
  provenKeptRoots: readonly string[] = [], caseInput: (caseId: string) => string = () => "",
  rejected: PrivateReplyRejection[] = []): Map<string, string> {
  const root = nativeObject(raw, "eval-claude-json-invalid");
  const cases = nativeArray(root.cases, "eval-claude-cases-invalid");
  const actual = cases.map((rawCase) => {
    const item = nativeObject(rawCase, "eval-claude-case-invalid");
    if (typeof item.name !== "string") throw new Error("eval-claude-case-invalid");
    return item.name;
  });
  if (new Set(actual).size !== actual.length || actual.slice().sort().join("\0") !==
      expectedCases.slice().sort().join("\0")) throw new Error("eval-claude-reply-coverage-mismatch");
  const replies = cases.flatMap((rawCase) => {
    const item = nativeObject(rawCase, "eval-claude-case-invalid");
    const arms = nativeObject(item.arms, "eval-claude-arms-invalid");
    const runs = nativeArray(arms.with, "eval-claude-runs-invalid");
    if (runs.length !== 1) throw new Error("eval-claude-runs-invalid");
    const run = nativeObject(runs[0], "eval-claude-run-invalid");
    if (claudeRunHitTurnLimit(run, item.maxTurns)) return [];
    if (typeof run.tracePath !== "string") throw new Error("eval-claude-reply-trace-missing");
    if (typeof item.name !== "string") throw new Error("eval-claude-case-invalid");
    const caseId = codexCaseId(item.name);
    const reply = claudeReplyText(readClaudeTrace(run.tracePath, allowedTempParent, provenKeptRoots));
    const category = privateReplyProblem(reply, caseInput(item.name));
    if (category) rejected.push({ caseId: item.name, category });
    return [{ caseId: item.name, withheld: category !== null,
      destination: privateReplyDestination(outputDir, caseId), reply }];
  });
  for (const item of replies) {
    if (!item.withheld) writePrivateReply(item.destination, item.reply, caseInput(item.caseId));
  }
  return new Map(replies.map((item) => [item.caseId, item.reply]));
}

/** Preserve the full plan-case trace outside the sandbox before removal, even without a verdict. */
export function retainClaudePlanTrace(raw: unknown, output: string, temp: string,
  proven: readonly string[]): void {
  const result = raw as { cases?: Array<{ name: string; arms?: { with?: Array<{ tracePath?: string }> } }> };
  const tracePath = result?.cases?.find(({ name }) => name === CLAUDE_PROVIDER_PLAN_CASE)?.arms?.with?.[0]?.tracePath;
  if (typeof tracePath !== "string" || !tracePath || !existsSync(tracePath)) return;
  const trace = readClaudeTrace(tracePath, temp, proven);
  writeFileSync(join(output, `${CLAUDE_PROVIDER_PLAN_CASE}.trace.jsonl`), trace, { flag: "wx", mode: 0o600 });
}

/** Require T2 to measure one exact clean main commit. */
export function requireCleanT2Snapshot(repo: string, pluginSha: string): void {
  const git = (...args: string[]) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  const status = git("status", "--porcelain");
  const head = git("rev-parse", "HEAD^{commit}");
  const branch = git("branch", "--show-current");
  const upstream = git("rev-parse", "origin/main^{commit}");
  const ancestry = git("merge-base", "--is-ancestor", "origin/main", pluginSha);
  const nightlyInvalid = branch.stdout.trim() !== "main" || upstream.stdout.trim() !== pluginSha;
  if (![status, head, branch, upstream].every((result) => result.status === 0) || ancestry.status !== 0 ||
      status.stdout.trim() || head.stdout.trim() !== pluginSha || nightlyInvalid) {
    throw new Error("eval-t2-main-snapshot-invalid");
  }
}

/** Discover every ordinary and stateful case once from the immutable snapshot. */
export function evalCaseIds(vibeDir: string): string[] {
  const ids = evalCaseCatalog(vibeDir).map((item) => item.id);
  if (ids.length === 0 || new Set(ids).size !== ids.length) throw new Error("eval-case-manifest-invalid");
  return ids;
}

/** Keep prompt-backed native suites and stateful upgrade cases on their owning runners. */
export function partitionEvalCases(catalog: EvalCaseDefinition[], selected: string[]): {
  ordinary: string[];
  stateful: EvalCaseDefinition[];
} {
  const byId = new Map(catalog.map((item) => [item.id, item]));
  if (new Set(selected).size !== selected.length || selected.some((id) => !byId.has(id))) {
    throw new Error("eval-case-selection-invalid");
  }
  const stateful = selected.flatMap((id) => {
    const item = byId.get(id)!;
    return item.kind === "upgrade-resume" ? [item] : [];
  });
  return { ordinary: selected.filter((id) => byId.get(id)?.kind !== "upgrade-resume"), stateful };
}

function wordingCaseIds(vibeDir: string, selected: string[]): string[] {
  return selected.filter((id) => ["plain-language.md", "plain-ready-message.md"].some((grader) =>
    existsSync(join(vibeDir, "evals", id, "graders", grader))));
}

/**
 * Use the driver revision's Codex adapter while evaluating an older subject
 * snapshot. A T2 baseline necessarily targets the pre-merge main tree, whose
 * adapter may not understand the current evidence contract yet.
 */
export function codexEvalRunnerPath(): string {
  return fileURLToPath(new URL("../../../plugins/vibe/evals/codex/run.py", import.meta.url));
}

/** Give a Codex corpus at least 90 seconds per case and a 30 minute floor. */
export function codexEvalBudgetSeconds(caseCount: number): number {
  if (!Number.isInteger(caseCount) || caseCount <= 0) throw new Error("eval-case-count-invalid");
  return Math.max(1800, caseCount * 90);
}

const CASE_PLUGINS_LINE = /^plugins:[ \t]*(.*)$/;

/**
 * Give one staged case manifest every plugin of the closure it does not list.
 *
 * The Claude eval process loads exactly the plugin folders a case's front
 * matter lists, so a dependency missing there is an unmet dependency. A case
 * without a plugins list is left as it is; the collector then refuses the
 * suite unless the loaded set is the whole closure.
 */
function addClosureToStagedCase(caseDir: string, closureDirs: () => string[]): void {
  const file = join(caseDir, "prompt.md");
  const lines = readFileSync(file, "utf8").split("\n");
  const end = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  if (end < 0) return;
  const at = lines.slice(1, end).flatMap((line, index) => CASE_PLUGINS_LINE.test(line) ? [index + 1] : []);
  if (at.length === 0) return;
  if (at.length > 1) throw new Error("eval-focused-case-plugins-invalid");
  let listed: unknown;
  try { listed = JSON.parse(CASE_PLUGINS_LINE.exec(lines[at[0]!]!)![1]!); }
  catch { throw new Error("eval-focused-case-plugins-invalid"); }
  if (!Array.isArray(listed) || listed.some((entry) => typeof entry !== "string" || !entry)) {
    throw new Error("eval-focused-case-plugins-invalid");
  }
  const entries = listed as string[];
  const present = new Set(entries.map((entry) => resolve(caseDir, entry)));
  for (const dir of closureDirs()) {
    if (!present.has(resolve(dir))) entries.push(relative(caseDir, dir));
  }
  lines[at[0]!] = `plugins: [${entries.map((entry) => JSON.stringify(entry)).join(", ")}]`;
  writeFileSync(file, lines.join("\n"));
}

const SYSTEM_PROMPT_LINE = /^append_system_prompt:[ \t]*(.*)$/;
const CLAUDE_EVAL_SKILLS = ["pr-takeover", "fleet-orchestrator", "handoff", "pixel-parity", "vibe"] as const;

/**
 * The skill-use line for one staged Claude case, the parity of the Codex
 * runner's "Use the installed $<skill> skill" line (operator ruling
 * Q-14162-4, 2026-11-14): a real Claude vibe session has the skill loaded.
 */
function claudeEvalSkillLine(prompt: string): string {
  // The Codex runner's choice (codex/run.py SKILLS): the first one the prompt invokes, else vibe.
  const skill = CLAUDE_EVAL_SKILLS.find((name) => prompt.includes(`vibe:${name}`)) ?? "vibe";
  return `Use the installed vibe:${skill} skill.`;
}

// The role sentence the visual cases give the stand-in, e.g. "do the persistent writer's work yourself".
const WRITER_ROLE = /\bwriter's work yourself\b/;

/**
 * The writer line for a staged Claude case whose system prompt makes the
 * stand-in do the writer's work, else null (orchestrator ruling Q-14162-10 (A),
 * 2026-11-15): a real writer is launched with agents/vibe-change-worker.md.
 * The file is named relative to the installed plugin, never by an absolute
 * path, so a reply that quotes it holds no private path (orchestrator ruling).
 */
function claudeEvalWriterLine(systemPrompt: string): string | null {
  if (!WRITER_ROLE.test(systemPrompt)) return null;
  // Q-14162-13 (2026-11-15): one combined line, skill first, so the stand-in still loads the
  // skill; it replaces the separate skill line for writer-role cases.
  return "Use the installed vibe:vibe skill. You are that skill's implementation writer: also read " +
    "agents/vibe-change-worker.md in the installed vibe plugin (two folders up from the skill's base " +
    "directory) and the quality-loop.md sections it names, 'Visual references' and 'The reference check " +
    "before ready', before you plan.";
}

const CLAUDE_EVAL_LATER_TURN_LINE =
  "This is a later turn of a session that is already running, not its first reply.";

/**
 * Whether a staged case's history already holds an earlier assistant turn
 * (orchestrator ruling Q-14162-14 (2), 2026-11-15). The history is the file
 * case.yaml's context.history_file names, else the case's history.jsonl, the
 * same file the Codex runner replays; one JSON record per line.
 */
function stagedCaseHasPriorAssistantTurn(caseDir: string): boolean {
  const caseYaml = join(caseDir, "case.yaml");
  const named = existsSync(caseYaml)
    ? /^[ \t]*history_file:[ \t]*["']?([^"'\s]+)["']?[ \t]*$/m.exec(readFileSync(caseYaml, "utf8"))?.[1] : undefined;
  if (named !== undefined && (named.includes("/") || named.includes("\\") || named.startsWith("."))) {
    throw new Error("eval-focused-case-history-invalid");
  }
  const file = join(caseDir, named ?? "history.jsonl");
  if (!existsSync(file)) return false;
  return readFileSync(file, "utf8").split("\n").some((text) => {
    if (!text.trim()) return false;
    let record: unknown;
    try { record = JSON.parse(text); } catch { throw new Error("eval-focused-case-history-invalid"); }
    const item = record as { type?: unknown; message?: { role?: unknown } } | null;
    return item?.type === "assistant" || item?.message?.role === "assistant";
  });
}

/**
 * Append the skill-use line, and for a writer stand-in the writer line, to one
 * staged case's system prompt: case.yaml's append_system_prompt when it has
 * one, otherwise prompt.md's front matter, adding the key when the front
 * matter has none. Only the staged copy is written.
 */
function addSkillLineToStagedCase(caseDir: string, requireWriterAgent: () => void): void {
  const promptFile = join(caseDir, "prompt.md");
  const prompt = readFileSync(promptFile, "utf8");
  // A case already mid-session is told so, beside the skill line (Q-14162-14 (2)).
  const laterTurn = stagedCaseHasPriorAssistantTurn(caseDir) ? `\n\n${CLAUDE_EVAL_LATER_TURN_LINE}` : "";
  const line = claudeEvalSkillLine(prompt) + laterTurn;
  const caseYaml = join(caseDir, "case.yaml");
  const target = existsSync(caseYaml) && /^append_system_prompt:/m.test(readFileSync(caseYaml, "utf8"))
    ? caseYaml : promptFile;
  const lines = readFileSync(target, "utf8").split("\n");
  // A prompt.md without front matter gets one holding only the line.
  if (target === promptFile && lines[0] !== "---") lines.unshift("---", "---");
  const end = target === promptFile ? lines.indexOf("---", 1) : lines.length;
  if (end < 0) throw new Error("eval-focused-case-front-matter-invalid");
  const start = target === promptFile ? 1 : 0;
  const at = lines.slice(start, end).flatMap((text, index) => SYSTEM_PROMPT_LINE.test(text) ? [index + start] : []);
  if (at.length > 1) throw new Error("eval-focused-case-system-prompt-invalid");
  if (at.length === 0) {
    lines.splice(end, 0, `append_system_prompt: ${JSON.stringify(line)}`);
  } else {
    let existing: unknown;
    try { existing = JSON.parse(SYSTEM_PROMPT_LINE.exec(lines[at[0]!]!)![1]!); }
    catch { throw new Error("eval-focused-case-system-prompt-invalid"); }
    if (typeof existing !== "string") throw new Error("eval-focused-case-system-prompt-invalid");
    const writer = claudeEvalWriterLine(existing);
    if (writer) requireWriterAgent();
    const added = writer ? writer + laterTurn : line;
    lines[at[0]!] = `append_system_prompt: ${JSON.stringify(`${existing}\n\n${added}`)}`;
  }
  writeFileSync(target, lines.join("\n"));
}

/**
 * Copy a focused Claude corpus into the run-owned plugin snapshot.
 *
 * Claude Code accepts only one case glob and does not expand brace unions, so
 * a copied suite is the only exact multi-case selection that also preserves
 * each case's relative sibling-plugin paths and shared fixture directory.
 * Each staged case manifest also lists every plugin vibe depends on,
 * transitively, and carries the skill-use line, plus the writer line for a
 * writer stand-in; the source files are never changed. No selection stages
 * every prompt-backed case.
 */
export function stageFocusedClaudeEvalCases(vibeDir: string, selectedCases: string[], source = vibeDir): string {
  // No selection is the full suite: every prompt-backed case is staged the same way.
  const cases = selectedCases.length ? selectedCases
    : evalCaseCatalog(source).filter((item) => item.kind !== "upgrade-resume").map((item) => item.id);
  const focused = join(vibeDir, "evals-focused");
  if (existsSync(focused)) throw new Error("eval-focused-suite-exists");
  mkdirSync(focused);
  const shared = join(source, "evals", "shared");
  if (existsSync(shared)) {
    cpSync(shared, join(focused, "shared"), { recursive: true, errorOnExist: true, force: false });
  }
  // Read only when a staged case lists plugins, from the same plugins folder those entries name.
  let closure: string[] | null = null;
  const closureDirs = () => closure ??= evalPluginClosure(dirname(vibeDir), basename(vibeDir))
    .map((plugin) => join(dirname(vibeDir), plugin.name));
  // A staged writer line names an agent file the snapshot must hold.
  const requireWriterAgent = () => {
    if (!existsSync(join(vibeDir, "agents", "vibe-change-worker.md"))) throw new Error("eval-writer-agent-missing");
  };
  for (const id of [...cases].sort()) {
    const caseSource = join(source, "evals", id);
    if (!existsSync(join(caseSource, "prompt.md"))) throw new Error("eval-focused-case-missing");
    cpSync(caseSource, join(focused, id), { recursive: true, errorOnExist: true, force: false });
    addClosureToStagedCase(join(focused, id), closureDirs);
    addSkillLineToStagedCase(join(focused, id), requireWriterAgent);
  }
  return "vibe/evals-focused";
}

const CLAUDE_PROVIDER_PLAN_CASE = "pm-ticket-plan-local-path-refused";

/** Stage Claude cases in the same plugin edition as Codex, including the generic opt-in. */
export function stageClaudeEvalSuites(snapshot: PluginSnapshot, selectedCases: string[], runRoot: string) {
  // Before the editions split, the sole plugins/vibe tree was the released plugin.
  const { provider: providerCases, generic: genericCases } = snapshot.builtDir
    ? splitCodexArms(snapshot.vibeDir, selectedCases)
    : { provider: [], generic: selectedCases };
  const suites = genericCases.length ? [{ vibeDir: snapshot.vibeDir, ids: genericCases, root: runRoot }] : [];
  if (providerCases.length) {
    const root = genericCases.length ? join(runRoot, "claude-provider") : runRoot;
    const pluginsRoot = join(root, "provider-snapshot", "plugins");
    const closure = evalPluginClosure(dirname(snapshot.vibeDir), "vibe", basename(snapshot.builtDir!));
    for (const plugin of closure) cpSync(plugin.path, join(pluginsRoot, plugin.name), { recursive: true });
    suites.push({ vibeDir: join(pluginsRoot, "vibe"), ids: providerCases, root });
  }
  return suites.map((suite) => ({ ...suite,
    evalDir: stageFocusedClaudeEvalCases(suite.vibeDir, suite.ids, snapshot.vibeDir),
    plugins: evalPluginClosure(dirname(suite.vibeDir), "vibe") }));
}

async function version(commands: EvalCommands, executable: string, cwd: string, runtime: string,
  deadline: number, signal?: AbortSignal): Promise<string> {
  const result = await commands.run(executable, ["--version"], cwd, { deadline, signal });
  if (result.status !== 0 || !result.stdout.trim()) throw new Error(`eval-${runtime}-version-unavailable`);
  return result.stdout.trim();
}

function record(runtime: "claude" | "codex", exitCode: number,
  collect: () => EvalSuiteResult): EvalRuntimeRecord {
  try {
    const result = collect();
    const expectedExit = result.failed === 0 ? 0 : 1;
    if (exitCode !== expectedExit) {
      return { runtime, exitCode, result: null, invalidReason: "eval-runtime-exit-mismatch" };
    }
    return { runtime, exitCode, result, invalidReason: null };
  } catch (error) {
    return { runtime, exitCode, result: null, invalidReason: stableEvalFailureReason(error, runtime) };
  }
}

function writeProcessLog(path: string, result: { status: number; stdout: string; stderr: string }): void {
  writeFileSync(path, `exit ${result.status}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}\n`,
    { flag: "wx", mode: 0o600 });
}

/** Run the native suites against one snapshot and preserve a hashed combined result. */
export async function runLocalEvals(options: LocalEvalOptions,
  commands: EvalCommands = new SystemEvalCommands()): Promise<{
    result: LocalEvalResult; jsonFile: string; reportFile: string;
    claudeKeptFolders: ClaudeKeptFolders;
  }> {
  if (commands.localModelExecution) requireDeveloperMachine(process.env, { providerWorker: options.providerWorker });
  if (existsSync(options.runRoot)) throw new Error("eval-run-root-exists");
  mkdirSync(options.runRoot, { recursive: true, mode: 0o700 });
  const started = Date.now();
  const deadline = options.deadline ?? started + 3 * 60 * 60_000;
  if (deadline <= started) throw new Error("eval-run-budget-exhausted");
  const snapshot = options.snapshotMode === "worktree"
    ? snapshotPluginsAtWorktree(options.repo, options.pluginSha, options.runRoot)
    : snapshotPluginsAtHead(options.repo, options.pluginSha, options.runRoot);
  const catalog = evalCaseCatalog(snapshot.vibeDir);
  const available = catalog.map((item) => item.id);
  const selected = options.selectedCases?.length ? [...options.selectedCases].sort() : available;
  if (new Set(selected).size !== selected.length || selected.some((id) => !available.includes(id))) {
    throw new Error("eval-case-selection-invalid");
  }
  const partition = partitionEvalCases(catalog, selected);
  const runtimes = options.runtimes ?? ["claude", "codex"];
  if (!runtimes.length || new Set(runtimes).size !== runtimes.length ||
      runtimes.some((runtime) => runtime !== "claude" && runtime !== "codex")) {
    throw new Error("eval-runtime-selection-invalid");
  }
  const claudeVersionFull = runtimes.includes("claude")
    ? await version(commands, options.claudeExecutable, options.runRoot, "claude", deadline, options.signal) : null;
  const claudeVersion = claudeVersionFull?.match(/\d+\.\d+\.\d+/)?.[0] ?? null;
  if (runtimes.includes("claude") && !claudeVersion) throw new Error("eval-claude-version-invalid");
  const codexVersion = runtimes.includes("codex")
    ? await version(commands, options.codexExecutable, options.runRoot, "codex", deadline, options.signal) : null;
  const claudeTemp = join(options.runRoot, "claude-temp");
  const codexOutput = join(options.runRoot, "codex");
  const sandboxOwnerUid = commands.sandboxOwnerUid ?? process.getuid?.();
  const concurrency = options.concurrency ?? EVAL_POLICY.concurrency;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) {
    throw new Error("eval-concurrency-invalid");
  }
  const claudeGroups = runtimes.includes("claude")
    ? stageClaudeEvalSuites(snapshot, partition.ordinary, options.runRoot).map((suite) => {
      const output = join(suite.root, "claude");
      mkdirSync(output);
      const jsonFile = join(output, "result.json");
      const args = ["plugin", "eval", dirname(suite.vibeDir), "--eval-dir", suite.evalDir,
        "--json", jsonFile, "--output-dir", output, "--ablation", "none", "--model", EVAL_POLICY.claudeModel,
        "--judge-model", EVAL_POLICY.claudeJudgeModel, "--runs", "1", "--threshold", "1",
        "--concurrency", String(concurrency), "--scaffold", "--allow-tools", "Bash", "Write", "Edit",
        "--trust-plugin", "--no-publish", "--keep-temp"];
      return { ...suite, output, jsonFile, args,
        process: null as Awaited<ReturnType<EvalCommands["run"]>> | null };
    }) : [];
  // No sandbox from this run can predate this directory.
  if (claudeGroups.length) mkdirSync(claudeTemp, { mode: 0o700 });
  const claudeSandboxFloorMs = claudeGroups.length ? createdMs(lstatSync(claudeTemp)) : Infinity;
  let claudeKeptFolders: ClaudeKeptFolders = { reported: 0, removed: 0, remaining: [] };
  // The native runner documents these isolated Python dependencies. Provision
  // them through uv instead of relying on the developer's system Python.
  const codexGroups = (Object.entries(splitCodexArms(snapshot.vibeDir, partition.ordinary)) as
    Array<[CodexArm, string[]]>).filter(([, ids]) => ids.length).map(([arm, ids]): CodexArmRun => {
    const output = arm === "provider" ? codexOutput : `${codexOutput}-${arm}`;
    const args = ["run", "--with", "Pillow==12.3.0", "--with", "PyYAML", "python",
      codexEvalRunnerPath(), "--plugin", snapshot.vibeDir,
      "--source-sha", options.pluginSha, "--output", output, "--codex-bin",
      options.codexExecutable, "--concurrency", String(EVAL_POLICY.codexConcurrency), "--max-seconds",
      String(codexEvalBudgetSeconds(ids.length)), "--model", EVAL_POLICY.codexModel,
      "--grader-model", EVAL_POLICY.codexJudgeModel, "--arm", arm];
    if (options.deterministicOnly) args.push("--deterministic-only");
    for (const id of ids) args.push("--case", codexCaseId(id));
    return { arm, ids, output, args, process: null };
  });
  const vibeVersion = manifestVersion(snapshot.vibeDir);
  const coreVersion = manifestVersion(snapshot.coreDir);
  const wordingCases = wordingCaseIds(snapshot.vibeDir, partition.ordinary);
  // The provider arm installs the ClosedLoop build as vibe, the generic arm installs plugins/vibe.
  const skillShaFor = (arm: CodexArm) => createHash("sha256").update(readFileSync(join(
    arm === "provider" ? providerVibeDir(snapshot) : snapshot.vibeDir, "skills/vibe/SKILL.md"))).digest("hex");
  const ordinaryRecords: EvalRuntimeRecord[] = [];

  const siblings = new AbortController();
  const forwardAbort = () => siblings.abort();
  options.signal?.addEventListener("abort", forwardAbort, { once: true });
  if (options.signal?.aborted) siblings.abort();
  function collectClaudeGroup(group: typeof claudeGroups[number], cliVersion: string): EvalRuntimeRecord {
    const child = group.process!;
    writeProcessLog(join(group.root, "claude-process.log"), child);
    const proven = provenClaudeKeptRoots(child.stderr, claudeSandboxFloorMs, sandboxOwnerUid);
    const expected = {
      version: vibeVersion, coreVersion, cliVersion,
      vibePath: group.vibeDir, corePath: snapshot.coreDir,
      model: EVAL_POLICY.claudeModel, runs: 1, plugins: group.plugins,
    };
    let native: unknown;
    const nativeRecord = record("claude", child.status, () => {
      native = json(group.jsonFile);
      return collectClaudeEval(native, group.ids, expected, (detail) => {
        process.stderr.write(`${claudeUnclassifiedFailureLine(child, detail)}\n`);
      });
    });
    if (nativeRecord.invalidReason || !nativeRecord.result) {
      const line = isClaudeNativeFailure(nativeRecord.invalidReason ?? "") &&
        retainedClaudeFailureEvidenceLine(group.root);
      if (line) options.onClaudeFailureEvidence?.(line);
      return nativeRecord;
    }
    try {
      const gradeable = nativeRecord.result.cases.filter((item) => !item.failedGraders.includes("turn-limit"))
        .map((item) => item.id);
      const mapped = hasMappedReplyCheckers(gradeable);
      const rejectedReplies: PrivateReplyRejection[] = [];
      const replies = commands.providesClaudeTraceArtifacts || mapped
        ? preserveClaudeReplies(native, group.output, group.ids, claudeTemp, proven,
          (caseId) => evalCaseInputText(snapshot.vibeDir, caseId), rejectedReplies)
        : new Map<string, string>();
      if (!mapped) return failPrivateReplyCases(nativeRecord, rejectedReplies);
      const overridden = applyClaudeReplyCheckers(native, gradeable, replies);
      const semantic = collectClaudeEval(overridden.raw, group.ids, expected);
      return failPrivateReplyCases(deterministicClaudeRecord(nativeRecord, semantic, overridden), rejectedReplies);
    } catch (error) {
      return { runtime: "claude", exitCode: child.status, result: null,
        invalidReason: stableEvalFailureReason(error, "claude") };
    }
  }

  function collectCodexGroup(group: CodexArmRun, cliVersion: string): EvalRuntimeRecord {
    writeProcessLog(join(options.runRoot,
      group.arm === "provider" ? "codex-process.log" : `codex-${group.arm}-process.log`), group.process!);
    return record("codex", group.process!.status, () => collectCodexEval(
      json(join(group.output, "results.json")), group.ids, {
        sourceSha: options.pluginSha, skillSha: skillShaFor(group.arm), version: vibeVersion,
        cliVersion, vibePath: snapshot.vibeDir,
        deterministicOnly: options.deterministicOnly ?? false, model: EVAL_POLICY.codexModel,
        graderModel: EVAL_POLICY.codexJudgeModel,
        wordingCases: wordingCases.filter((id) => group.ids.includes(id)),
      }));
  }

  let checkpointWriteFailed = false;
  async function runGroups<Group extends { ids: string[] }>(runtime: EvalRuntime, cliVersion: string,
    groups: Group[], run: (group: Group) => Promise<EvalRuntimeRecord>): Promise<void> {
    if (groups.length === 0) return;
    const records = [];
    for (const group of groups) {
      const checkpoint = nightlyCaseCheckpoint(options.checkpointRoot,
        { pluginSha: options.pluginSha, runtime, ids: group.ids, cliVersion });
      const saved = checkpoint.read();
      if (saved) {
        records.push(saved);
        continue;
      }
      const result = await run(group);
      try { checkpoint.save(result); }
      catch (error) {
        checkpointWriteFailed = true;
        throw error;
      }
      records.push(result);
    }
    ordinaryRecords.push(mergeOrdinaryRecords(runtime, records, partition.ordinary));
  }

  let claudeLaunch: { executable: string; path: string } | undefined;
  try {
    const launches = [
      claudeVersion ? runGroups("claude", claudeVersion, claudeGroups, async (group) => {
        if (!claudeLaunch) {
          const path = claudeEvalSearchPath(process.env.PATH);
          const { executable } = createClaudeEvalIsolation(options.runRoot, options.claudeExecutable, [], path);
          claudeLaunch = { executable, path };
        }
        group.process = await commands.run(claudeLaunch.executable, group.args, options.runRoot,
          { deadline, signal: siblings.signal,
            env: { PATH: claudeLaunch.path, TMPDIR: claudeTemp, TMP: claudeTemp, TEMP: claudeTemp } });
        return collectClaudeGroup(group, claudeVersion);
      }) : Promise.resolve(),
      codexVersion ? runGroups("codex", codexVersion, codexGroups, async (group) => {
        group.process = await commands.run(options.uvExecutable, group.args, options.runRoot,
          { deadline, signal: siblings.signal });
        return collectCodexGroup(group, codexVersion);
      }) : Promise.resolve(),
    ].map((launch) => launch.catch((error: unknown) => {
      siblings.abort();
      throw error;
    }));
    const settled = await Promise.allSettled(launches);
    const failure = settled.find((item): item is PromiseRejectedResult => item.status === "rejected");
    if (failure) throw failure.reason;
  } finally {
    options.signal?.removeEventListener("abort", forwardAbort);
    for (const group of claudeGroups) {
      if (!group.ids.includes(CLAUDE_PROVIDER_PLAN_CASE) || !existsSync(group.jsonFile)) continue;
      try {
        retainClaudePlanTrace(json(group.jsonFile), group.output, claudeTemp,
          provenClaudeKeptRoots(group.process?.stderr ?? "", claudeSandboxFloorMs, sandboxOwnerUid));
      } catch {
        // Preserve the original result or error if the native trace cannot be trusted or copied.
        process.stderr.write("VIBE_NIGHTLY_CLAUDE_TRACE_UNAVAILABLE pm-ticket-plan-local-path-refused\n");
      }
    }
    // The Python runner also removes this copy in its finally block. The
    // parent independently removes it so an interrupt cannot retain a credential file.
    for (const group of codexGroups) rmSync(join(group.output, "home/auth.json"), { force: true });
    const claudeErrors = claudeGroups.map((group) => group.process?.stderr ?? "").join("\n");
    options.onClaudeTempBeforeCleanup?.(lstatSync(claudeTemp, { throwIfNoEntry: false }));
    if (checkpointWriteFailed) {
      const remaining = provenClaudeKeptRoots(claudeErrors, claudeSandboxFloorMs, sandboxOwnerUid);
      claudeKeptFolders = { reported: remaining.length, removed: 0, remaining };
    } else {
      // Linux may put kept sandboxes under TMPDIR. Restore and remove the proven
      // sandboxes first, while their ownership and paths can still be checked.
      claudeKeptFolders = removeClaudeKeptRoots(claudeErrors, claudeSandboxFloorMs, sandboxOwnerUid);
      // The run-owned temp tree may also contain sealed directories that Claude
      // did not report. Restore directory access without following symlinks.
      if (lstatSync(claudeTemp, { throwIfNoEntry: false })?.isDirectory()) {
        restoreOwnerAccess(claudeTemp, realpathSync(claudeTemp));
      }
      rmSync(claudeTemp, { recursive: true, force: true });
    }
    options.onClaudeKeptFolders?.(claudeKeptFolders);
  }
  const statefulSuites: Partial<Record<EvalRuntime, EvalSuiteResult>> = {};
  if (partition.stateful.length) {
    const ids = partition.stateful.map((item) => item.id);
    const pending = runtimes.filter((runtime) => {
      const cliVersion = runtime === "claude" ? claudeVersion! : codexVersion!;
      const saved = nightlyCaseCheckpoint(options.checkpointRoot,
        { pluginSha: options.pluginSha, runtime, ids, cliVersion }).read();
      if (saved?.result) statefulSuites[runtime] = saved.result;
      return !saved;
    });
    if (pending.length) {
      const fresh = await (options.statefulRunner ?? new SystemUpgradeResumeRunner()).run({
        repo: options.repo, pluginSha: options.pluginSha, currentSnapshot: snapshot,
        runRoot: join(options.runRoot, "stateful"), claudeExecutable: options.claudeExecutable,
        codexExecutable: options.codexExecutable, cases: partition.stateful, runtimes: pending,
        targetRef: options.statefulTargetRef, signal: options.signal });
      for (const [runtime, suite] of Object.entries(fresh) as Array<[EvalRuntime, EvalSuiteResult]>) {
        statefulSuites[runtime] = suite;
        if (statefulInfrastructureInvalidReason(suite)) continue;
        const cliVersion = runtime === "claude" ? claudeVersion! : codexVersion!;
        nightlyCaseCheckpoint(options.checkpointRoot,
          { pluginSha: options.pluginSha, runtime, ids, cliVersion }).save({
          runtime, result: suite, invalidReason: null, exitCode: suite.failed ? 1 : 0 });
      }
    }
  }
  const records: EvalRuntimeRecord[] = runtimes.map((runtime): EvalRuntimeRecord => {
    const ordinary = ordinaryRecords.find((item) => item.runtime === runtime);
    if (ordinary?.invalidReason) return ordinary;
    const stateful = statefulSuites[runtime] ?? null;
    if (stateful) {
      const invalidReason = statefulInfrastructureInvalidReason(stateful);
      if (invalidReason) {
        const merged = mergeEvalSuiteResults(ordinary?.result ?? null, stateful, selected);
        if (!merged) return { runtime, exitCode: 1, result: null, invalidReason };
        return { runtime, exitCode: 1, result: merged, invalidReason };
      }
    }
    const merged = mergeEvalSuiteResults(ordinary?.result ?? null, stateful, selected);
    if (!merged) return { runtime, exitCode: 1, result: null,
      invalidReason: "eval-runtime-artifact-missing" };
    return { runtime, exitCode: merged.failed ? 1 : 0, result: merged, invalidReason: null };
  });
  const result = finalizeLocalEval({ pluginSha: options.pluginSha,
    createdAt: new Date().toISOString(), wallMs: Date.now() - started,
    deterministicOnly: options.deterministicOnly ?? false, selectedCases: selected, runtimes: records });
  mkdirSync(options.outputDir, { recursive: true });
  const stem = `eval-${result.createdAt.replaceAll(/[:.]/g, "")}-${options.pluginSha.slice(0, 12)}`;
  const jsonFile = join(options.outputDir, `${stem}.json`);
  const reportFile = join(options.outputDir, `${stem}.md`);
  writeFileSync(jsonFile, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
  writeFileSync(reportFile, buildLocalEvalReport(result), { flag: "wx" });
  return { result, jsonFile, reportFile, claudeKeptFolders };
}

/** Run both clean checkouts with the same per-runtime selection and retain every paired observation. */
export async function runLocalEvalComparison(options: LocalEvalOptions,
  baselineRepo: string, repeats?: number, run: typeof runLocalEvals = runLocalEvals): Promise<string> {
  if (existsSync(options.runRoot)) throw new Error("eval-run-root-exists");
  const baselineSha = spawnSync("git", ["-C", baselineRepo, "rev-parse", "HEAD^{commit}"],
    { encoding: "utf8" }).stdout?.trim();
  if (!baselineSha || !/^[a-f0-9]{40}$/.test(baselineSha)) throw new Error("eval-comparison-baseline-invalid");
  const catalog = (repo: string) => evalCaseCatalog(join(repo, "plugins/vibe")).map(({ id }) => id);
  const baselineCases = new Set(catalog(baselineRepo));
  const candidateCases = catalog(options.repo);
  const paired = candidateCases.filter((id) => baselineCases.has(id));
  const selected = options.selectedCases?.length ? options.selectedCases : paired;
  if (!selected.length || selected.some((id) => !paired.includes(id))) throw new Error("eval-comparison-selection-invalid");
  const deadline = options.deadline ?? Date.now() + 3 * 60 * 60_000;
  const evidence = [];
  for (const runtime of options.runtimes ?? ["claude", "codex"]) {
    const waves: ComparisonWave[] = [];
    const artifacts: Array<{ baseline: string; candidate: string }> = [];
    for (let ids = nextComparisonIds(waves, selected, repeats); ids.length;
      ids = nextComparisonIds(waves, selected, repeats)) {
      const runArm = (label: string, repo: string, pluginSha: string) => {
        const suffix = [runtime, `wave-${waves.length + 1}`, label];
        return run({ ...options, repo, pluginSha, deadline, runtimes: [runtime], selectedCases: ids,
          runRoot: join(options.runRoot, ...suffix), outputDir: join(options.outputDir, ...suffix) });
      };
      const baseline = await runArm("baseline", baselineRepo, baselineSha);
      const candidate = await runArm("candidate", options.repo, options.pluginSha);
      const outcomes = (result: LocalEvalResult): Record<string, boolean> => {
        const row = result.runtimes.find((item) => item.runtime === runtime);
        return Object.fromEntries(row?.invalidReason ? [] : row?.result?.cases
          .filter((item) => item.unavailableReason === undefined)
          .map((item) => [item.id, item.passed]) ?? []);
      };
      waves.push({ baseline: outcomes(baseline.result), candidate: outcomes(candidate.result) });
      artifacts.push({ baseline: baseline.jsonFile, candidate: candidate.jsonFile });
    }
    evidence.push({ runtime, waves, artifacts, verdicts: comparisonVerdicts(waves) });
  }
  const file = join(options.runRoot, "comparison.json");
  writeFileSync(file, `${JSON.stringify({ baselineSha, candidateSha: options.pluginSha, evidence }, null, 2)}\n`,
    { flag: "wx", mode: 0o600 });
  return file;
}

/** Select retryable case failures while excluding invalid infrastructure runtimes. */
export function failedCases(result: LocalEvalResult, runtime: EvalRuntime): string[] {
  const record = result.runtimes.find((item) => item.runtime === runtime);
  if (record?.invalidReason) return [];
  return [...new Set(record?.result?.cases
    .filter((item) => !item.passed && item.unavailableReason === undefined)
    .map((item) => item.id) ??
    result.selectedCases)].sort();
}

/** Compare only unchanged cases that the last green nightly proved reliable. */
export function confirmedNightlyRegressions(lastGreen: EvalBaselineArtifact,
  current: EvalBaselineArtifact): NightlyRegressionCase[] {
  const currentCases = new Map(current.cases.map((item) => [item.id, item]));
  const quarantined = new Set(current.quarantine
    .filter((entry) => evalQuarantineEntryIsActive(entry, current.createdAt))
    .map((entry) => `${entry.runtime}:${entry.case}`));
  return lastGreen.cases.flatMap((previous) => {
    const next = currentCases.get(previous.id);
    if (!next || next.contentHash !== previous.contentHash) return [];
    return (["claude", "codex"] as const).flatMap((runtime): NightlyRegressionCase[] => {
      const before = previous.outcomes[runtime];
      const after = next.outcomes[runtime];
      if (after?.latestAvailability?.status === "unavailable") return [];
      const beforeLast = before?.recentNightlyOutcomes.at(-1);
      const afterLast = after?.recentNightlyOutcomes.at(-1);
      if (!before?.reliable || beforeLast?.passes !== beforeLast?.runs ||
          afterLast?.passes === afterLast?.runs || quarantined.has(`${runtime}:${previous.id}`)) return [];
      return [{ runtime, case: previous.id }];
    });
  }).sort((left, right) => `${left.runtime}:${left.case}`.localeCompare(`${right.runtime}:${right.case}`));
}

/** Alert deterministic cases from their first final failing night, after retries settle. */
export function deterministicNightlyFailures(current: EvalBaselineArtifact): NightlyRegressionCase[] {
  const quarantined = new Set(current.quarantine
    .filter((entry) => evalQuarantineEntryIsActive(entry, current.createdAt))
    .map((entry) => `${entry.runtime}:${entry.case}`));
  return current.cases.flatMap((item) => item.deterministic === true
    ? (["claude", "codex"] as const).flatMap((runtime): NightlyRegressionCase[] => {
      const last = item.outcomes[runtime]?.recentNightlyOutcomes.at(-1);
      if (item.outcomes[runtime]?.latestAvailability?.status === "unavailable") return [];
      return last && last.passes < last.runs && !quarantined.has(`${runtime}:${item.id}`)
        ? [{ runtime, case: item.id }] : [];
    }) : []).sort((left, right) => `${left.runtime}:${left.case}`
    .localeCompare(`${right.runtime}:${right.case}`));
}

/** Current nightly cases that could not run because their harness premise was unavailable. */
export function unavailableNightlyCases(current: EvalBaselineArtifact): Array<{
  runtime: EvalRuntime; case: string; reason: string;
}> {
  return current.cases.flatMap((item) => (["claude", "codex"] as const).flatMap((runtime) => {
    const availability = item.outcomes[runtime]?.latestAvailability;
    return availability?.status === "unavailable"
      ? [{ runtime, case: item.id, reason: availability.reason }] : [];
  })).sort((left, right) => `${left.runtime}:${left.case}`.localeCompare(`${right.runtime}:${right.case}`));
}

interface RegressionDeliveryRecord {
  schemaVersion: 1 | 2;
  delivery: "pending" | "attempting" | "sent";
  attemptedAt?: string | null;
  deliveredAt: string | null;
  notice: Parameters<NightlyRegressionReporter["report"]>[0];
}

interface NightlyPublicationRecord {
  schemaVersion: 1;
  artifact: EvalBaselineArtifact;
  resetLineage: boolean;
  lastGreenSha: string | null;
  regressions: NightlyRegressionCase[];
  expiredQuarantine?: EvalQuarantineEntry[];
}

function slackFailureReason(error: unknown): string {
  return error instanceof Error && error.message.trim()
    ? error.message.trim() : "eval-slack-unknown-failure";
}

function logSlackFailure(error: unknown): void {
  process.stderr.write(`VIBE_NIGHTLY_SLACK_FAILURE ${slackFailureReason(error)}\n`);
}

function publicationFiles(store: string): string[] {
  if (!existsSync(store)) return [];
  return readdirSync(store).filter((name) =>
    /^eval-t2-publication-[a-f0-9]{12}\.json$/.test(name)).sort();
}

/**
 * Complete a journaled pointer advance and regression delivery before any new
 * paid work. Attribution or Slack failures leave enough state to resume.
 */
export async function recoverPendingNightlyPublications(input: {
  store: string;
  repo: string;
  ghExecutable: string;
}, reporter: NightlyRegressionReporter): Promise<string[]> {
  const completed: string[] = [];
  for (const name of publicationFiles(input.store)) {
    const file = join(input.store, name);
    let record: NightlyPublicationRecord;
    try { record = JSON.parse(readFileSync(file, "utf8")) as NightlyPublicationRecord; }
    catch { throw new Error("eval-nightly-publication-malformed"); }
    if (record.schemaVersion !== 1 || typeof record.resetLineage !== "boolean" ||
        !Array.isArray(record.regressions) ||
        (record.expiredQuarantine !== undefined && !Array.isArray(record.expiredQuarantine)) ||
        (record.lastGreenSha !== null && !/^[a-f0-9]{40}$/.test(record.lastGreenSha))) {
      throw new Error("eval-nightly-publication-invalid");
    }
    const expectedResultFile = evalBaselineFileName(record.artifact);
    let regressionFile: string | null = null;
    const expiredQuarantine = record.expiredQuarantine ?? [];
    if (record.regressions.length || expiredQuarantine.length) {
      const changes = record.lastGreenSha && record.regressions.length
        ? nightlyChangesSince({ repo: input.repo, ghExecutable: input.ghExecutable,
          baselineSha: record.lastGreenSha, currentSha: record.artifact.pluginSha })
        : { mergedPullRequests: [], directCommits: [] };
      const notice = { baselineSha: record.lastGreenSha ?? record.artifact.pluginSha,
        currentSha: record.artifact.pluginSha,
        cases: record.regressions, ...changes, expiredQuarantine,
        quarantineOwner: record.artifact.quarantine[0]?.owner ?? "vibe-maintainers",
        resultsArtifact: `team nightly results store: ${expectedResultFile}` };
      regressionFile = join(input.store,
        `eval-t2-regression-${record.artifact.pluginSha.slice(0, 12)}.json`);
      if (!existsSync(regressionFile)) {
        const delivery: RegressionDeliveryRecord = { schemaVersion: 2, delivery: "pending",
          attemptedAt: null, deliveredAt: null, notice };
        writeFileSync(regressionFile, `${JSON.stringify(delivery, null, 2)}\n`,
          { flag: "wx", mode: 0o600 });
      } else {
        let retained: RegressionDeliveryRecord;
        try { retained = JSON.parse(readFileSync(regressionFile, "utf8")) as RegressionDeliveryRecord; }
        catch { throw new Error("eval-regression-delivery-malformed"); }
        if (![1, 2].includes(retained.schemaVersion) ||
            JSON.stringify(retained.notice) !== JSON.stringify(notice)) {
          throw new Error("eval-regression-delivery-conflict");
        }
      }
    }
    const latest = existsSync(join(input.store, "eval-t2-latest.json"))
      ? resolveLatestEvalBaseline(input.store) : null;
    if (latest?.artifact.resultHash !== record.artifact.resultHash) {
      publishEvalBaseline(input.store, record.artifact, { resetLineage: record.resetLineage });
    }
    if (regressionFile) {
      try { await deliverPendingRegressionReports(input.store, reporter); }
      catch (error) { logSlackFailure(error); }
    }
    unlinkSync(file);
    completed.push(file);
  }
  return completed;
}

function replaceRegressionDelivery(file: string, record: RegressionDeliveryRecord): void {
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  renameSync(temporary, file);
}

/**
 * Deliver pending notices once. A process or acknowledgement failure after the
 * attempt begins remains `attempting` and is never replayed without manual
 * reconciliation because the Slack MCP schema has no idempotency key.
 */
export async function deliverPendingRegressionReports(store: string,
  reporter: NightlyRegressionReporter): Promise<string[]> {
  if (!existsSync(store)) return [];
  const delivered: string[] = [];
  const files = readdirSync(store).filter((name) =>
    /^eval-t2-regression-[a-f0-9]{12}\.json$/.test(name)).sort();
  for (const name of files) {
    const file = join(store, name);
    let record: RegressionDeliveryRecord;
    try { record = JSON.parse(readFileSync(file, "utf8")) as RegressionDeliveryRecord; }
    catch { throw new Error("eval-regression-delivery-malformed"); }
    const deliveryValid = record.schemaVersion === 1
      ? ["pending", "sent"].includes(record.delivery)
      : record.schemaVersion === 2 && ["pending", "attempting", "sent"].includes(record.delivery);
    if (!deliveryValid ||
        !record.notice || !Array.isArray(record.notice.cases) ||
        !Array.isArray(record.notice.expiredQuarantine) ||
        (record.notice.cases.length === 0 && record.notice.expiredQuarantine.length === 0)) {
      throw new Error("eval-regression-delivery-invalid");
    }
    if (record.delivery !== "pending") continue;
    // The machine-wide heavy slot serializes nightly delivery. This atomic
    // journal transition is therefore the sole durable ownership boundary:
    // a crash before rename is safely pending; a crash after rename is an
    // ambiguous attempt that must not be replayed.
    const attempting: RegressionDeliveryRecord = { ...record, schemaVersion: 2,
      delivery: "attempting",
      attemptedAt: new Date().toISOString() };
    replaceRegressionDelivery(file, attempting);
    try {
      await reporter.report(record.notice);
    } catch (error) {
      if (isRetrySafeSlackFailure(error)) {
        replaceRegressionDelivery(file, { ...record, schemaVersion: 2,
          delivery: "pending", attemptedAt: null });
      }
      throw error;
    }
    process.stdout.write("VIBE_NIGHTLY_SLACK_POSTED\n");
    const sent: RegressionDeliveryRecord = { ...attempting, delivery: "sent",
      deliveredAt: new Date().toISOString() };
    replaceRegressionDelivery(file, sent);
    delivered.push(file);
  }
  return delivered;
}

/** Execute one nightly wave. Cloud callers supply a separate dispatcher for each runtime. */
export type NightlySuiteRunner = (input: LocalEvalOptions & {
  selectedCases: string[]; runtimes: EvalRuntime[]; wave: string;
}) => Promise<LocalEvalResult>;

/** Run one complete dual-runtime T2 pass and retry only failures twice. */
export async function runT2Evals(input: Omit<LocalEvalOptions, "selectedCases" | "deterministicOnly" |
  "snapshotMode" | "runtimes"> & { ghExecutable: string },
commands: EvalCommands = new SystemEvalCommands(),
reporter?: NightlyRegressionReporter,
writeOutput: (text: string) => unknown = (text) => process.stdout.write(text),
runSuite: NightlySuiteRunner = async (options) => (await runLocalEvals(options, commands)).result): Promise<{
    result: EvalBaselineArtifact; jsonFile: string; skipped: boolean;
    claudeKeptFolders: ClaudeKeptFolders;
    regressionReportFile: string | null;
    lineageReset: boolean;
    lineageReason: string | null;
  }> {
  const deliveryReporter = reporter ?? new SlackNightlyRegressionReporter(input.claudeExecutable);
  requireCleanT2Snapshot(input.repo, input.pluginSha);
  mkdirSync(input.outputDir, { recursive: true });
  await recoverPendingNightlyPublications({ store: input.outputDir, repo: input.repo,
    ghExecutable: input.ghExecutable }, deliveryReporter);
  try { await deliverPendingRegressionReports(input.outputDir, deliveryReporter); }
  catch (error) { logSlackFailure(error); }
  const existing = existsSync(join(input.outputDir, "eval-t2-latest.json"))
    ? resolveLatestEvalBaseline(input.outputDir) : null;
  const metadataRoot = join(input.runRoot, "metadata");
  const metadataSnapshot = snapshotPluginsAtHead(input.repo, input.pluginSha,
    existsSync(metadataRoot) ? mkdtempSync(`${metadataRoot}-`) : metadataRoot);
  const catalog = evalCaseCatalog(metadataSnapshot.vibeDir);
  const catalogChanged = existing ? catalog.length !== existing.artifact.cases.length ||
    catalog.some((item) => {
      const prior = existing.artifact.cases.find((candidate) => candidate.id === item.id);
      return !prior || prior.contentHash !== item.contentHash ||
        prior.deterministic !== item.deterministic || prior.kind !== item.kind;
    }) : true;
  const quarantineStatus = evalQuarantineStatus();
  const currentQuarantine = quarantineStatus.entries;
  const currentModels = !existing || evalBaselineModelsMatchPolicy(existing.artifact);
  if (existing) {
    const ancestry = spawnSync("git", ["-C", input.repo, "merge-base", "--is-ancestor",
      existing.artifact.pluginSha, input.pluginSha]);
    if (ancestry.status !== 0) throw new Error("eval-t2-baseline-not-ancestor");
    let scope;
    try {
      scope = classifyVibeChangeScopeBetween(input.repo, existing.artifact.pluginSha, input.pluginSha);
    } catch { throw new Error("eval-t2-change-detection-failed"); }
    if (scope.behaviorFiles.length === 0 && currentModels && !catalogChanged) {
      const reconciled = reconcileEvalBaselineQuarantine(existing.artifact, currentQuarantine);
      const jsonFile = reconciled === existing.artifact
        ? existing.file : publishEvalBaseline(input.outputDir, reconciled);
      if (quarantineStatus.expired.length) {
        const publicationFile = join(input.outputDir,
          `eval-t2-publication-${input.pluginSha.slice(0, 12)}.json`);
        const publication: NightlyPublicationRecord = { schemaVersion: 1, artifact: reconciled,
          resetLineage: false, lastGreenSha: existing.index.latestGreenFile
            ? resolveLastGreenEvalBaseline(input.outputDir)?.pluginSha ?? null : null,
          regressions: [], expiredQuarantine: quarantineStatus.expired };
        writeFileSync(publicationFile, `${JSON.stringify(publication, null, 2)}\n`,
          { flag: "wx", mode: 0o600 });
        await recoverPendingNightlyPublications({ store: input.outputDir, repo: input.repo,
          ghExecutable: input.ghExecutable }, deliveryReporter);
      }
      return { result: reconciled, jsonFile, skipped: true,
        claudeKeptFolders: { reported: 0, removed: 0, remaining: [] },
        regressionReportFile: null, lineageReset: false, lineageReason: null };
    }
  }
  const pluginVersion = manifestVersion(metadataSnapshot.vibeDir);
  const pluginTreeSha = spawnSync("git", ["-C", input.repo, "rev-parse", `${input.pluginSha}^{tree}`],
    { encoding: "utf8" }).stdout.trim();
  if (!/^[a-f0-9]{40}$/.test(pluginTreeSha)) throw new Error("eval-t2-tree-invalid");
  const previous = currentModels ? existing?.artifact : undefined;
  const results: LocalEvalResult[] = [];
  // Each run reports its kept sandboxes here, so a run that throws is still counted.
  const keptByRun: ClaudeKeptFolders[] = [];
  const runInput = { ...input, onClaudeFailureEvidence: (line: string) => writeOutput(`${line}\n`),
    onClaudeKeptFolders: (kept: ClaudeKeptFolders) => { keptByRun.push(kept); } };
  const checkpointRoot = join(input.outputDir, ".nightly-checkpoints", input.pluginSha,
    existing?.artifact.resultHash ?? "first");
  const runWave = (wave: string, selectedCases: string[], runtimes: EvalRuntime[]) => {
    const root = join(input.runRoot, wave);
    return runSuite({ ...runInput, selectedCases, runtimes, wave,
      runRoot: existsSync(root) ? join(mkdtempSync(`${root}-`), wave) : root,
      checkpointRoot: join(checkpointRoot, wave),
      deterministicOnly: false, snapshotMode: "head", concurrency: EVAL_POLICY.concurrency });
  };
  let claudeKeptFolders: ClaudeKeptFolders = sumClaudeKeptFolders([]);
  try {
    const initial = await runWave("run-1", catalog.map((item) => item.id), ["claude", "codex"]);
    results.push(initial);
    const pending = new Map<EvalRuntime, string[]>((['claude', 'codex'] as EvalRuntime[]).map((runtime) =>
      [runtime, failedCases(initial, runtime)]));
    for (let wave = 0; wave < EVAL_POLICY.failureReruns &&
        [...pending.values()].some((ids) => ids.length > 0); wave += 1) {
      const launches = (["claude", "codex"] as const).flatMap((runtime) => {
        const selected = pending.get(runtime) ?? [];
        return selected.length ? [runWave(`retry-${wave + 1}-${runtime}`, selected,
          [runtime]).then((result) => ({ runtime, result }))] : [];
      });
      // Wait for every retry before failing, so a Claude retry still running
      // when its sibling is rejected has its kept sandboxes counted.
      const reruns = await Promise.allSettled(launches);
      const rejected = reruns.find((item): item is PromiseRejectedResult => item.status === "rejected");
      if (rejected) throw rejected.reason;
      for (const rerun of reruns) {
        if (rerun.status !== "fulfilled") continue;
        results.push(rerun.value.result);
        pending.set(rerun.value.runtime, failedCases(rerun.value.result, rerun.value.runtime));
      }
    }
  } finally {
    // Printed once, before the baseline is built and also when a run threw.
    claudeKeptFolders = sumClaudeKeptFolders(keptByRun);
    for (const line of keptSandboxLogLines(claudeKeptFolders)) writeOutput(`${line}\n`);
  }
  requireCleanT2Snapshot(input.repo, input.pluginSha);
  const result = buildEvalBaseline({ results, catalog, pluginVersion, pluginTreeSha, previous });
  for (const unavailable of unavailableNightlyCases(result)) {
    process.stdout.write(`VIBE_NIGHTLY_CASE_UNAVAILABLE runtime=${unavailable.runtime} ` +
      `case=${unavailable.case} reason=${unavailable.reason}\n`);
  }
  const lastGreen = existing && currentModels ? resolveLastGreenEvalBaseline(input.outputDir) : null;
  const regressions = [...new Map([
    ...(lastGreen ? confirmedNightlyRegressions(lastGreen, result) : []),
    ...deterministicNightlyFailures(result),
  ].map((item) => [`${item.runtime}:${item.case}`, item])).values()]
    .sort((left, right) => `${left.runtime}:${left.case}`.localeCompare(`${right.runtime}:${right.case}`));
  const publicationFile = join(input.outputDir,
    `eval-t2-publication-${input.pluginSha.slice(0, 12)}.json`);
  const publication: NightlyPublicationRecord = { schemaVersion: 1, artifact: result,
    resetLineage: !currentModels, lastGreenSha: lastGreen?.pluginSha ?? null, regressions,
    expiredQuarantine: quarantineStatus.expired };
  writeFileSync(publicationFile, `${JSON.stringify(publication, null, 2)}\n`,
    { flag: "wx", mode: 0o600 });
  await recoverPendingNightlyPublications({ store: input.outputDir, repo: input.repo,
    ghExecutable: input.ghExecutable }, deliveryReporter);
  const jsonFile = join(input.outputDir, evalBaselineFileName(result));
  const regressionReportFile = regressions.length || quarantineStatus.expired.length
    ? join(input.outputDir, `eval-t2-regression-${input.pluginSha.slice(0, 12)}.json`) : null;
  return { result, jsonFile, skipped: false, claudeKeptFolders, regressionReportFile,
    lineageReset: !currentModels,
    lineageReason: currentModels ? null :
      `model-policy-changed:` +
      `claude=${existing?.artifact.models.claude ?? "none"}/${EVAL_POLICY.claudeModel},` +
      `claudeJudge=${existing?.artifact.models.claudeJudge ?? "none"}/${EVAL_POLICY.claudeJudgeModel},` +
      `codex=${existing?.artifact.models.codex ?? "none"}/${result.models.codex},` +
      `codexJudge=${existing?.artifact.models.codexJudge ?? "none"}/${EVAL_POLICY.codexJudgeModel}` };
}

/** Combine the ordinary edition groups without hiding an invalid group. */
function mergeOrdinaryRecords(runtime: EvalRuntime, records: EvalRuntimeRecord[],
  ordinary: string[]): EvalRuntimeRecord {
  const invalid = records.find((item) => item.invalidReason || !item.result);
  if (invalid) return invalid;
  const merged = records.map((item) => item.result!).reduce<EvalSuiteResult | null>((left, right) =>
    left ? mergeEvalSuiteResults(left, right, [...left.cases, ...right.cases].map((item) => item.id)) : right,
  null)!;
  if (merged.cases.length !== ordinary.length) throw new Error(`eval-${runtime}-arm-coverage-mismatch`);
  return { runtime, exitCode: merged.failed === 0 ? 0 : 1, result: merged, invalidReason: null };
}
