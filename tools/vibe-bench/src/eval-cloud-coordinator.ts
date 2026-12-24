import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import type { Stats } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { cloudNightlyDate, collectCloudNightlyWave, readCloudNightlyHalf,
  writeCloudNightlyResult } from "./eval-cloud-nightly.ts";
import type { CloudNightlyHalf } from "./eval-cloud-nightly.ts";
import { runLocalEvals } from "./eval-driver.ts";
import type { LocalEvalOptions, NightlySuiteRunner } from "./eval-driver.ts";
import type { LocalEvalResult } from "./eval-collector.ts";
import type { EvalRuntime } from "./eval-policy.ts";
import { EVAL_POLICY } from "./eval-policy.ts";
import { runOwnedProcess } from "./owned-process.ts";
import { acquireLedgerLock } from "../../../plugins/vibe/lib/fleet-orchestrator/scripts/helpers.mjs";

const DISPATCH_DEADLINE_MS = 100 * 60_000;

/** Expected input and output for one authenticated provider's dispatch adapter. */
export interface CloudNightlyDispatch {
  runtime: EvalRuntime;
  repo: string;
  pluginSha: string;
  selectedCases: readonly string[];
  scheduledAt: string;
  runDate: string;
  wave: string;
  resultPath: string;
  deadline: number;
  signal?: AbortSignal;
}

type Dispatch = (request: CloudNightlyDispatch) => Promise<CloudNightlyHalf | undefined>;

/** The same pinned, single-runtime command is used by either provider adapter. */
export function cloudNightlyHalfCommand(runtime: EvalRuntime, commit: string,
  artifact: string, cases: readonly string[]): string {
  if (!/^[a-f0-9]{40}$/.test(commit) || !/^vibe-nightly-half-[a-z0-9-]+\.json$/.test(artifact) ||
      !cases.length || new Set(cases).size !== cases.length ||
      (cases.join(" ") !== "--all" && cases.some((id) => !/^[a-z0-9][a-z0-9-]+$/.test(id)))) {
    throw new Error("eval-cloud-half-input-invalid");
  }
  const command = ["node", "--experimental-strip-types", "tools/vibe-bench/src/cli.ts", "eval-cloud-half",
    runtime, commit, artifact, ...cases].join(" ");
  if (command.length > 1000) throw new Error("eval-cloud-half-arguments-too-long");
  return command;
}

/** Claude validation can return the exact result as a verified result-only commit. */
export function claudeNightlyRequest(worktree: string, branch: string, commit: string,
  resultBranch: string, cases: readonly string[]) {
  const path = "vibe-nightly-half-claude.json";
  return { repository: "closedloop-ai/claude-plugins", worktree, branch, commit,
    provider: "claude" as const, model: EVAL_POLICY.claudeModel, maxWallMs: DISPATCH_DEADLINE_MS,
    lanes: [{ name: "nightly-claude", command: cloudNightlyHalfCommand("claude", commit, path, cases) }],
    resultArtifact: { path, branch: resultBranch } };
}

/** Run one hosted runtime and write its normalized result before signaling incompleteness. */
export async function runCloudNightlyHalf(input: { repo: string; runtime: EvalRuntime; pluginSha: string;
  artifact: string; cases: string[] },
run: (options: LocalEvalOptions) => Promise<{ result: LocalEvalResult }> = runLocalEvals): Promise<string> {
  cloudNightlyHalfCommand(input.runtime, input.pluginSha, input.artifact, input.cases);
  const destination = join(input.repo, input.artifact);
  if (lstatSync(destination, { throwIfNoEntry: false })) throw new Error("eval-cloud-half-result-exists");
  const scratch = mkdtempSync(join(tmpdir(), "vibe-nightly-half-"));
  const runRoot = join(scratch, "run");
  let temp: Stats | undefined;
  try {
    const { result } = await run({ providerWorker: true, repo: input.repo, pluginSha: input.pluginSha,
      runRoot, outputDir: join(scratch, "result"),
      claudeExecutable: "claude", codexExecutable: "codex", uvExecutable: "uv",
      runtimes: [input.runtime], selectedCases: input.cases.join(" ") === "--all" ? undefined : input.cases,
      onClaudeTempBeforeCleanup: (stat) => { temp = stat; } });
    writeCloudNightlyResult(destination, result);
    const record = result.runtimes[0];
    if (!record?.result || record.invalidReason || (record.result.unavailable ?? 0) > 0) {
      throw new Error(`eval-cloud-half-incomplete:${record?.invalidReason ?? "case-results-unavailable"}`);
    }
    const summary = `VIBE_CLOUD_NIGHTLY_HALF ${input.runtime} ${result.wallMs}ms ${input.artifact}`;
    if (input.runtime !== "claude" || input.cases.length !== 1 || input.cases[0] === "--all") return summary;
    const item = record.result.cases[0]!;
    return `${summary}\nVIBE_CLOUD_NIGHTLY_CASE ${JSON.stringify({
      id: item.id, passed: item.passed, judgeModel: EVAL_POLICY.claudeJudgeModel, nativeGraders: nativeClaudeGraders(runRoot, item.id),
    })}`;
  } catch (error) {
    if (input.runtime !== "claude") throw error;
    if (!temp) {
      try { temp = lstatSync(join(runRoot, "claude-temp"), { throwIfNoEntry: false }); }
      catch { /* Keep the original error if the directory cannot be inspected. */ }
    }
    const uid = process.getuid?.() ?? "unknown";
    const mode = temp ? (temp.mode & 0o7777).toString(8).padStart(4, "0") : "unavailable";
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${message}\nVIBE_CLAUDE_TEMP owner_uid=${temp?.uid ?? "unavailable"} mode=${mode} lane_uid=${uid}`);
  }
}

/** Include only native grader names and booleans in a single-case cloud receipt. */
function nativeClaudeGraders(runRoot: string, id: string): Array<{ name: string; passed: boolean }> {
  try {
    const result = JSON.parse(readFileSync(join(runRoot, "claude", "result.json"), "utf8")) as {
      cases: Array<{ name: string; arms: { with: Array<{ graders: Array<{
        name: string; passed: boolean; scored?: boolean;
      }> }> } }>;
    };
    const graders = result.cases.find((item) => item.name === id)?.arms.with[0]?.graders ?? [];
    return graders.filter(({ name, passed, scored }) => typeof name === "string" && /^[a-z0-9-]{1,64}$/.test(name) &&
      typeof passed === "boolean" && scored !== false).map(({ name, passed }) => ({ name, passed }));
  } catch { return []; }
}

/** One coordinator at a time dispatches for a results checkout. A lock whose owner has ended is taken over. */
export async function withCloudNightlyLock<T>(outputDir: string, run: () => Promise<T>, waitMs = 5_000): Promise<T> {
  mkdirSync(outputDir, { recursive: true });
  let release: () => void;
  try { release = await acquireLedgerLock(outputDir, { file: ".eval-cloud-run.lock", waitMs }); }
  catch (error) {
    if (!/lock remained active/.test(String(error))) throw error;
    throw new Error("eval-cloud-run-already-running", { cause: error });
  }
  try { return await run(); } finally { release(); }
}

/** Call only the requested provider for each runtime and retain every combined wave. */
export function cloudNightlySuite(scheduledAt: string,
  providers: Record<EvalRuntime, Dispatch>): NightlySuiteRunner {
  const date = cloudNightlyDate(scheduledAt);
  return async (input) => {
    const started = Date.now();
    const deadline = Math.min(input.deadline ?? Infinity, started + DISPATCH_DEADLINE_MS);
    const runRoot = resolve(input.runRoot);
    const wave = input.wave;
    const stem = join(input.outputDir, `eval-cloud-${date}-${input.pluginSha.slice(0, 12)}-${wave}`);
    const file = existsSync(`${stem}.json`) ? `${stem}-${randomUUID()}.json` : `${stem}.json`;
    mkdirSync(runRoot, { recursive: true, mode: 0o700 });
    const identity = { pluginSha: input.pluginSha, selectedCases: input.selectedCases,
      createdAt: new Date(started).toISOString() };
    const entries = await Promise.allSettled(input.runtimes.map(async (runtime) => {
      const checkpoint = input.checkpointRoot && join(input.checkpointRoot, date, `cloud-${runtime}.json`);
      const complete = (half: CloudNightlyHalf | undefined) => collectCloudNightlyWave({ ...identity,
        wallMs: Date.now() - started, halves: { [runtime]: half } }, [runtime]);
      if (checkpoint && existsSync(checkpoint)) {
        const saved = complete(readCloudNightlyHalf(checkpoint));
        if (saved.runtimes[0]?.invalidReason !== null) throw new Error("eval-cloud-checkpoint-invalid");
        return [runtime, saved] as const;
      }
      let half: CloudNightlyHalf | undefined;
      try {
        half = await providers[runtime]({ runtime, repo: input.repo, pluginSha: input.pluginSha,
          selectedCases: input.selectedCases, scheduledAt, runDate: date, wave,
          resultPath: join(runRoot, `${runtime}.json`), deadline, signal: input.signal });
      } catch (error) {
        half = error instanceof Error && error.message === "benchmark-batch-budget-exhausted"
          ? "timed-out" : "failed";
      }
      const collected = complete(half);
      if (checkpoint && collected.runtimes[0]?.invalidReason === null) {
        mkdirSync(dirname(checkpoint), { recursive: true, mode: 0o700 });
        writeCloudNightlyResult(checkpoint, collected);
      }
      return [runtime, half] as const;
    }));
    const halves = Object.fromEntries(entries.map((entry, index) => {
      if (entry.status === "fulfilled") return entry.value;
      return [input.runtimes[index], "artifact-invalid"] as const;
    }));
    const result = collectCloudNightlyWave({ ...identity,
      wallMs: Date.now() - started, halves }, input.runtimes);
    writeCloudNightlyResult(file, result);
    return result;
  };
}

/** Invoke an authenticated provider adapter directly. Its stdout is never an eval artifact. */
export function cloudNightlyCommand(executable: string): Dispatch {
  if (!isAbsolute(executable)) throw new Error("eval-cloud-dispatch-executable-must-be-absolute");
  return async (request) => {
    const { exitCode } = await runOwnedProcess(executable, [request.runtime, request.pluginSha,
      request.scheduledAt, request.runDate, request.wave, request.resultPath, ...request.selectedCases], {
      cwd: request.repo, deadline: request.deadline, signal: request.signal,
    });
    if (exitCode === 124) return "timed-out";
    if (exitCode === 0) return readCloudNightlyHalf(request.resultPath);
    // The eval entrypoint writes the normalized incomplete result before exiting 1.
    return exitCode === 1 ? readCloudNightlyHalf(request.resultPath) ?? "failed" : "failed";
  };
}
