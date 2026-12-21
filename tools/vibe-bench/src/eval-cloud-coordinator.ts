import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { cloudNightlyDate, collectCloudNightlyWave, readCloudNightlyHalf,
  writeCloudNightlyResult } from "./eval-cloud-nightly.ts";
import type { CloudNightlyHalf } from "./eval-cloud-nightly.ts";
import type { NightlySuiteRunner } from "./eval-driver.ts";
import type { EvalRuntime } from "./eval-policy.ts";
import { runOwnedProcess } from "./owned-process.ts";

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
    if (exitCode !== 0) return "failed";
    return readCloudNightlyHalf(request.resultPath);
  };
}
