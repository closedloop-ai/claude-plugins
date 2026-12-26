import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { MAX_CHECK_MS, MainSyncError, commitSchema, mainSyncStateSchema, requirePortableOrigin } from "./main-sync-contracts.js";
import { storedValidationRecipeSchema, validationWitnessSchema } from "./main-sync-validation-contracts.js";
import { recipeIdentity, verifyRecipeWitness } from "./main-sync-validation-recipe.js";
import { MAIN_SYNC_FILE, digest, readPrivateJson } from "./main-sync-state.js";
import { checkCwd, checkEnvironment, checkSelection, verifyCheckExecution, type CheckSelection } from "./main-sync-check-command.js";
import type { CheckCommand } from "./main-sync-lanes.js";
import { inspectInputInventory, trackedInputs } from "./main-sync-checks.js";
import { inputProducers, producerFiles, producerOwnerInputs, producerPackage, verifyProducerInputs, type InputProducer } from "./main-sync-input-catalog.js";
import { refreshInputProducer } from "./main-sync-input-origin.js";
import { holdsOutput, originIdentity } from "./main-sync-input-files.js";
import { expectedInputs, expectedInputsSchema, inputDifferences, markedFiles, nameMarkedFiles, type MeasuredProducer } from "./main-sync-input-differences.js";
import { captureCheckRestoration, removeCreatedOutputs } from "./main-sync-proof-restoration.js";
import { packPackageOwner } from "./main-sync-package-owner.js";
import { isRefreshable, refreshPureOutput } from "./main-sync-input-pure.js";
import { verifyReportExecution, verifyReportProducerInputs } from "./main-sync-report-inputs.js";
import { ReportExecutionOwner } from "./main-sync-report-execution.js";

// The barred host's main-sync run at the exact committed tree (AC-1, AC-2). `exactTreeRequest` runs in the session
// worktree on the lead host; `exactTreeReport` runs in a proof worktree on the heavy host through
//   fleet.sh <orchDir> remote slot heavy <owner> <proof worktree> --shipped-plugin-script fleet-orchestrator/scripts/exact-tree-check.mjs main-sync --request-base64 <text>
// Each command runs under the same preamble executeChecks applies here (main-sync-check-command.ts), and the report
// is what `vibe-sessions.mjs main-sync-record-remote --report <file>` accepts on a LOCAL_HEAVY_BARRED host.

export const REPORT_PREFIX = "EXACT-TREE-REPORT";
const LOG_LIMIT = 16 * 1024 * 1024;
const leadProviderSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("none") }),
  z.object({ state: z.literal("bound"), name: z.string(), capabilities: z.array(z.string()) }),
]);

const requestSchema = z.object({
  mainSha: commitSchema,
  witness: validationWitnessSchema,
  commands: storedValidationRecipeSchema.shape.commands,
  e2eLimitations: storedValidationRecipeSchema.shape.e2eLimitations,
  leadProvider: leadProviderSchema.optional(),
  expectedInputs: expectedInputsSchema.optional(),
  pristineProducers: z.array(z.string().min(1).max(128)).max(16).optional(),
  recipeReserves: storedValidationRecipeSchema.pick({ recovery: true, comparison: true }).strict().optional(),
}).strict();
type ExactTreeRequest = z.infer<typeof requestSchema>;

/** The receipt in `gitDir` whose stored recipe is this witness's own. */
function witnessReceipt(gitDir: string, witness: unknown) {
  const state = mainSyncStateSchema.parse(readPrivateJson(join(gitDir, MAIN_SYNC_FILE)));
  requirePortableOrigin(state.inputs);
  const receipt = state.phase === "input-readiness" ? state.previous : state;
  if (!receipt?.recipe) throw new MainSyncError("The main-sync receipt holds no stored recipe; run main-sync-inputs first", "NEEDS_CHANGE");
  const checked = validationWitnessSchema.parse(witness);
  verifyRecipeWitness(receipt.recipe, checked, receipt.transactionId);
  return { receipt, recipe: receipt.recipe, checked };
}

/** A cloud run's log with the differing captured files named, or unchanged when this checkout holds another receipt. */
export function nameCloudDifferences(gitDir: string, witness: unknown, log: string) {
  try {
    const { inputs } = witnessReceipt(gitDir, witness).receipt;
    return inputs ? nameMarkedFiles(log, inputs) : log;
  } catch { return log; }
}

/**
 * The heavy-host request for `witness` from the receipt main-sync readiness saved in `gitDir`. The stored recipe must be
 * this witness's transaction, head, tree, inputs and recipe digest, checked by the canonical verifyRecipeWitness.
 */
export function exactTreeRequest(gitDir: string, witness: unknown, { cloud = false } = {}): ExactTreeRequest {
  const { receipt, recipe, checked } = witnessReceipt(gitDir, witness);
  return { mainSha: receipt.mainSha, witness: checked, commands: recipe.commands,
    e2eLimitations: recipe.e2eLimitations,
    // A cloud brief quotes its request twice, so it carries the producer digests without the file names.
    ...(receipt.inputs ? { expectedInputs: expectedInputs(receipt.inputs, { paths: !cloud }) } : {}),
    ...(cloud ? { recipeReserves: { recovery: recipe.recovery, comparison: recipe.comparison },
      pristineProducers: receipt.inputs?.producers.map(row => row.id) ?? [] } : {}) };
}

/** Replay the declared generated producers in an ephemeral cloud checkout before rechecking the input digest. */
export function prepareExactTreeCloudInputs(raw: unknown, dir: string) {
  const request = requestSchema.parse(raw);
  assertRecipeDigest(request);
  const { witness, pristineProducers = [] } = request;
  const identity = trackedInputs(dir);
  if (identity.headSha !== witness.headSha || identity.treeSha !== witness.treeSha ||
      gitLines(dir, ["status", "--porcelain", "--untracked-files=normal"]).some(Boolean)) {
    throw new MainSyncError("Claude main-sync input preparation requires the clean exact validation head", "NEEDS_CHANGE");
  }
  const selected = new Set(pristineProducers);
  const producers = inputProducers(dir).filter(producer => selected.delete(producer.id));
  if (selected.size || producers.length !== pristineProducers.length) throw new MainSyncError("Claude main-sync request names unknown or duplicate producers");
  verifyProducerInputs(dir, witness.headSha, producers);
  verifyReportProducerInputs(dir, dir, ReportExecutionOwner.Producer, producers.flatMap(producer => producer.inputs));
  for (const producer of producers) {
    if (producer.strategy === "pure" && isRefreshable(producer)) refreshPureOutput(dir, producer, witness.headSha);
    else if (producer.argv) {
      verifyReportExecution(dir, dir, ReportExecutionOwner.Producer, producer.argv);
      const command = { argv: producer.argv, timeoutMs: MAX_CHECK_MS };
      const result = runCommand(command, dir, checkEnvironment(process.env, command));
      if (result.exitCode !== 0) throw new MainSyncError(`Claude main-sync could not recreate ${producer.id} (exit ${result.exitCode})`);
    }
  }
}

type Runner = (command: CheckCommand, cwd: string, env: NodeJS.ProcessEnv) => { exitCode: number; logText: string };
type ProofInputs = ReturnType<typeof trackedInputs> & { producers?: readonly InputProducer[]; missingRefreshable?: readonly string[]; measured?: readonly MeasuredProducer[] };
type Options = { dir: string; git?: (dir: string, args: string[]) => string[]; run?: Runner; env?: NodeJS.ProcessEnv;
  measure?: (dir: string) => ProofInputs;
  select?: Parameters<typeof checkSelection>[4]; changed?: Parameters<typeof checkSelection>[5];
  verify?: (root: string, command: CheckCommand, selection: CheckSelection) => void; host?: string; now?: () => string };

/**
 * The exact-tree report for `request`, run in the proof worktree `dir`: refuses before running anything when its HEAD
 * or tree differs from the witness, runs each command under the canonical preamble, and refuses when the tree moved.
 * A failing command stays in the report with its exit code; the local recorder refuses it.
 */
export function exactTreeReport(raw: unknown, { dir, git = gitLines, run = runCommand, env = process.env, select, changed, measure,
  verify = verifyCheckExecution, host = hostname(), now = () => new Date().toISOString() }: Options) {
  const request = requestSchema.parse(raw);
  if (request.recipeReserves) assertRecipeDigest(request);
  const { witness } = request;
  const before = treeOf(git, dir);
  if (before.head !== witness.headSha) throw new MainSyncError(`The proof worktree is at another head (${before.head}) than the witness (${witness.headSha})`);
  if (before.tree !== witness.treeSha) throw new MainSyncError(`The proof worktree has another tree (${before.tree}) than the witness (${witness.treeSha})`);
  assertCleanProof(git, dir);
  const { inputs, refreshed } = measure ? { inputs: measure(dir), refreshed: [] } : refreshProofInputs(dir, git, witness);
  const assertInputs = (current: ProofInputs, when: string) => assertProofInputs(current, request, refreshed, when, dir);
  assertInputs(inputs, "before any check ran");
  const commands = request.commands.map((command, index) => {
    const selection = checkSelection(dir, command, request.mainSha, MAX_CHECK_MS, select, changed);
    verify(dir, command, selection);
    // Selecting a check can run the repository's own tools, so a difference they made is never blamed on the check.
    assertInputs((measure ?? proofInputs)(dir), `before ${command.argv.join(" ")} ran`);
    const restore = captureCheckRestoration(dir, inputs.producers ?? [], command, selection);
    const { exitCode, logText } = run(command, checkCwd(dir, command), checkEnvironment(env, command));
    assertCleanProof(git, dir);
    restore();
    if (inputs.producers) removeCreatedOutputs(dir, inputs.producers, command);
    assertInputs((measure ?? proofInputs)(dir), `after ${command.argv.join(" ")} ran`);
    return { ...command, exitCode, log: `remote-${index}.log`, sha256: digest(logText), logText };
  });
  const after = treeOf(git, dir);
  if (after.head !== before.head || after.tree !== before.tree) throw new MainSyncError("The proof worktree moved while the checks ran");
  return { host, witness, validation: { headSha: before.head, treeSha: before.tree, inputSha256: witness.inputSha256, commands,
    checkedAt: now(), e2eLimitations: request.e2eLimitations } };
}

/** Sealed cloud requests must name the same command matrix and reservations as the readiness witness. */
function assertRecipeDigest(request: ExactTreeRequest) {
  if (!request.recipeReserves || recipeIdentity({ ...request, ...request.recipeReserves }) !== request.witness.recipeSha256) {
    throw new MainSyncError("Exact-tree command matrix differs from its validation witness", "NEEDS_CHANGE");
  }
}

/** The request as the one shell-safe argument `main-sync --request-base64` takes. */
export function requestArgument(request: ExactTreeRequest) {
  return Buffer.from(JSON.stringify(request), "utf8").toString("base64");
}

/** Extract only the portable binding fields the shipped checker needs to resolve repository recipes. */
export function exactTreeLeadProvider(raw: unknown) {
  return requestSchema.parse(raw).leadProvider ?? null;
}

/** Drop the lead machine's provider path and connection metadata before shipment. */
export function portableLeadProvider(raw: unknown) {
  return leadProviderSchema.parse(raw ?? { state: "none" });
}

/** Check the source before any writes and refresh only declared derivatives already present in the proof checkout. */
function refreshProofInputs(dir: string, git: NonNullable<Options["git"]>, witness: ExactTreeRequest["witness"]) {
  const before = inspectInputInventory(dir);
  assertProofSource(before, witness);
  const refreshed = before.producers.filter(isProofRefreshable);
  for (const producer of refreshed) {
    try {
      verifyReportProducerInputs(dir, dir, ReportExecutionOwner.Producer, producer.inputs);
      for (const file of producerFiles(dir, producer)) {
        if (lstatSync(join(dir, file.path)).nlink !== 1) throw new MainSyncError(`Generated output has hard links: ${file.path}`);
      }
      refreshInputProducer(dir, producer, witness.headSha);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new MainSyncError(`Could not refresh proof producer ${producerLabel(producer)}: ${reason}`, "NEEDS_CHANGE");
    }
  }
  if (refreshed.length) assertCleanProof(git, dir);
  const inventory = refreshed.length ? inspectInputInventory(dir) : before;
  assertProofSource(inventory, witness);
  return { inputs: proofInputs(dir, inventory), refreshed };
}

/** Recompute generated input identity after refresh and after every check, without running another writer. */
function proofInputs(root: string, before = inspectInputInventory(root)): ProofInputs {
  const measured = before.producers.map((producer): MeasuredProducer => {
    const owner = producerPackage(root, producer);
    return { id: producer.id, files: producerFiles(root, producer), ...(owner && producer.package
      ? { owner: packPackageOwner(root, owner, producer.package.name, producerOwnerInputs(root, producer)) } : {}) };
  });
  const packages = measured.flatMap(({ owner }) => owner ?? []);
  const missingRefreshable = inputProducers(root).filter(isProofRefreshable).flatMap(producer =>
    producer.roots.filter(path => !holdsOutput(root, path))
      .map(path => `${producer.id} (${path})`));
  return { headSha: before.headSha, treeSha: before.treeSha, producers: before.producers, missingRefreshable, measured,
    inputSha256: originIdentity(before.inputSha256, measured.flatMap(({ files }) => files), [...new Map(packages.map(owner => [owner.path, owner])).values()]) };
}

/** The one stdout line the caller saves; nothing else the CLI prints starts with the prefix. */
export function reportLine(report: ReturnType<typeof exactTreeReport>) {
  return `${REPORT_PREFIX} ${JSON.stringify(report)}`;
}

function treeOf(git: NonNullable<Options["git"]>, dir: string) {
  const [head, tree] = git(dir, ["rev-parse", "HEAD", "HEAD^{tree}"]);
  return { head, tree };
}

/** A stable commit is insufficient when a command can see staged, modified or untracked source. */
function assertCleanProof(git: NonNullable<Options["git"]>, dir: string) {
  if (git(dir, ["status", "--porcelain", "--untracked-files=normal"]).some(Boolean)) {
    throw new MainSyncError("The proof worktree has changes outside the witness's committed tree");
  }
}

function assertProofSource(inputs: ProofInputs, witness: ExactTreeRequest["witness"]) {
  if (inputs.headSha !== witness.headSha || inputs.treeSha !== witness.treeSha) {
    throw new MainSyncError("The proof worktree moved away from the witness's head or tree", "NEEDS_CHANGE");
  }
}

/** The combined witness decides; the request's producer digests only name what differs, when its sender included them. */
function assertProofInputs(inputs: ProofInputs, { witness, expectedInputs: expected }: ExactTreeRequest, refreshed: readonly InputProducer[],
  when: string, dir: string) {
  assertProofSource(inputs, witness);
  if (inputs.inputSha256 === witness.inputSha256) return;
  const remaining = inputs.producers?.filter(producer => !refreshed.some(row => row.id === producer.id)) ?? [];
  const missing = inputs.missingRefreshable ?? [];
  const describe = (producers: readonly InputProducer[]) => producers.map(producerLabel).join(", ") || "none";
  const absent = missing.length ? ` Missing refreshable outputs: ${missing.join(", ")}.` : "";
  const catalog = expected && inputs.measured ? inputProducers(dir) : [];
  const differences = expected && inputs.measured ? inputDifferences(expected, inputs.measured, id => {
    const producer = catalog.find(row => row.id === id);
    return producer ? producerLabel(producer) : id;
  }) : [];
  const details = differences.length
    ? `. Refreshed producers: ${describe(refreshed)}. Found ${when}: ${differences.join(" ")}`
    : refreshed.length || remaining.length || missing.length
      ? `. Refreshed producers: ${describe(refreshed)}. Remaining present producers: ${describe(remaining)}.${absent} The combined witness cannot identify individual differences.`
      : "";
  throw Object.assign(new MainSyncError(`The proof worktree does not reproduce the witness's validation inputs. For an older receipt, capture inputs again with main-sync-inputs${details}`),
    { markedFiles: expected && inputs.measured ? markedFiles(expected, inputs.measured) : undefined });
}

function producerLabel(producer: InputProducer) {
  return `${producer.id} (${producer.roots.join(", ")})`;
}

function isProofRefreshable(producer: InputProducer) {
  return isRefreshable(producer) && producer.strategy !== "full-write";
}

export function gitLines(dir: string, args: string[]) {
  const result = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new MainSyncError(`git ${args.join(" ")} failed in ${dir}`);
  return result.stdout.trim().split("\n");
}

function runCommand(command: CheckCommand, cwd: string, env: NodeJS.ProcessEnv) {
  const result = spawnSync(command.argv[0]!, command.argv.slice(1), { cwd, env, encoding: "utf8", maxBuffer: LOG_LIMIT,
    timeout: command.timeoutMs ?? MAX_CHECK_MS });
  const logText = `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? `\n${result.error.message}\n` : ""}`.slice(-LOG_LIMIT);
  // A check stopped at its time limit can still exit 0; it did not finish.
  return { exitCode: result.error ? result.status || 1 : result.status ?? 1, logText };
}
