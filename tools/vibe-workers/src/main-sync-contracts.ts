import { isAbsolute } from "node:path";
import { z } from "zod";
import { identifierSchema, workerIdSchema } from "./contracts.js";
import { ciRunLocatorSchema, recordActionSchema, requestContinuationSchema } from "./record-context.js";
import { validationCommitSchema, validationWitnessSchema, storedValidationRecipeSchema } from "./main-sync-validation-contracts.js";

export const mainSyncPurposeSchema = z.enum(["build", "handoff"]);
export const commitSchema = validationCommitSchema;
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const originFileSchema = z.object({ path: z.string().min(1).max(2048).refine((path) => !path.startsWith("/")
  && !path.includes("\\") && !path.includes("\0") && !path.split("/").includes("..")),
  bytes: z.number().int().nonnegative().max(128 * 1024 * 1024), sha256: digestSchema,
  mode: z.literal("100644") }).strict();
export const producerInputSchema = originFileSchema.extend({ mode: z.enum(["100644", "100755"]) });
export const canonicalRelativeSchema = z.string().min(1).max(2048).refine((path) => !path.startsWith("/")
  && !path.includes("\\") && !path.includes("\0") && !path.split("/").some((part) => !part || part === "." || part === ".."));
export const packageOwnerSchema = z.object({ path: canonicalRelativeSchema, name: z.string().min(1).max(128),
  version: z.string().min(1).max(128), files: z.number().int().min(1).max(10000),
  names: z.string().min(1).max(256 * 1024).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
  sha256: digestSchema }).strict();
export type PackageOwner = z.infer<typeof packageOwnerSchema>;
export const originProofSchema = z.object({ headSha: commitSchema, treeSha: commitSchema,
  // Read receipts from early 1.1.223 drafts. Writers omit this field so 1.1.222 can recapture.
  identityVersion: z.literal(2).optional(),
  trackedInputSha256: digestSchema, inputSha256: digestSchema, source: z.object({ runtime: z.enum(["codex", "claude"]),
    workerId: workerIdSchema }).strict(), checkedAt: z.string().datetime(),
  files: z.array(originFileSchema).max(10000),
  packages: z.array(packageOwnerSchema).max(16).default([]),
  producers: z.array(z.object({ id: z.string().min(1).max(128), ownerPath: canonicalRelativeSchema.optional(),
    files: z.array(z.string().min(1).max(2048)).max(10000), log: z.string().min(1), logSha256: digestSchema }).strict()).max(16),
}).strict();
export type OriginProof = z.infer<typeof originProofSchema>;

/** Legacy absolute log references identify receipts captured before portable input identities. */
export function requirePortableOrigin(proof: OriginProof | undefined) {
  if (proof?.producers.some(producer => isAbsolute(producer.log))) {
    throw new MainSyncError("Generated input receipt uses an older format; capture inputs again with main-sync-inputs", "NEEDS_CHANGE");
  }
}
export const operationContextSchema = z.object({
  runtime: z.enum(["codex", "claude"]), worktree: z.string().min(1), agentName: identifierSchema,
  mode: z.literal("record"), recordAction: recordActionSchema, workerId: workerIdSchema,
  requestId: identifierSchema, lease: z.string().uuid(), publicationPurpose: mainSyncPurposeSchema.optional(),
  mainSyncTransactionId: z.string().uuid().optional(),
  mainSyncRequestContinuations: z.array(requestContinuationSchema).min(1).max(2).optional(),
  mainSyncCiRun: ciRunLocatorSchema.optional(),
  mainSyncValidation: validationWitnessSchema.optional(),
}).strict();
export type OperationContext = z.infer<typeof operationContextSchema>;
export const mainSyncInputSchema = z.object({ context: operationContextSchema,
  transactionId: z.string().uuid().optional(), remoteProofWorktree: z.string().min(1).max(4096).optional() }).strict();
const runEvidenceSchema = z.object({ exitCode: z.number().int(), log: z.string().min(1), sha256: z.string().length(64) }).strict();
/** The same failing check run once on the captured main in a disposable checkout (operator ruling, 2026-10-16). */
export const capturedMainRunSchema = z.object({ outcome: z.enum(["failed", "passed", "unrunnable"]),
  argv: z.array(z.string()).min(1).max(256).optional(), exitCode: z.number().int().optional(),
  log: z.string().min(1).optional(), sha256: z.string().length(64).optional(), reason: z.string().min(1).max(512).optional() }).strict();
export const mainComparisonSchema = z.object({ classification: z.enum(["main-preexisting", "session-caused", "flaky", "machine-limited", "unverified"]),
  mainSha: commitSchema, sessionRuns: z.array(runEvidenceSchema).min(1).max(2), main: capturedMainRunSchema,
  reason: z.string().min(1).optional(),
  sourceRoots: z.object({ branch: z.string().min(1), main: z.string().min(1) }).strict().optional(),
  failures: z.array(z.object({ id: z.string().min(1), assertion: z.string().min(1) }).strict()).min(1).max(96).optional() }).strict();
export type MainComparison = z.infer<typeof mainComparisonSchema>;
const ACCEPTED_FAILURES = new Set(["main-preexisting", "machine-limited", "unverified"]);
export const commandReceiptSchema = z.object({ argv: z.array(z.string()).min(1).max(256),
  bindings: z.record(z.string()).optional(), cwd: z.string().optional(),
  timeoutMs: z.number().int().min(1000).max(2 ** 31 - 1).optional(),
  exitCode: z.number().int(), log: z.string().min(1), sha256: z.string().length(64),
  comparison: mainComparisonSchema.optional(),
  // A check the fleet's remote slot ran: `log` is the stored report, `logSha256` the remote run's own log digest.
  remote: z.object({ host: z.string().min(1).max(255), commit: commitSchema, logSha256: digestSchema }).strict().optional() }).strict()
  // Only a check that also fails on the captured main, or runs out of time there too, may stand in a receipt with a failing exit.
  .refine((item) => (item.exitCode === 0) === !ACCEPTED_FAILURES.has(item.comparison?.classification ?? "")
    && item.comparison?.classification !== "session-caused", "Failing check without main-preexisting evidence")
  .refine((item) => !item.remote || (item.exitCode === 0 && !item.comparison), "Remote check evidence must be a passing run");
const failedCheckSchema = z.object({ argv: z.array(z.string()).min(1).max(256), bindings: z.record(z.string()).optional(),
  cwd: z.string().optional(), comparison: mainComparisonSchema }).strict();
export const e2eLimitationSchema = z.object({ argv: z.array(z.string()).min(1).max(256),
  bindings: z.record(z.string()).optional(), reason: z.string().min(1).max(4096) }).strict();
const fileDeltaSchema = z.object({ path: z.string().min(1), status: z.string().min(1) }).strict();
const publicationTurnSchema = z.object({ runtime: z.enum(["codex", "claude"]), workerId: workerIdSchema,
  requestId: identifierSchema, lease: z.string().uuid() }).strict();
export const ciEvidenceSchema = z.object({ runId: z.number().int().positive().safe(), attempt: z.number().int().positive().safe(),
  workflowId: z.number().int().positive().safe(), definitionSha: commitSchema, checkoutSha: commitSchema,
  treeSha: commitSchema, inputSha256: z.string().length(64), verifiedAt: z.string().datetime(),
  jobs: z.array(z.object({ jobId: z.number().int().positive().safe(), name: z.string().min(1),
    conclusion: z.literal("success"), logSha256: z.string().length(64) }).strict()).min(1).max(10) }).strict();
export const mainSyncReceiptSchema = z.object({
  version: z.literal(1), phase: z.literal("captured").optional(), transactionId: z.string().uuid(), worktree: z.string(), branch: z.string(),
  operator: z.object({ id: z.string().min(1), email: z.string().email() }).strict(),
  purpose: mainSyncPurposeSchema, mainSha: commitSchema, startingHead: commitSchema, originalBase: commitSchema,
  validationSince: commitSchema, fetchedAt: z.string().datetime(), importedFiles: z.array(fileDeltaSchema).max(50000),
  importedCommits: z.array(commitSchema).max(50000).default([]),
  featureTestHistory: z.array(z.object({ commit: commitSchema, path: z.string().min(1) }).strict()).max(50000).default([]),
  validation: z.object({ headSha: commitSchema, treeSha: commitSchema, inputSha256: z.string().length(64),
    commands: z.array(commandReceiptSchema).min(1).max(128), checkedAt: z.string().datetime(),
    e2eLimitations: z.array(e2eLimitationSchema).max(128).default([]) }).strict().optional(),
  ciEvidence: ciEvidenceSchema.optional(),
  failedChecks: z.array(failedCheckSchema).min(1).max(128).optional(),
  pushedHead: commitSchema.optional(),
  preparationTurn: publicationTurnSchema.optional(),
  publicationTurn: publicationTurnSchema.optional(),
  requestContinuations: z.array(requestContinuationSchema.extend({ turn: publicationTurnSchema.optional() })).max(2).default([]),
  inputs: originProofSchema.optional(),
  recipe: storedValidationRecipeSchema.optional(),
  deferredMain: z.object({ mainSha: commitSchema, reason: z.string().min(1).max(500) }).strict().optional(),
}).strict();
export type MainSyncReceipt = z.infer<typeof mainSyncReceiptSchema>;
/**
 * The validation the fleet's remote slot recorded for its own commit of a tree, plus the host it ran on. A barred host's
 * report also names the validation witness it ran under and carries each command's log text (AC-1).
 */
/** The largest remote report `main-sync-record-remote --report` reads: its logs together, and the file holding them. */
export const REMOTE_REPORT_MAX_BYTES = 128 * 1024 * 1024;
export const remoteCheckReportSchema = z.object({ host: z.string().trim().min(1).max(255),
  witness: validationWitnessSchema.optional(),
  validation: z.object({ headSha: commitSchema, treeSha: commitSchema, inputSha256: digestSchema,
    commands: z.array(z.object({ argv: z.array(z.string()).min(1).max(256), bindings: z.record(z.string()).optional(),
      cwd: z.string().optional(), timeoutMs: z.number().int().optional(), exitCode: z.number().int(),
      log: z.string().min(1).max(4096), sha256: digestSchema, logText: z.string().max(16 * 1024 * 1024).optional() }).strict()).min(1).max(128),
    checkedAt: z.string().datetime(), e2eLimitations: z.array(e2eLimitationSchema).max(128).default([]) }).strict() }).strict()
  .refine((report) => report.validation.commands.reduce((total, command) => total + (command.logText?.length ?? 0), 0) <= REMOTE_REPORT_MAX_BYTES,
    "Remote report logs together exceed the report limit");
export const mainSyncRemoteInputSchema = mainSyncInputSchema.extend({ report: remoteCheckReportSchema }).strict();
export const readinessStateSchema = z.object({ version: z.literal(1), phase: z.literal("input-readiness"),
  transactionId: z.string().uuid(), worktree: z.string(), branch: z.string(),
  operator: z.object({ id: z.string().min(1), email: z.string().email() }).strict(),
  originalBase: commitSchema, purpose: mainSyncPurposeSchema, inputs: originProofSchema,
  previous: mainSyncReceiptSchema.optional() }).strict();
export const mainSyncStateSchema = z.union([readinessStateSchema, mainSyncReceiptSchema]);
export type MainSyncState = z.infer<typeof mainSyncStateSchema>;
export const sessionSchema = z.object({
  worktree: z.string().optional(), branch: z.string().min(1),
  slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), status: z.literal("active"),
  mode: z.enum(["seeded", "blank"]).nullable(), baseCommit: commitSchema,
  operator: z.object({ id: z.string().min(1), email: z.string().email() }).passthrough(),
  localFixes: z.array(z.union([z.string(), z.object({ ticket: z.string(), paths: z.array(z.string()) }).passthrough()])).default([]),
  vercel: z.object({ lastDeployedCommit: commitSchema.nullable().optional(),
    verifiedAt: z.string().nullable().optional(), verifiedRequestId: z.string().nullable().optional() }).passthrough().nullable().optional(),
  lastRequestId: z.string().nullable().optional(),
  mainMerge: z.enum(["deferred", "final"]).optional(),
  prototype: z.object({ deployedCommit: commitSchema, verifiedAt: z.string(), previewUrl: z.string() }).passthrough().optional(),
}).passthrough();
export type MainSyncSession = z.infer<typeof sessionSchema>;

/** One fixed check budget; owning discovery reruns as a selected command under the same bound. */
export const MAX_CHECK_MS = 15 * 60 * 1000;

/** Errors preserve existing worker outcomes without returning command output or private inputs. */
export class MainSyncError extends Error {
  constructor(message: string, readonly status: "BLOCKED" | "NEEDS_CHANGE" | "NEEDS_COMMIT" | "NEEDS_DESKTOP_STOP" = "BLOCKED") {
    super(message);
  }
}
