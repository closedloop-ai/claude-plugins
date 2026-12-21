import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { buildLocalEvalReport, finalizeLocalEval, verifyLocalEvalHash } from "./eval-collector.ts";
import type { EvalRuntimeRecord, LocalEvalResult } from "./eval-collector.ts";
import type { EvalRuntime } from "./eval-policy.ts";

/** Provider-reported terminal failures, separate from model and grader outcomes. */
export type CloudNightlyHalf = LocalEvalResult | "timed-out" | "failed" | "artifact-invalid";

/** Configure this schedule on the coordinator only. Runtime jobs are dispatched by it. */
export const CLOUD_NIGHTLY_SCHEDULE = { cron: "0 2 * * *", timeZone: "America/Chicago" } as const;

const nightlyDate = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "2-digit",
  day: "2-digit", timeZone: CLOUD_NIGHTLY_SCHEDULE.timeZone });

/** Use the scheduled Central date as the identity shared by both halves and their result. */
export function cloudNightlyDate(runAt: string): string {
  const date = new Date(runAt);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== runAt) {
    throw new Error("eval-cloud-nightly-start-invalid");
  }
  const fields = Object.fromEntries(nightlyDate.formatToParts(date).map(({ type, value }) => [type, value]));
  return `${fields.year}-${fields.month}-${fields.day}`;
}

interface CloudNightlyResults {
  pluginSha: string;
  selectedCases: string[];
  createdAt: string;
  wallMs: number;
  halves: Partial<Record<EvalRuntime, CloudNightlyHalf>>;
}

/** Combine the two provider results without counting infrastructure failures as observations. */
export function combineCloudNightlyHalves(input: CloudNightlyResults): LocalEvalResult {
  return collectCloudNightlyWave(input, ["claude", "codex"]);
}

/** A retry wave has only the runtimes dispatched for that exact selection. */
export function collectCloudNightlyWave(input: CloudNightlyResults, expected: EvalRuntime[]): LocalEvalResult {
  const selectedCases = [...input.selectedCases].sort();
  if (!selectedCases.length) throw new Error("eval-cloud-nightly-cases-missing");
  const runtimes = expected.map((runtime): EvalRuntimeRecord => {
    const half = input.halves[runtime];
    const invalid = (reason: string): EvalRuntimeRecord => ({
      runtime, exitCode: 1, result: null, invalidReason: `eval-cloud-half-${reason}`,
    });
    if (half === undefined) return invalid("missing");
    if (typeof half === "string") return invalid(half);
    try {
      verifyLocalEvalHash(half);
      const [record] = half.runtimes;
      if (half.schemaVersion !== 1 || half.pluginSha !== input.pluginSha || half.deterministicOnly ||
          half.runtimes.length !== 1 || record?.runtime !== runtime ||
          half.selectedCases.join("\0") !== selectedCases.join("\0")) {
        return invalid("identity-mismatch");
      }
      return record.invalidReason
        ? { ...record, exitCode: 1, result: null }
        : finalizeLocalEval(half).runtimes[0]!;
    } catch {
      return invalid("artifact-invalid");
    }
  });
  return finalizeLocalEval({ pluginSha: input.pluginSha, selectedCases, createdAt: input.createdAt,
    wallMs: input.wallMs, deterministicOnly: false, runtimes });
}

/** Treat an absent provider artifact as missing and preserve explicit transport failures. */
export function readCloudNightlyHalf(source: string): CloudNightlyHalf | undefined {
  if (source === "timed-out" || source === "failed") return source;
  try {
    const file = lstatSync(source, { throwIfNoEntry: false });
    if (!file) return undefined;
    if (!file.isFile()) return "artifact-invalid";
    const result: unknown = JSON.parse(readFileSync(source, "utf8"));
    return result !== null && typeof result === "object" ? result as LocalEvalResult : "artifact-invalid";
  } catch {
    return "artifact-invalid";
  }
}

/** Persist the combined file even when a runtime failed; return the existing report format. */
export function writeCloudNightlyResult(file: string, result: LocalEvalResult): string {
  verifyLocalEvalHash(result);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx", mode: 0o600, flush: true });
    linkSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
  return buildLocalEvalReport(result);
}
