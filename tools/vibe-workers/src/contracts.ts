import { z } from "zod";
import { providerDataOr, sessionBinding } from "../../../plugins/vibe/lib/vibe/scripts/provider.mjs";

// The MCP operations a launch may grant, per service: the bound provider's graph and tracker tools
// (`data.graph.operations`, `data.tickets.readOperations` and `recordOperations`); none with no provider bound.
export function capabilityOperations(binding: unknown = sessionBinding()) {
  const operations = (capability: string, key: string) => new Set(providerDataOr<string[]>(binding, capability, key, []));
  return { graph: operations("graph", "operations"), read: operations("tickets", "readOperations"),
    record: operations("tickets", "recordOperations") };
}
// The tracker service's name on the wire; LEGACY_TRACKER_SERVICE, its name before vibe was generic, is still accepted.
export const TRACKER_SERVICE = "tracker";
const LEGACY_TRACKER_SERVICE = "closedloop";
const capabilityName = /^mcp__[A-Za-z0-9_.:-]+__[A-Za-z0-9_-]+$/;

/** Runtime-neutral identity for an MCP tool whose operation may use underscores or hyphens. */
export function mcpToolIdentity(name: string): string | null {
  if (!capabilityName.test(name)) return null;
  const boundary = name.lastIndexOf("__");
  return `${name.slice(0, boundary)}__${name.slice(boundary + 2).replaceAll("-", "_")}`;
}

/** Exact spellings accepted by Codex and Claude Code for one canonical MCP operation. */
export function mcpToolAliases(name: string): string[] {
  const identity = mcpToolIdentity(name);
  if (!identity) return [name];
  const boundary = identity.lastIndexOf("__");
  const hyphenated = `${identity.slice(0, boundary)}__${identity.slice(boundary + 2).replaceAll("_", "-")}`;
  return [...new Set([name, identity, hyphenated])];
}
/**
 * One capability's identity whatever runtime spells its tool: its service, operation and access, and its server name
 * with `-` and `_` alike (Codex writes `team_graph` where Claude Code writes `team-graph`).
 */
export function capabilityIdentity(capability: { name: string; service: string; operation: string; access: string }): string {
  const identity = mcpToolIdentity(capability.name) ?? capability.name;
  const server = identity.slice(identity.indexOf("__") + 2, identity.lastIndexOf("__")).replaceAll("-", "_");
  return [capability.service, server, capability.operation, capability.access].join("\0");
}
export const capabilitySchema = z.object({
  name: z.string().regex(capabilityName),
  service: z.enum(["graph", TRACKER_SERVICE, LEGACY_TRACKER_SERVICE]).transform((service) => (service === LEGACY_TRACKER_SERVICE ? TRACKER_SERVICE : service)),
  operation: z.string(),
  access: z.enum(["read", "write"]),
}).strict().superRefine((value, ctx) => {
  // Shape only: a stored ledger stays readable whatever chat reads it. Whether the session's provider offers the
  // operation is checked where a capability is granted (`unsupportedCapabilities`, at register and launch).
  if (mcpToolIdentity(value.name)?.split("__").at(-1) !== value.operation || (value.service === "graph" && value.access !== "read")) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Unsupported capability binding" });
  }
});

/** The capabilities whose operation the session's provider does not offer for their service and access. */
export function unsupportedCapabilities(capabilities: readonly { name: string; service: string; operation: string; access: string }[],
  binding: unknown) {
  const operations = capabilityOperations(binding);
  return capabilities.filter((value) => !(value.service === "graph" ? operations.graph.has(value.operation)
    : value.access === "read" ? operations.read.has(value.operation) : operations.record.has(value.operation)));
}

/** Refuses a grant naming an operation the session's provider does not offer, as the schema refusal did. */
export function requireSupportedCapabilities(capabilities: readonly { name: string; service: string; operation: string; access: string }[],
  binding: unknown) {
  const unsupported = unsupportedCapabilities(capabilities, binding);
  if (unsupported.length) {
    throw new z.ZodError([{ code: z.ZodIssueCode.custom, path: ["capabilities"], message: "Unsupported capability binding" }]);
  }
}
export type Capability = z.infer<typeof capabilitySchema>;
export const capabilitiesSchema = z.array(capabilitySchema).max(48).refine(
  (values) => new Set(values.map((value) => mcpToolIdentity(value.name))).size === values.length,
  "Duplicate capability binding",
);
export const identifierSchema = z.string().min(1).max(160).regex(/^[A-Za-z0-9_.:-]+$/);
/** A Codex `spawn_agent` result names its helper only by agent path (`/root/setup`), so a native worker ID may be one. */
export const codexAgentPathSchema = z.string().max(160).regex(/^(?:\/[A-Za-z0-9_.:-]+)+$/)
  .refine((value) => value.split("/").slice(1).every((segment) => segment !== "." && segment !== ".."), "Invalid Codex agent path");
export const workerIdSchema = z.union([identifierSchema, codexAgentPathSchema]);
const pathIdOnlyForCodex = (value: { runtime: string; workerId?: string }, ctx: z.RefinementCtx) => {
  if (value.runtime !== "codex" && value.workerId?.startsWith("/")) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["workerId"], message: "Only a Codex writer is named by its agent path" });
  }
};
export const statusSchema = z.enum(["PLAN", "STORIES_READY", "NEEDS_REVIEW", "NEEDS_PERSON", "NEEDS_COMMIT", "NEEDS_CHANGE",
  "NEEDS_PRIMITIVE", "NEEDS_BACKEND", "NEEDS_STORYBOOK", "NEEDS_DESKTOP_STOP", "DONE", "BLOCKED", "FAILED"]);
export type WorkerStatus = z.infer<typeof statusSchema>;
const registerFields = z.object({
  worktree: z.string().min(1), runtime: z.enum(["codex", "claude"]), workerId: workerIdSchema.optional(),
  agentRoot: z.string().min(1), agentName: identifierSchema,
  capabilities: capabilitiesSchema.default([]),
}).strict();
export const registerSchema = registerFields.superRefine(pathIdOnlyForCodex);
export const stoppedTurnSchema = z.object({ runtime: z.literal("codex"), workerId: workerIdSchema,
  requestId: identifierSchema, lease: z.string().uuid(), state: z.enum(["completed", "failed", "canceled"]) }).strict();
/** Why a writer turn ended BLOCKED; `migrateWriter` decides which blocks move to a new writer. */
export const blockReasonSchema = z.enum(["recorded-definition-removed", "other"]);
export const actionSchema = z.object({
  worktree: z.string().min(1), workerId: workerIdSchema.optional(), requestId: identifierSchema.optional(),
  input: z.string().min(1).max(64 * 1024).optional(), continuation: z.string().min(1).max(64 * 1024).optional(),
  lease: z.string().uuid().optional(), status: statusSchema.optional(), resultSummary: z.string().max(4096).optional(),
  blockReason: blockReasonSchema.optional(), stoppedTurn: stoppedTurnSchema.optional(),
}).strict();
const queueEvidenceSchema = z.object({
  source: z.string().trim().min(1).max(1024), reason: z.string().trim().min(1).max(2048),
  inputSha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
/** The parent must bind its obsolescence decision to the exact queued input observed by status. */
export const dropPendingSchema = z.object({ worktree: z.string().min(1), workerId: workerIdSchema,
  requestId: identifierSchema, evidence: queueEvidenceSchema }).strict();
export const bindingSchema = z.object({
  agentRoot: z.string(), agentName: identifierSchema, digest: z.string().length(64),
  capabilities: capabilitiesSchema,
}).strict();
/** The writer's own record grant that only its removed definition could release. */
export const retainedRecordSchema = z.object({ lease: z.string().uuid(), stoppedTurn: stoppedTurnSchema }).strict();
export type RetainedRecord = z.infer<typeof retainedRecordSchema>;
/** A writer whose runtime cannot run (a Codex account at its usage limit) moves to the other harness. */
export const harnessSwitchSchema = z.object({
  to: z.enum(["codex", "claude"]), cause: z.enum(["usage-limit", "runtime-unavailable"]),
  evidence: z.string().min(1).max(1024),
}).strict();
export type HarnessSwitch = z.infer<typeof harnessSwitchSchema>;
/** Migration is a parent-owned operation, separate from ordinary registration; omitted capabilities keep the recorded ones. */
export const migrateSchema = registerFields.extend({
  capabilities: capabilitiesSchema.optional(),
  previousWorkerId: workerIdSchema, previousDigest: z.string().regex(/^[a-f0-9]{64}$/),
  retainedRecord: retainedRecordSchema.optional(), harnessSwitch: harnessSwitchSchema.optional(),
}).strict().superRefine(pathIdOnlyForCodex);
const requestSchema = z.object({ id: identifierSchema, input: z.string().min(1).max(64 * 1024) }).strict();
const ledgerStateSchema = z.object({
  version: z.literal(1), worktree: z.string(), branch: z.string(), runtime: z.enum(["codex", "claude"]),
  workerId: workerIdSchema, binding: bindingSchema, started: z.boolean(),
  pending: z.array(requestSchema).max(32),
  active: requestSchema.extend({ status: statusSchema, continuation: z.string().max(64 * 1024).optional(),
    lease: z.string().uuid().optional(), ownerPid: z.number().int().positive().optional(),
    processGroupId: z.number().int().positive().optional(),
    resultSummary: z.string().max(4096).optional(), blockReason: blockReasonSchema.optional() }).strict().optional(),
  completed: z.array(identifierSchema).max(64),
  dropped: z.array(queueEvidenceSchema.extend({ id: identifierSchema, at: z.string().datetime() })).max(64).optional(),
}).strict();
/** Retains the full prior writer state without recursively copying migration history. */
export const migrationSchema = z.object({
  id: z.string().uuid(), at: z.string().datetime(),
  reason: z.enum(["definition-missing", "definition-upgraded", "harness-switch", "capability-names"]),
  observedDigest: z.string().length(64).nullable(),
  previous: ledgerStateSchema, workerId: workerIdSchema, binding: bindingSchema,
  releasedRecord: z.object({ requestId: identifierSchema, recordAction: identifierSchema,
    state: stoppedTurnSchema.shape.state }).strict().optional(),
  harnessSwitch: harnessSwitchSchema.extend({ from: z.enum(["codex", "claude"]) }).strict().optional(),
}).strict();
export const ledgerSchema = ledgerStateSchema.extend({ migrations: z.array(migrationSchema).default([]) }).strict();
export type Ledger = z.infer<typeof ledgerSchema>;
/** Whether the ledger names this writer now, or as one a recorded takeover replaced. */
export function recordsWriter(ledger: Ledger, writer: { runtime: string; workerId: string }) {
  return [ledger, ...ledger.migrations.map(({ previous }) => previous)]
    .some((recorded) => recorded.runtime === writer.runtime && recorded.workerId === writer.workerId);
}

/** Limits parent input before JSON parsing; `emptyError` distinguishes a missing owned envelope from malformed JSON. */
export async function readInput(stream: NodeJS.ReadableStream = process.stdin, emptyError?: string): Promise<unknown> {
  const buffers: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += bytes.length;
    if (size > 128 * 1024) throw new Error("Worker input exceeds the private input limit");
    buffers.push(bytes);
  }
  if (size === 0 && emptyError) throw new Error(emptyError);
  return JSON.parse(Buffer.concat(buffers).toString("utf8"));
}
