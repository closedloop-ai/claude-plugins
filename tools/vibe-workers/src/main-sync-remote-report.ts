import { MainSyncError, remoteCheckReportSchema } from "./main-sync-contracts.js";
import { digest } from "./main-sync-state.js";
import type { ValidationWitness } from "./main-sync-validation-contracts.js";
import type { z } from "zod";

// The one set of checks a report from another machine passes: the import that records it runs them, and so does the
// cloud reader that takes the main sync lane's outcome from the pushed report.
type RemoteReport = z.infer<typeof remoteCheckReportSchema>;
type Matrix = { commands: { argv: string[]; bindings?: Record<string, string>; cwd?: string }[]; e2eLimitations: unknown };
type Expected = Matrix & { witness: ValidationWitness };

function commandIdentity(item: Matrix["commands"][number]) {
  return { argv: item.argv, ...(item.bindings ? { bindings: item.bindings } : {}), ...(item.cwd ? { cwd: item.cwd } : {}) };
}

/** The same commands in the same order, with the same E2E limitations. */
export function sameMatrix(expected: Matrix, actual: Matrix) {
  return JSON.stringify(expected.commands.map(commandIdentity)) === JSON.stringify(actual.commands.map(commandIdentity))
    && JSON.stringify(expected.e2eLimitations) === JSON.stringify(actual.e2eLimitations);
}

/** The report ran this tree, these inputs and this whole matrix, and every check passed. The error of a failing check carries that check. */
export function verifyReportScope({ validation }: RemoteReport, { witness, commands, e2eLimitations }: Expected) {
  if (validation.treeSha !== witness.treeSha) throw new MainSyncError("Remote check report names another tree than committed HEAD", "NEEDS_CHANGE");
  if (validation.inputSha256 !== witness.inputSha256) throw new MainSyncError("Remote check report names other committed inputs", "NEEDS_CHANGE");
  if (!sameMatrix({ commands, e2eLimitations }, validation)) {
    throw new MainSyncError("Remote check report ran another matrix than this session's recipe", "NEEDS_CHANGE");
  }
  const failedCheck = validation.commands.find((command) => command.exitCode !== 0);
  if (failedCheck) {
    throw Object.assign(new MainSyncError(`Remote check report has a failing check: ${failedCheck.argv.join(" ")} (exit ${failedCheck.exitCode})`, "NEEDS_CHANGE"),
      { failedCheck });
  }
}

/** The report ran this exact commit under this witness, and each command's log matches its digest. */
export function verifyReportProof(report: RemoteReport, { witness: expected }: Pick<Expected, "witness">) {
  const { validation, witness } = report;
  if (validation.headSha !== expected.headSha) throw new MainSyncError("Remote check report ran another commit than committed HEAD", "NEEDS_CHANGE");
  if (!witness || (Object.keys(expected) as (keyof ValidationWitness)[]).some((key) => witness[key] !== expected[key])) {
    throw new MainSyncError("Remote check report is bound to another validation witness", "NEEDS_CHANGE");
  }
  if (validation.commands.some((command) => command.logText === undefined || digest(Buffer.from(command.logText)) !== command.sha256)) {
    throw new MainSyncError("Remote command log does not match its digest", "NEEDS_CHANGE");
  }
}

/** Every check on a report no code has parsed yet; the proof comes first, so only this witness's own report can name a failing check. */
export function verifyRemoteReport(raw: unknown, expected: Expected) {
  const parsed = remoteCheckReportSchema.safeParse(raw);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    throw new MainSyncError(`Remote check report is damaged: ${issue ? `${issue.path.join(".")}: ${issue.message}` : "unreadable"}`, "NEEDS_CHANGE");
  }
  verifyReportProof(parsed.data, expected);
  verifyReportScope(parsed.data, expected);
}
