import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { redactSecrets } from "../../../plugins/vibe/lib/vibe/scripts/secret-redaction.mjs";
import { privateTextProblem } from "./private-artifact.ts";

const CLAUDE_FAILURE_EVIDENCE = "VIBE_NIGHTLY_CLAUDE_FAILURE_EVIDENCE ";
const UNCLASSIFIED_RUN_ERROR = "run-error:other";
export const CLAUDE_UNCLASSIFIED_FAILURE_PREFIX = "VIBE_CLAUDE_UNCLASSIFIED_FAILURE ";
const PARTIAL_REASONS = new Set(["auth_failed", "cost_ceiling", "interrupted"]);

/** The two local artifacts retained for one failed native Claude run. */
export interface ClaudeFailureEvidence {
  claudeResultPath: string;
  claudeProcessLogPath: string;
}

/** Return the native failure sentinel using only a numeric schema version or a known partial reason. */
export function claudeNativeFailure(version: unknown, partial: unknown, reason: unknown): string | null {
  if (version !== 1 || (partial !== true && partial !== false)) {
    return "eval-claude-schema:" + (Number.isSafeInteger(version) ? String(version) : "unknown");
  }
  if (partial === false) return null;
  return "eval-claude-partial:" + (typeof reason === "string" && PARTIAL_REASONS.has(reason) ? reason : "unknown");
}

/** Identify the exact native sentinels that may carry evidence and preserve their spelling. */
export function isClaudeNativeFailure(reason: string): boolean {
  const [kind, detail, extra] = reason.split(":");
  if (!detail || extra !== undefined) return false;
  if (kind === "eval-claude-schema") return detail === "unknown" || /^-?\d+$/.test(detail);
  return kind === "eval-claude-partial" && (detail === "unknown" || PARTIAL_REASONS.has(detail));
}

/** The fixed classes used in result and publication records. */
export type ClaudeFailureClass = "not-logged-in" | "usage-limit" | "timeout" | "other";

/** Classify a failed Claude process's or run's text. */
export function claudeFailureClass(text: string): ClaudeFailureClass {
  if (/\b(?:ETIMEDOUT|timed out|timeout)\b/i.test(text)) return "timeout";
  if (/not logged in|please run \/login|authentication[_ -]error|\bunauthorized\b|\bHTTP 401\b/i.test(text)) return "not-logged-in";
  if (/(?:usage|rate|weekly|session)[_ -]limit|limit reached|\bHTTP 429\b/i.test(text)) return "usage-limit";
  return "other";
}

/** A native max-turns terminal result is a case failure, independent of provider health. */
export function claudeRunHitTurnLimit(run: Record<string, unknown>, maxTurns: unknown): boolean {
  if (run.passed !== false || !Number.isSafeInteger(maxTurns) || typeof run.error !== "string") return false;
  const reached = /\bReached maximum number of turns \((\d+)\)/i.exec(run.error);
  return !!reached && Number(reached[1]) === maxTurns;
}

/** Why one Claude eval run has no usable verdict, or null: which of the three causes, its class and its case. */
export function claudeRunIncomplete(run: Record<string, unknown>, caseName: unknown,
  onUnclassifiedRunError?: (detail: string) => void): string | null {
  const detail = run.error == null ? null : typeof run.error === "string" ? run.error : JSON.stringify(run.error);
  const cause = detail !== null
    ? "run-error:" + claudeFailureClass(detail)
    : typeof run.passed !== "boolean" ? "no-verdict" : run.skippedPaidGraders !== false ? "paid-graders-skipped" : null;
  if (!cause) return null;
  if (cause === UNCLASSIFIED_RUN_ERROR && detail !== null) onUnclassifiedRunError?.(detail);
  const name = typeof caseName === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(caseName) && !privateTextProblem(caseName)
    ? caseName : "unnamed-case";
  return `eval-claude-run-incomplete:${cause}:${name}`;
}

function redactedTail(output: string): string[] {
  return redactSecrets(stripVTControlCharacters(output)).trimEnd().split(/\r\n?|\n/).slice(-8)
    .filter(Boolean).map((line) => line.length > 240 ? `…${line.slice(-239)}` : line);
}

/** Format bounded stderr evidence. The exit and signal belong to the outer CLI, not the case process. */
export function claudeUnclassifiedFailureLine(cli: { exitCode?: number | null; signal?: NodeJS.Signals | null;
  stdout: string; stderr: string }, nativeError: string): string {
  return CLAUDE_UNCLASSIFIED_FAILURE_PREFIX + JSON.stringify({
    cliExitCode: cli.exitCode ?? null,
    cliSignal: cli.signal ?? null,
    stdoutTail: redactedTail(cli.stdout),
    stderrTail: redactedTail(cli.stderr),
    nativeErrorTail: redactedTail(nativeError),
  });
}

/** Render a paired evidence line only after both fixed output paths have been retained. */
export function retainedClaudeFailureEvidenceLine(runRoot: string): string | null {
  const root = resolve(runRoot);
  const evidence = { claudeResultPath: join(root, "claude", "result.json"),
    claudeProcessLogPath: join(root, "claude-process.log") };
  return Object.values(evidence).every(existsSync) ? CLAUDE_FAILURE_EVIDENCE + JSON.stringify(evidence) : null;
}

/** Accept a machine-log evidence line only when both files name the same absolute run directory. */
export function readClaudeFailureEvidence(line: string): ClaudeFailureEvidence | null {
  if (!line.startsWith(CLAUDE_FAILURE_EVIDENCE)) return null;
  try {
    const row = JSON.parse(line.slice(CLAUDE_FAILURE_EVIDENCE.length)) as Partial<ClaudeFailureEvidence> | null;
    if (!row || typeof row !== "object" || Object.keys(row).length !== 2) return null;
    const { claudeResultPath, claudeProcessLogPath } = row;
    if (typeof claudeResultPath !== "string" || typeof claudeProcessLogPath !== "string" ||
        !isAbsolute(claudeResultPath) || /[\x00-\x1f\x7f]/.test(claudeResultPath + claudeProcessLogPath)) return null;
    const root = dirname(dirname(claudeResultPath));
    if (claudeResultPath !== join(root, "claude", "result.json") ||
        claudeProcessLogPath !== join(root, "claude-process.log")) return null;
    return { claudeResultPath, claudeProcessLogPath };
  } catch {
    return null;
  }
}
