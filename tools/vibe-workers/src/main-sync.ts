import { fleetSlotFor } from "../../../plugins/vibe/lib/vibe/scripts/fleet-slot-classifier.mjs";
import { defaultBranchName } from "../../../plugins/vibe/lib/vibe/scripts/fetched-default.mjs";
import { capturedJson } from "../../../plugins/vibe/lib/vibe/scripts/captured-json.mjs";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { git } from "../../../plugins/vibe/lib/vibe/scripts/session-record.mjs";
import { heavyWorkBarred } from "../../../plugins/vibe/lib/vibe/scripts/heavy-bar.mjs";
import { fleetWriterRegistrations } from "../../../plugins/vibe/lib/fleet-orchestrator/scripts/chat-binding.mjs";
import { policyAdvisory } from "../../../plugins/vibe/lib/vibe/scripts/policy-advisory.mjs";
import { sessionBinding } from "../../../plugins/vibe/lib/vibe/scripts/provider.mjs";
import { isOwnedPrototypeSession, requirePrototypePublication } from "../../../plugins/vibe/skills/vibe/scripts/prototype-session.mjs";
import { isEntryPoint } from "../../../plugins/vibe/shared/plugin-roots.mjs";
import { readInput } from "./contracts.js";
import { verifyExternalCi } from "./main-sync-ci.js";
import { desktopE2ePostMergeCoverage, isDesktopE2eLimitation } from "./main-sync-lanes.js";
import { mainSyncRecipe, uncheckedReason } from "./main-sync-recipe.js";
import { isPublisherContext } from "./record-context.js";
import { committedInputs, executeChecks, checkRecipe, inspectInputInventory, trackedInputs, verifyInputReadiness } from "./main-sync-checks.js";
import { presentProducers } from "./main-sync-input-catalog.js";
import { verifySelectedGeneratedInputs } from "./main-sync-required-generated.js";
import { prepareInputOrigins, reusableInputOrigin, type PristineRequest } from "./main-sync-input-origin.js";
export { pristineInputReport } from "./main-sync-input-origin.js";
import { storedRecipe, verifyRecipeWitness, recipeIdentity, validationEnvelopeMs } from "./main-sync-validation-recipe.js";
import type { ValidationWitness } from "./main-sync-validation-contracts.js";
import { REPORT_PREFIX, portableLeadProvider, requestArgument } from "./main-sync-exact-tree.js";
import { expectedInputs } from "./main-sync-input-differences.js";
import { importedFileFacts } from "./main-sync-preparation.js";
import { commitSchema, MainSyncError, REMOTE_REPORT_MAX_BYTES, mainSyncInputSchema, mainSyncReceiptSchema, mainSyncRemoteInputSchema, mainSyncStateSchema, type MainSyncReceipt, type MainSyncSession } from "./main-sync-contracts.js";
import { comparisonLogs, mainComparisonMatches } from "./main-sync-main-comparison.js";
import { digest, requireSyncReceipt, saveSyncReceipt, syncContext, syncLocation, ownedSyncCheckout, readPrivateJson, MAIN_SYNC_FILE } from "./main-sync-state.js";

const GIT_NETWORK_MS = 15 * 60 * 1000;
/** One remote HEAD lookup plus two minutes for local source and receipt verification. */
export const MAIN_SYNC_REQUEST_TIMEOUT_MS = GIT_NETWORK_MS + 2 * 60 * 1000;
const desktopSchema = z.object({ ok: z.boolean(), running: z.boolean() }).passthrough();
const TEST_HISTORY_PATH = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|\.snap$|(?:^|\/)(?:__tests__|__fixtures__|__snapshots__|e2e)\/)/;
export { MainSyncError };
export { workflowLaneDefinitions } from "./main-sync-ci.js";
export { pathFilteredPullRequestWorkflows } from "./pull-request-workflows.js";
export { mainSyncFailure } from "./main-sync-failure.js";
export { runLeftovers } from "./main-sync-checks.js";
export { exactTreeLeadProvider, exactTreeReport, exactTreeRequest, gitLines, nameCloudDifferences, portableLeadProvider, prepareExactTreeCloudInputs, reportLine, requestArgument } from "./main-sync-exact-tree.js";

/** Reuses bounded stdin input rather than source authority or success claims supplied in argv/task text. */
export async function readMainSyncInput(worktree: string, stream: NodeJS.ReadableStream = process.stdin) {
  const input = mainSyncInputSchema.parse(await readInput(stream,
    "Main-sync operation context on stdin is missing; relaunch the prepare action through the owned vibe worker record turn so it pipes the granted context; do not run a plain git merge"));
  if (realpathSync(input.context.worktree) !== realpathSync(worktree)) throw new MainSyncError("CLI worktree and owned operation context differ");
  return input;
}

/** Read the one report from the owned fleet child's file, independently of the private stdin limit. */
export function readFleetMainSyncReport(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new MainSyncError("The remote check report must be a regular file");
  if (stat.size > REMOTE_REPORT_MAX_BYTES) throw new MainSyncError("The remote check report is larger than its limit");
  const lines = readFileSync(file, "utf8").split("\n").filter(line => line.startsWith(REPORT_PREFIX + " "));
  if (lines.length !== 1) throw new MainSyncError("The fleet check returned no unique exact-tree report", "NEEDS_CHANGE");
  return mainSyncRemoteInputSchema.shape.report.parse(JSON.parse(lines[0]!.slice(REPORT_PREFIX.length + 1)));
}

type FleetRoute = { fleetDir: string; owner: string; proofWorktree: string };

/** Resolve an active checkout registration and its recorded proof checkout. */
function fleetRouteFor(worktree: string, options: Partial<FleetRoute>, branch?: string) {
  if (options.fleetDir && options.owner && options.proofWorktree) return options;
  const active = fleetWriterRegistrations().filter(({ program, name, writer }) =>
    writer?.worktree && !writer.retiredAt && String(writer.status ?? "").trim().toUpperCase() !== "DONE"
    && (!options.fleetDir || options.fleetDir === program) && (!options.owner || options.owner === name));
  const local = active.filter(({ writer }) => {
    if (!writer?.worktree || writer.where === "remote") return false;
    try { return realpathSync(writer.worktree) === worktree; } catch { return false; }
  });
  const match = local.length === 1 ? local[0] : undefined;
  const remote = branch && local.length < 2 ? active.filter(({ program, writer }) =>
    writer?.where === "remote" && "branch" in writer && writer.branch === branch && (!match || match.program === program)) : [];
  const peer = remote.length === 1 ? remote[0] : undefined;
  const registration = match?.writer;
  const proof = registration && "proofWorktree" in registration && typeof registration.proofWorktree === "string"
    ? registration.proofWorktree : peer?.writer?.worktree;
  return { ...options, fleetDir: options.fleetDir ?? match?.program ?? peer?.program,
    owner: options.owner ?? match?.name ?? peer?.name, proofWorktree: options.proofWorktree ?? proof };
}

function completeFleetRoute(route: Partial<FleetRoute>): route is FleetRoute {
  return Boolean(route.fleetDir && isAbsolute(route.fleetDir) && route.owner && /^[a-zA-Z0-9_.-]+$/.test(route.owner)
    && route.proofWorktree && isAbsolute(route.proofWorktree));
}

/** Record the same copyable route whether the caller can dispatch it now or must supply missing arguments. */
function adviseFleetRoute(worktree: string, options: Partial<FleetRoute>, operation: "main-sync-record-remote" | "main-sync-inputs") {
  const route = fleetRouteFor(worktree, options);
  const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
  const command = `vibe-sessions.mjs ${operation} --worktree ${quote(worktree)} --fleet-dir ${quote(route.fleetDir ?? "<program>")}`
    + ` --fleet-owner ${quote(route.owner ?? "<owner>")} --proof-worktree ${quote(route.proofWorktree ?? "<proof-worktree>")}`;
  policyAdvisory({ code: "MAIN_SYNC_REMOTE_ROUTE", worktree, found: "Heavy work is barred on this host",
    suggest: `Run ${command} with the same granted context on stdin` });
  return completeFleetRoute(route) ? route : null;
}

/** The remote route a barred host or a named proof checkout selects. A named one never falls back to a local run. */
function selectedRoute(worktree: string, options: Partial<FleetRoute>, operation: "main-sync-record-remote" | "main-sync-inputs") {
  const route = heavyWorkBarred(process.env, worktree) ? adviseFleetRoute(worktree, options, operation)
    : options.proofWorktree ? fleetRouteFor(worktree, options) : null;
  if (route && completeFleetRoute(route)) return route;
  if (!options.proofWorktree) return null;
  const resolved = fleetRouteFor(worktree, options);
  const missing = [...(resolved.fleetDir ? [] : ["--fleet-dir"]), ...(resolved.owner ? [] : ["--fleet-owner"])];
  throw new MainSyncError(`--proof-worktree names a remote checkout, but ${missing.length
    ? `no fleet program registers this worktree, so ${missing.join(" and ")} could not be found`
    : "the program, owner or proof checkout is not usable (both paths must be absolute)"}. `
    + "Pass the missing option, or leave out --proof-worktree to run here", "NEEDS_CHANGE");
}

/**
 * The publication route owns both ends of the fleet call. Only the report from the
 * authenticated SSH child can reach the recorder; a detached caller file is diagnostic.
 */
export function runFleetMainSync(raw: unknown, { fleetDir, owner, proofWorktree }: FleetRoute): ReturnType<typeof validationResult> {
  if (!isAbsolute(fleetDir) || !isAbsolute(proofWorktree) || !/^[a-zA-Z0-9_.-]+$/.test(owner)) {
    throw new MainSyncError("Main-sync fleet validation needs an absolute program and proof path and a fleet owner");
  }
  const input = mainSyncInputSchema.parse(raw);
  const value = syncContext(input, "validate");
  const receipt = requireSyncReceipt(value);
  if (!isAncestor(value.place.root, receipt.mainSha)) throw new MainSyncError("Captured main is not merged into the result", "NEEDS_CHANGE");
  const identity = committedInputs(value.place.root);
  const recipe = selectedRecipe(value, receipt, identity);
  const witness: ValidationWitness = { operation: "main-sync-validate", transactionId: receipt.transactionId,
    ...identity, recipeSha256: recipeIdentity(recipe) };
  const request = requestArgument({ mainSha: receipt.mainSha, witness, commands: recipe.commands, e2eLimitations: recipe.e2eLimitations,
    ...(receipt.inputs ? { expectedInputs: expectedInputs(receipt.inputs, { paths: true }) } : {}),
    leadProvider: portableLeadProvider(sessionBinding(value.place.root)) });
  const fleet = fileURLToPath(new URL("../../../fleet-orchestrator/scripts/fleet.sh", import.meta.url));
  const temporary = mkdtempSync(join(tmpdir(), "vibe-main-sync-remote-"));
  try {
    const report = join(temporary, "report");
    const fd = openSync(report, "wx", 0o600);
    try {
      const tier = fleetSlotFor({ worktree: value.place.root, commands: recipe.commands.map(command => command.argv) });
      const execution = spawnSync("bash", [fleet, fleetDir, "remote", "slot", tier, owner, proofWorktree,
        "--shipped-plugin-script", "fleet-orchestrator/scripts/exact-tree-check.mjs", "main-sync", "--request-base64", request],
      { cwd: value.place.root, stdio: ["ignore", fd, "inherit"], timeout: validationEnvelopeMs(storedRecipe(identity, recipe)) });
      if (execution.error || execution.status !== 0) {
        throw new MainSyncError(`Fleet main-sync validation did not finish (${execution.error?.message ?? execution.status})`, "NEEDS_CHANGE");
      }
    } finally { closeSync(fd); }
    return recordRemoteMainSync({ ...input, report: readFleetMainSyncReport(report) }, "own-fleet-call");
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

/** The same source turn prepares input evidence without inventing a main capture or validation result. */
export function prepareMainSyncInputs(raw: unknown, capture?: (request: PristineRequest) => unknown, fleet: Partial<FleetRoute> = {}) {
  const value = syncContext(raw, "inputs");
  if (!capture) {
    const route = selectedRoute(value.place.root, fleet, "main-sync-inputs");
    if (route) return runFleetPristineInputs(raw, route);
  }
  return prepareMainSyncInputState(raw, value, capture);
}

function prepareMainSyncInputState(raw: unknown, value: ReturnType<typeof syncContext>, capture?: (request: PristineRequest) => unknown) {
  let identity = inspectInputInventory(value.place.root);
  const file = join(value.place.dir, MAIN_SYNC_FILE);
  const prior = existsSync(file) ? mainSyncStateSchema.parse(readPrivateJson(file)) : undefined;
  if (prior && (prior.worktree !== value.place.root || prior.branch !== value.place.branch
    || prior.operator.id !== value.place.session.operator.id || prior.operator.email !== value.place.session.operator.email
    || prior.originalBase !== value.place.session.baseCommit)) throw new MainSyncError("Input readiness belongs to another owned session");
  const previous = prior?.phase === "input-readiness" ? prior.previous : prior;
  if (previous && (!value.context.mainSyncTransactionId || previous.transactionId !== value.context.mainSyncTransactionId)) {
    throw new MainSyncError("Input readiness requires the current captured transaction", "NEEDS_CHANGE");
  }
  const selection = previous && previous.purpose === value.purpose && isAncestor(value.place.root, previous.mainSha)
    ? checkRecipe(value, previous) : undefined;
  const appeared = () => presentProducers(value.place.root).some(({ id }) => !identity.producers.some((known) => known.id === id));
  const captureInputs = () => {
    // Selecting the checks can run the repository's own tools; output they made belongs in this capture.
    if (appeared()) identity = inspectInputInventory(value.place.root);
    const origin = reusableInputOrigin(value, identity, prior?.inputs) ?? prepareInputOrigins(value, identity, identity.producers, capture);
    verifyInputReadiness(value.place.root, value.place.dir, origin);
    return origin;
  };
  let inputs;
  try { inputs = captureInputs(); }
  catch (error) {
    // Output that appeared during the capture gets one more; a set that keeps changing is refused with its paths.
    if (!(error instanceof MainSyncError) || !appeared()) throw error;
    inputs = captureInputs();
  }
  const state = { version: 1 as const, phase: "input-readiness" as const,
    transactionId: previous?.transactionId ?? prior?.transactionId ?? randomUUID(), worktree: value.place.root,
    branch: value.place.branch, operator: { id: value.place.session.operator.id, email: value.place.session.operator.email },
    originalBase: value.place.session.baseCommit, purpose: value.purpose, inputs, ...(previous ? { previous } : {}) };
  let witness: ValidationWitness | undefined;
  if (previous && selection) {
    const source = { headSha: inputs.headSha, treeSha: inputs.treeSha, inputSha256: inputs.inputSha256 };
    const recipe = storedRecipe(source, selection);
    state.previous = { ...previous, inputs, recipe };
    witness = { operation: "main-sync-validate", transactionId: previous.transactionId, ...source, recipeSha256: recipe.recipeSha256 };
  }
  syncContext(raw, "inputs");
  saveSyncReceipt(value.place.dir, state);
  return { status: "DONE", phase: state.phase, transactionId: state.transactionId,
    headSha: identity.headSha, treeSha: identity.treeSha, inputSha256: inputs.inputSha256, generatedFiles: inputs.files.length,
    ...(witness ? { validationWitness: witness } : {}) };
}

/** Offload only the pristine producer measurement over the owned fleet connection. */
export function runFleetPristineInputs(raw: unknown, { fleetDir, owner, proofWorktree }: FleetRoute) {
  if (!isAbsolute(fleetDir) || !isAbsolute(proofWorktree) || !/^[a-zA-Z0-9_.-]+$/.test(owner)) {
    throw new MainSyncError("Main-sync fleet inputs need an absolute program and proof path and a fleet owner");
  }
  const value = syncContext(raw, "inputs");
  const root = value.place.root;
  const fleet = fileURLToPath(new URL("../../../fleet-orchestrator/scripts/fleet.sh", import.meta.url));
  return prepareMainSyncInputState(raw, value, request => {
    const leadProvider = portableLeadProvider(sessionBinding(root));
    const encoded = Buffer.from(JSON.stringify({ request, leadProvider })).toString("base64");
    const tier = fleetSlotFor({ pristineInputs: true });
    const execution = spawnSync("bash", [fleet, fleetDir, "remote", "slot", tier, owner, proofWorktree,
      "--expected-head", request.source.headSha, "--shipped-plugin-script", "fleet-orchestrator/scripts/exact-tree-check.mjs",
      "main-sync-inputs", "--request-base64", encoded],
    { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], timeout: 60 * 60_000, maxBuffer: REMOTE_REPORT_MAX_BYTES });
    if (execution.error || execution.status !== 0) {
      throw new MainSyncError(`Fleet pristine input measurement did not finish (${execution.error?.message ?? execution.status})`, "NEEDS_CHANGE");
    }
    const lines = execution.stdout.split("\n").filter(line => line.startsWith("PRISTINE-INPUT-REPORT "));
    if (lines.length !== 1) throw new MainSyncError("Fleet input measurement returned no unique pristine report", "NEEDS_CHANGE");
    return capturedJson(lines[0]!.slice("PRISTINE-INPUT-REPORT ".length));
  });
}

const failedCloudRunSchema = z.object({ sessionId: z.string().nullish(), advisory: z.string().optional(), firstError: z.string().optional(),
  lanes: z.array(z.object({ passed: z.boolean().optional(), firstError: z.string().optional(), notRun: z.string().optional(),
    stderrTail: z.string().optional(), stdoutTail: z.string().optional() })).default([]) });

/** The run and the cloud's own failure from a validate result that did not pass; a run that printed none was stopped, or explained itself on stderr. */
function cloudFailureSummary(stdout: string, stopped?: Error): string {
  const unread = stopped ? `: ${stopped.message}` : "; its own error is printed above";
  let parsed;
  try { parsed = failedCloudRunSchema.safeParse(capturedJson(stdout)); } catch { return unread; }
  if (!parsed.success) return unread;
  const { sessionId, advisory, firstError, lanes } = parsed.data;
  const lane = lanes.find(({ passed }) => passed !== true);
  const cause = lane?.firstError ?? lane?.notRun ?? firstError ?? advisory;
  const output = (lane?.stderrTail || lane?.stdoutTail || "").trim().split("\n").slice(-10).join("\n");
  return [sessionId ? ` (session ${sessionId})` : "", cause ? `: ${cause}` : "",
    output && output !== cause ? `\nLast output:\n${output}` : ""].join("");
}

/** Run the owned witness via Claude validate and accept only the report imported by that same invocation. */
export function runCloudMainSync(raw: unknown, cloudOptions: unknown, execute = spawnSync) {
  const options = z.object({ branch: z.string(), model: z.string(), resultBranch: z.string().regex(/^proof\/[\w.-]+$/),
    tool: z.object({ commit: z.string().regex(/^[a-f0-9]{40}$/), ref: z.string() }).strict() }).strict().parse(cloudOptions);
  const input = mainSyncInputSchema.parse(raw);
  const value = syncContext(input, "validate");
  const receipt = requireSyncReceipt(value);
  const root = value.place.root;
  const stored = receipt.recipe;
  const witness = value.context.mainSyncValidation;
  if (!stored || !witness || !isAncestor(root, receipt.mainSha)) {
    throw new MainSyncError("Claude main-sync validation requires the current committed transaction and readiness witness", "NEEDS_CHANGE");
  }
  verifyRecipeWitness(stored, witness, receipt.transactionId);
  const identity = committedInputs(root);
  if (identity.headSha !== witness.headSha || identity.treeSha !== witness.treeSha || identity.inputSha256 !== witness.inputSha256) {
    throw new MainSyncError("Claude main-sync witness no longer matches local inputs", "NEEDS_CHANGE");
  }
  verifySelectedGeneratedInputs(root, stored.commands);
  const request = { provider: "claude", worktree: root, commit: witness.headSha, branch: options.branch, model: options.model,
    lanes: [{ name: "main-sync" }], mainSync: { witness, tool: options.tool },
    resultArtifact: { path: "vibe-main-sync-report.json", branch: options.resultBranch } };
  const temporary = mkdtempSync(join(tmpdir(), "vibe-main-sync-cloud-"));
  try {
    const file = join(temporary, "request.json");
    writeFileSync(file, JSON.stringify(request), { mode: 0o600, flag: "wx" });
    const worker = fileURLToPath(new URL("../../../../lib/vibe/scripts/cloud-worker.mjs", import.meta.url));
    const execution = execute(process.execPath, [worker, "validate", "--request", file], {
      cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], timeout: 105 * 60_000, maxBuffer: REMOTE_REPORT_MAX_BYTES,
    });
    if (execution.error || execution.status !== 0) {
      throw new MainSyncError(`Claude validation did not return a completed main-sync report${cloudFailureSummary(String(execution.stdout ?? ""), execution.error)}`, "NEEDS_CHANGE");
    }
    const exported = z.object({ provider: z.literal("claude"), commit: z.literal(witness.headSha), sessionId: z.string().min(1),
      passed: z.literal(true), lanes: z.array(z.object({ name: z.literal("main-sync"), ranOn: z.literal("claude-cloud"),
        exitCode: z.literal(0) })).length(1),
      artifact: z.object({ path: z.literal(request.resultArtifact.path), branch: z.literal(options.resultBranch), result: z.unknown() }) });
    const result = exported.safeParse(capturedJson(String(execution.stdout)));
    if (!result.success) {
      throw new MainSyncError("Claude did not export the exact main-sync validation artifact", "NEEDS_CHANGE");
    }
    return recordRemoteMainSync({ ...input, report: result.data.artifact.result }, "claude-cloud");
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

/**
 * Captures fresh main once, then stages an ordinary merge only in final-merge mode (`mainMergeDecision`);
 * otherwise the branch's own merge-base with main stands in as its main. Never commits or pushes.
 */
export function prepareMainSync(raw: unknown) {
  const value = syncContext(raw, "prepare");
  const root = value.place.root;
  const previousFile = join(value.place.dir, MAIN_SYNC_FILE);
  const state = existsSync(previousFile) ? mainSyncStateSchema.parse(readPrivateJson(previousFile)) : undefined;
  const previous = state?.phase === "input-readiness" ? state.previous : state;
  // A branch already 0 behind main changes nothing here, so it is not scanned: inputs, validate and push still take the
  // whole inventory (a 0-behind preparation once scanned for 37 minutes). A branch behind main proves its inputs once,
  // before the fetch; a branch 0 behind at the `ls-remote` read proves them after the fetch only if main moved past HEAD
  // in between. Either way the proof comes before a merge could touch them.
  let scanned = false;
  const scan = () => {
    const inventory = inspectInputInventory(root);
    // Generated inputs are proven once, after the merge; only a proof already recorded for this exact commit is rechecked here.
    if (state?.inputs?.headSha === inventory.headSha && state.inputs.treeSha === inventory.treeSha) committedInputs(root);
    scanned = true;
  };
  const advertisedMain = remoteMainSha(root);
  if (!advertisedMain || !isAncestor(root, advertisedMain)) scan();
  if (previous && (previous.worktree !== root || previous.branch !== value.place.branch
    || previous.originalBase !== value.place.session.baseCommit || previous.operator.id !== value.place.session.operator.id
    || previous.operator.email !== value.place.session.operator.email)) {
    throw new MainSyncError("Previous main-sync provenance belongs to another session; preserve it and inspect the owned evidence");
  }
  const desktopScript = fileURLToPath(new URL("../vibe-sessions.mjs", import.meta.url));
  const desktop = spawnSync(process.execPath, [desktopScript, "desktop-tab", "--worktree", root], {
    encoding: "utf8", timeout: 30000, maxBuffer: 1024 * 1024,
  });
  if (desktop.error || desktop.status !== 0) throw new MainSyncError("Could not verify the owned Desktop before changing its source");
  if (desktopSchema.parse(capturedJson(desktop.stdout)).running) throw new MainSyncError("Stop only this session's owned Desktop before main-sync", "NEEDS_DESKTOP_STOP");
  try { git(root, ["fetch", "origin", `refs/heads/${defaultBranchName((...args) => git(root, args))}`], { timeout: GIT_NETWORK_MS }); }
  catch { throw new MainSyncError("Fresh main fetch failed; nothing was published"); }
  const fetchedMain = git(root, ["rev-parse", "FETCH_HEAD^{commit}"]);
  if (!scanned && !isAncestor(root, fetchedMain)) scan();
  const startingHead = git(root, ["rev-parse", "HEAD"]);
  const common = git(root, ["merge-base", startingHead, fetchedMain]);
  const decision = mainMergeDecision(root, value.place.session, fetchedMain);
  const mainSha = decision.merge ? fetchedMain : common;
  const importedFiles = git(root, ["diff", "--name-status", "--no-renames", common, mainSha]).split("\n").filter(Boolean)
    .map((line) => { const tab = line.indexOf("\t"); return { status: line.slice(0, tab), path: line.slice(tab + 1) }; });
  const validationSince = value.place.session.vercel?.lastDeployedCommit
    ?? value.place.session.prototype?.deployedCommit ?? value.place.session.baseCommit;
  git(root, ["cat-file", "-e", `${validationSince}^{commit}`]);
  const receipt: MainSyncReceipt = { version: 1, transactionId: randomUUID(), worktree: root,
    branch: value.place.branch, operator: { id: value.place.session.operator.id, email: value.place.session.operator.email },
    purpose: value.purpose, preparationTurn: publicationTurn(value), mainSha, startingHead, originalBase: value.place.session.baseCommit,
    validationSince, fetchedAt: new Date().toISOString(), importedFiles,
    importedCommits: [...new Set([...(previous?.importedCommits ?? []),
      ...git(root, ["rev-list", `${common}..${mainSha}`]).split("\n").filter(Boolean)])],
    featureTestHistory: featureTestHistory(root, value.place.session.baseCommit, startingHead, previous), requestContinuations: [],
    ...(state?.inputs ? { inputs: state.inputs } : {}),
    ...(decision.merge ? {} : { deferredMain: { mainSha: fetchedMain, reason: decision.reason } }) };
  saveSyncReceipt(value.place.dir, receipt);
  if (!isAncestor(root, mainSha)) {
    try { git(root, ["merge", "--no-commit", "--no-ff", mainSha], { timeout: GIT_NETWORK_MS }); }
    catch {
      const conflicts = git(root, ["diff", "--name-only", "--diff-filter=U"]);
      throw new MainSyncError(`Ordinary main merge needs the SAME writer's conflict/source correction${conflicts ? `: ${conflicts}` : ""}; ROOT alone commits`, "NEEDS_CHANGE");
    }
  }
  const requiresCommit = existsSync(join(value.place.dir, "MERGE_HEAD"));
  return { status: requiresCommit ? "NEEDS_COMMIT" : "DONE", transactionId: receipt.transactionId,
    mainSha, originalBase: receipt.originalBase, headSha: git(root, ["rev-parse", "HEAD"]), requiresCommit, ...importedFileFacts(importedFiles),
    mainMerge: decision.merge ? "merged" : "deferred", mainMergeReason: decision.reason };
}

/** Only the same active source writer executes checks and creates the exact committed-result receipt. */
export function validateMainSync(raw: unknown, fleet: Partial<FleetRoute> = {}) {
  const value = syncContext(raw, "validate");
  const receipt = requireSyncReceipt(value);
  if (!isAncestor(value.place.root, receipt.mainSha)) throw new MainSyncError("Captured main is not merged into the result", "NEEDS_CHANGE");
  let identity = committedInputs(value.place.root);
  let validation = receipt.validation;
  const reuse = validation && validationMatches(value, receipt, identity)
    && (value.context.mainSyncCiRun || validation.commands.some(command => command.remote));
  if (!validation || !reuse) {
    const route = selectedRoute(value.place.root, fleet, "main-sync-record-remote");
    if (route) return runFleetMainSync(raw, route);
    validation = executeChecks(value, receipt, selectedRecipe(value, receipt, identity));
    identity = { headSha: validation.headSha, treeSha: validation.treeSha, inputSha256: validation.inputSha256 };
  } else {
    selectedRecipe(value, receipt, identity);
  }
  let ciEvidence = receipt.ciEvidence;
  if (ciEvidence && (ciEvidence.checkoutSha !== identity.headSha || ciEvidence.treeSha !== identity.treeSha
    || ciEvidence.inputSha256 !== identity.inputSha256)) ciEvidence = undefined;
  if (value.context.mainSyncCiRun) {
    if (remoteHead(value.place.root, value.place.branch) !== identity.headSha
      || (receipt.pushedHead !== identity.headSha && !alreadyPublished(value.place.session, identity.headSha))) {
      throw new MainSyncError("Exact handoff snapshot must be safely published before external coverage completion");
    }
    if (!validation.e2eLimitations.every((item) => isDesktopE2eLimitation(value.place.root, item))) {
      throw new MainSyncError("Selected required E2E has no verified external checked-source interface; handoff remains incomplete");
    }
    ciEvidence = verifyExternalCi(value, identity);
  }
  const after = committedInputs(value.place.root);
  if (after.headSha !== identity.headSha || after.treeSha !== identity.treeSha || after.inputSha256 !== identity.inputSha256) {
    throw new MainSyncError("Source changed during actual CI verification; no handoff completion was issued", "NEEDS_CHANGE");
  }
  // Recheck the current source owner too: a stopped turn cannot issue a late success receipt.
  syncContext(raw, "validate");
  const next = { ...requireSyncReceipt(value), validation, ...(ciEvidence ? { ciEvidence } : {}) };
  delete next.failedChecks;
  if (!ciEvidence) delete next.ciEvidence;
  if (receipt.pushedHead !== identity.headSha) delete next.pushedHead;
  saveSyncReceipt(value.place.dir, next);
  return validationResult(value, receipt, validation, ciEvidence);
}

/**
 * Validate a remote report's claimed scope. Only on a host whose heavy work is barred (heavy-bar.mjs: the fleet config's
 * LOCAL_HEAVY_BARRED, else the environment's), a report
 * that ran this exact commit under this transaction's validation witness, with each command's log matching its digest,
 * becomes the validation receipt (AC-1); anywhere else it is refused as before (AC-2). A report this process read from
 * its own fleet call needs no barred host: the person named the remote checkout and no caller handled the report.
 */
export function recordRemoteMainSync(raw: unknown, transport: "fleet" | "own-fleet-call" | "claude-cloud" = "fleet") {
  const { report, ...input } = mainSyncRemoteInputSchema.parse(raw);
  const remote = report.validation;
  const failing = remote.commands.find((command) => command.exitCode !== 0);
  if (failing) throw new MainSyncError(`Remote check report has a failing check: ${failing.argv.join(" ")}`, "NEEDS_CHANGE");
  // Only the registered writer may present the report; caller identity does not authenticate its command artifacts.
  const value = syncContext(input, "validate");
  const receipt = requireSyncReceipt(value);
  if (!isAncestor(value.place.root, receipt.mainSha)) throw new MainSyncError("Captured main is not merged into the result", "NEEDS_CHANGE");
  const identity = committedInputs(value.place.root);
  if (remote.treeSha !== identity.treeSha) throw new MainSyncError("Remote check report names another tree than committed HEAD", "NEEDS_CHANGE");
  if (remote.inputSha256 !== identity.inputSha256) throw new MainSyncError("Remote check report names other committed inputs", "NEEDS_CHANGE");
  const recipe = selectedRecipe(value, receipt, identity);
  if (JSON.stringify(recipe.commands.map(commandIdentity)) !== JSON.stringify(remote.commands.map(commandIdentity))
    || JSON.stringify(recipe.e2eLimitations) !== JSON.stringify(remote.e2eLimitations)) {
    throw new MainSyncError("Remote check report ran another matrix than this session's recipe", "NEEDS_CHANGE");
  }
  if (transport === "fleet" && !heavyWorkBarred(process.env, value.place.root)) {
    throw new MainSyncError(
      "Remote check report has no authenticated command artifacts; run canonical validation in this checkout",
      "NEEDS_CHANGE",
    );
  }
  if (remote.headSha !== identity.headSha) throw new MainSyncError("Remote check report ran another commit than committed HEAD", "NEEDS_CHANGE");
  const expected = { operation: "main-sync-validate", transactionId: receipt.transactionId, headSha: identity.headSha,
    treeSha: identity.treeSha, inputSha256: identity.inputSha256, recipeSha256: recipeIdentity(recipe) };
  const witness = report.witness;
  if (!witness || (Object.keys(expected) as (keyof typeof expected)[]).some((key) => witness[key] !== expected[key])) {
    throw new MainSyncError("Remote check report is bound to another validation witness", "NEEDS_CHANGE");
  }
  if (remote.commands.some((command) => command.logText === undefined || digest(Buffer.from(command.logText)) !== command.sha256)) {
    throw new MainSyncError("Remote command log does not match its digest", "NEEDS_CHANGE");
  }
  // Recheck the current source owner before the receipt changes, as canonical validation does.
  syncContext(input, "validate");
  const commands = remote.commands.map(({ logText, ...command }, index) => {
    const log = join(value.place.dir, `vibe-main-sync-${receipt.transactionId}-remote-${index}.log`);
    writeFileSync(log, logText!, { mode: 0o600 });
    return { ...command, log, remote: { host: transport === "claude-cloud" ? transport : report.host, commit: remote.headSha, logSha256: command.sha256 } };
  });
  const validation = { headSha: identity.headSha, treeSha: identity.treeSha, inputSha256: identity.inputSha256, commands,
    checkedAt: remote.checkedAt, e2eLimitations: remote.e2eLimitations };
  const next = { ...requireSyncReceipt(value), validation };
  delete next.failedChecks;
  delete next.ciEvidence;
  if (receipt.pushedHead !== identity.headSha) delete next.pushedHead;
  saveSyncReceipt(value.place.dir, next);
  return validationResult(value, receipt, validation);
}

/** Claude's Root-bound witness pins the recipe selected for exactly these committed inputs. */
function selectedRecipe(value: ReturnType<typeof syncContext>, receipt: MainSyncReceipt, identity: ReturnType<typeof committedInputs>) {
  if (value.context.runtime === "claude") {
    if (!value.context.mainSyncValidation || !receipt.recipe) throw new MainSyncError("Canonical Claude validation requires the Root readiness witness", "NEEDS_CHANGE");
    verifyRecipeWitness(receipt.recipe, value.context.mainSyncValidation, receipt.transactionId);
  }
  const recipe = checkRecipe(value, receipt);
  const selectedIdentity = committedInputs(value.place.root);
  if (selectedIdentity.headSha !== identity.headSha || selectedIdentity.treeSha !== identity.treeSha
    || selectedIdentity.inputSha256 !== identity.inputSha256) throw new MainSyncError("Validation inputs changed during canonical recipe discovery", "NEEDS_CHANGE");
  if (value.context.runtime === "claude") {
    if (!receipt.recipe) throw new MainSyncError("Canonical validation recipe is missing", "NEEDS_CHANGE");
    if (receipt.recipe.headSha !== identity.headSha || receipt.recipe.treeSha !== identity.treeSha || receipt.recipe.inputSha256 !== identity.inputSha256
      || recipeIdentity(recipe) !== receipt.recipe.recipeSha256) throw new MainSyncError("Actual validation inputs or selected recipe changed after launch", "NEEDS_CHANGE");
  }
  return recipe;
}

function validationResult(value: ReturnType<typeof syncContext>, receipt: MainSyncReceipt,
  validation: NonNullable<MainSyncReceipt["validation"]>, ciEvidence?: MainSyncReceipt["ciEvidence"]) {
  // The Desktop Electron lane never runs on a vibe machine; the post-merge run covers it, so it does not hold the
  // handoff or a requested pull request. Any other limitation still needs CI evidence.
  const e2eLeftForCi = validation.e2eLimitations.filter((item) => isDesktopE2eLimitation(value.place.root, item))
    .map((item) => ({ argv: item.argv, coveredBy: desktopE2ePostMergeCoverage(value.place.root)! }));
  const requiredE2eComplete = validation.e2eLimitations.length === e2eLeftForCi.length || Boolean(ciEvidence);
  const { mainPreexistingFailures, flakyChecks, machineLimitedChecks, unverifiedMainComparisons } = comparedChecks(validation.commands);
  const unchecked = uncheckedReason(value.purpose, validation.commands.length);
  return { status: (value.purpose === "handoff" && !requiredE2eComplete) || unchecked ? "NEEDS_REVIEW" : "DONE",
    ...(unchecked ? { unchecked } : {}),
    publicationReady: true, requiredE2eComplete, transactionId: receipt.transactionId, mainSha: receipt.mainSha,
    headSha: validation.headSha, treeSha: validation.treeSha, commandCount: validation.commands.length,
    purpose: value.purpose, validationScope: "publication-preparation", e2eLimitations: validation.e2eLimitations,
    ...(e2eLeftForCi.length && !ciEvidence ? { e2eLeftForCi } : {}),
    ...(mainPreexistingFailures.length ? { mainPreexistingFailures } : {}), ...(flakyChecks.length ? { flakyChecks } : {}),
    ...(unverifiedMainComparisons.length ? { unverifiedMainComparisons } : {}),
    ...(machineLimitedChecks.length ? { machineLimitedChecks } : {}),
    ...(ciEvidence ? { ciEvidence } : {}) };
}

/** Pushes only the explicit admitted commit through normal hooks; it never force-pushes or commits. */
export function pushMainSync(raw: unknown) {
  const { value, receipt, identity } = admitted(raw, "push");
  const consumed = consumePublication(value, receipt);
  if (alreadyPublished(value.place.session, identity.headSha) && remoteHead(value.place.root, value.place.branch) === identity.headSha) {
    return { status: "DONE", pushed: false, alreadyPublished: true, transactionId: receipt.transactionId,
      headSha: identity.headSha, mainSha: receipt.mainSha };
  }
  try { git(value.place.root, ["push", "-u", "origin", `${identity.headSha}:refs/heads/${value.place.branch}`], { timeout: GIT_NETWORK_MS }); }
  catch { throw new MainSyncError("Normal pre-push/push refused the exact validated result; nothing was requested"); }
  const current = committedInputs(value.place.root);
  if (current.headSha !== identity.headSha || current.inputSha256 !== identity.inputSha256) {
    throw new MainSyncError("Source changed during push; the validated commit was pushed but no current environment request is authorized", "NEEDS_CHANGE");
  }
  syncContext(raw, "push");
  saveSyncReceipt(value.place.dir, { ...consumed, pushedHead: identity.headSha });
  return { status: "DONE", pushed: true, alreadyPublished: false, transactionId: receipt.transactionId,
    headSha: identity.headSha, mainSha: receipt.mainSha };
}

const previewDigest = z.string().regex(/^[a-f0-9]{64}$/);
const remotePreviewSchema = z.object({
  host: z.string().min(1).max(255), branch: z.string(), owner: previewDigest,
  originalBase: commitSchema, mainSha: commitSchema, transactionId: z.string().uuid(),
  headSha: commitSchema, treeSha: commitSchema, inputSha256: previewDigest,
  trackedInputSha256: previewDigest, generatedInputs: z.boolean(),
}).strict();

function previewOwner(operator: { id: string; email: string }) {
  return digest(JSON.stringify([operator.id, operator.email]));
}

/** Read the producing checkout's actual, log-backed build validation over the fleet transport. */
export function remotePreviewEvidence(worktree: string) {
  const place = ownedSyncCheckout(worktree);
  const state = mainSyncStateSchema.parse(readPrivateJson(join(place.dir, MAIN_SYNC_FILE)));
  const receipt = state.phase === "input-readiness" ? state.previous : state;
  const identity = committedInputs(place.root);
  if (!receipt || receipt.purpose !== "build" || receipt.worktree !== place.root || receipt.branch !== place.branch
    || receipt.originalBase !== place.session.baseCommit || previewOwner(receipt.operator) !== previewOwner(place.session.operator)
    || !validationMatches({ place, purpose: "build" }, receipt, identity)) {
    throw new MainSyncError("Remote checkout has no matching preview validation", "NEEDS_CHANGE");
  }
  const { transactionId, originalBase, mainSha, branch } = receipt;
  const trackedInputSha256 = receipt.inputs?.trackedInputSha256 ?? identity.inputSha256;
  return { ...identity, transactionId, originalBase, mainSha, branch, host: hostname(), owner: previewOwner(receipt.operator),
    trackedInputSha256, generatedInputs: trackedInputSha256 !== identity.inputSha256 };
}

function readFleetPreview(value: ReturnType<typeof syncContext>, worktree: string, head: string) {
  const route = fleetRouteFor(value.place.root, { proofWorktree: worktree }, value.place.branch);
  if (!completeFleetRoute(route)) throw new MainSyncError("Preview validation needs an active fleet registration for this branch", "NEEDS_CHANGE");
  const fleet = fileURLToPath(new URL("../../../fleet-orchestrator/scripts/fleet.sh", import.meta.url));
  const read = spawnSync("bash", [fleet, route.fleetDir, "remote", "slot", "preview-evidence", route.owner, worktree,
    "--expected-head", head, "--installed-plugin-script", "skills/vibe/scripts/dist/main-sync.mjs", "preview-evidence", worktree],
  { cwd: value.place.root, encoding: "utf8", timeout: 90_000, maxBuffer: 64 * 1024 });
  if (read.error || read.status !== 0) throw new MainSyncError("Could not read the fleet checkout's preview validation", "NEEDS_CHANGE");
  const lines = read.stdout.split("\n").filter(line => line.startsWith("VIBE_PREVIEW_EVIDENCE "));
  if (lines.length !== 1) throw new MainSyncError("Fleet checkout did not return unique preview evidence", "NEEDS_CHANGE");
  return capturedJson(lines[0]!.slice("VIBE_PREVIEW_EVIDENCE ".length));
}

/** Requests use either the local transaction or verified remote evidence for first preview creation. */
export function admitMainSyncRequest(raw: unknown, readRemote: typeof readFleetPreview = readFleetPreview) {
  const value = syncContext(raw, "request");
  if (value.context.recordAction === "create" && value.purpose === "build" && !requireSyncReceipt(value, true)) {
    const { root, branch, session } = value.place;
    const remoteWorktree = value.input.remoteProofWorktree ?? fleetRouteFor(root, {}, branch).proofWorktree;
    if (!remoteWorktree) {
      throw new MainSyncError("Canonical redeploy required: no fresh main-sync transaction or recorded fleet proof checkout. Supply env-ctl request --proof-worktree <remote checkout>.", "NEEDS_CHANGE");
    }
    const identity = trackedInputs(root);
    if (!isAbsolute(remoteWorktree)) throw new MainSyncError("Remote preview evidence needs an absolute proof checkout");
    const proof = remotePreviewSchema.parse(readRemote(value, remoteWorktree, identity.headSha));
    if (proof.branch !== branch || proof.owner !== previewOwner(session.operator) || proof.originalBase !== session.baseCommit
      || (value.context.mainSyncTransactionId && proof.transactionId !== value.context.mainSyncTransactionId)
      || (value.input.transactionId && proof.transactionId !== value.input.transactionId)
      || proof.headSha !== identity.headSha || proof.treeSha !== identity.treeSha || proof.trackedInputSha256 !== identity.inputSha256
      || (!proof.generatedInputs && proof.inputSha256 !== identity.inputSha256)
      || !isAncestor(root, proof.mainSha)) throw new MainSyncError("Remote preview validation names another session or committed result", "NEEDS_CHANGE");
    if (remoteHead(root, branch) !== identity.headSha) throw new MainSyncError("Remote preview validation does not match the published branch head", "NEEDS_CHANGE");
    const current = trackedInputs(root);
    syncContext(raw, "request");
    if (current.headSha !== identity.headSha || current.treeSha !== identity.treeSha || current.inputSha256 !== identity.inputSha256) {
      throw new MainSyncError("Preview inputs changed while reading remote validation", "NEEDS_CHANGE");
    }
    return { transactionId: proof.transactionId, headSha: identity.headSha, mainSha: proof.mainSha, alreadyPublished: false };
  }
  const { receipt, identity } = admitted(raw, "request", value);
  if (remoteHead(value.place.root, value.place.branch) !== identity.headSha
    || (receipt.pushedHead !== identity.headSha && !alreadyPublished(value.place.session, identity.headSha))) {
    throw new MainSyncError("Canonical redeploy required before this request-only action: validated result is not published", "NEEDS_CHANGE");
  }
  const publisher = isPublisherContext({ ...value.context, exclusiveRecordTurn: true });
  if (publisher) consumePublication(value, receipt);
  else consumeRequestContinuation(value, receipt);
  return { transactionId: receipt.transactionId, headSha: identity.headSha, mainSha: receipt.mainSha,
    alreadyPublished: publisher && value.purpose === "handoff" && alreadyPublished(value.place.session, identity.headSha) };
}

/** Canonical prototype sharing consumes the same proof without inventing an app environment or alias. */
export function admitMainSyncShare(raw: unknown) {
  const { value, receipt, identity } = admitted(raw, "share");
  if (!isOwnedPrototypeSession(value.place.session,value.place.branch)) throw new MainSyncError("Canonical share requires an owned prototype branch");
  consumePublication(value, receipt);
  return { transactionId: receipt.transactionId, headSha: identity.headSha, mainSha: receipt.mainSha,
    alreadyPublished: alreadyPublished(value.place.session, identity.headSha) && remoteHead(value.place.root, value.place.branch) === identity.headSha };
}

/** Read-only inventory uses the captured main, never a later tracking-ref value masquerading as its sync base. */
export function readMainSyncProvenance(worktree: string) {
  const place = ownedSyncCheckout(worktree, { allowStaleBranch: true });
  const file = join(place.dir, MAIN_SYNC_FILE);
  if (!existsSync(file)) return undefined;
  const state = mainSyncStateSchema.parse(readPrivateJson(file));
  const value = state.phase === "input-readiness" ? state.previous : state;
  if (!value) return undefined;
  if (value.worktree !== place.root || value.branch !== place.branch || value.originalBase !== place.session.baseCommit
    || value.operator.id !== place.session.operator.id || value.operator.email !== place.session.operator.email) return undefined;
  const merge = join(place.dir, "MERGE_HEAD");
  const pendingMerge = existsSync(merge) && git(place.root, ["rev-parse", "MERGE_HEAD"]) === value.mainSha;
  if (!pendingMerge && !isAncestor(place.root, value.mainSha)) return undefined;
  return { mainSha: value.mainSha, originalBase: value.originalBase, importedFiles: value.importedFiles,
    featureTestHistory: value.featureTestHistory, transactionId: value.transactionId, pendingMerge };
}

function admitted(raw: unknown, operation: "push" | "request" | "share", value = syncContext(raw, operation)) {
  const receipt = requireSyncReceipt(value);
  if (receipt.publicationTurn && (operation !== "request" || isPublisherContext({ ...value.context, exclusiveRecordTurn: true }))
    && JSON.stringify(receipt.publicationTurn) !== JSON.stringify(publicationTurn(value))) {
    throw new MainSyncError("Canonical redeploy requires fresh preparation for this distinct publication turn", "NEEDS_CHANGE");
  }
  const identity = committedInputs(value.place.root);
  if (!validationMatches(value, receipt, identity)) {
    throw new MainSyncError("Canonical redeploy required: exact committed validation proof is missing or stale", "NEEDS_CHANGE");
  }
  return { value, receipt, identity };
}

function validationMatches(value: Pick<ReturnType<typeof syncContext>, "place" | "purpose">, receipt: MainSyncReceipt,
  identity: ReturnType<typeof committedInputs>) {
  const proof = receipt.validation;
  if (!proof || proof.headSha !== identity.headSha || proof.treeSha !== identity.treeSha
    || proof.inputSha256 !== identity.inputSha256 || !isAncestor(value.place.root, receipt.mainSha)) {
    return false;
  }
  const expected = checkRecipe(value, receipt);
  // A barred host's remote receipt counts only when every command ran remotely on this exact commit (AC-1).
  const remote = proof.commands.filter((command) => command.remote).length;
  if (remote && (remote !== proof.commands.length || proof.commands.some((command) => command.remote!.commit !== identity.headSha))) return false;
  if (JSON.stringify(expected.commands.map(commandIdentity)) !== JSON.stringify(proof.commands.map(commandIdentity))
    || JSON.stringify(expected.e2eLimitations) !== JSON.stringify(proof.e2eLimitations)) {
    return false;
  }
  for (const [index, command] of proof.commands.entries()) {
    const prefix = `vibe-main-sync-${receipt.transactionId}-`;
    // Canonical local validation logs, or the remote logs a barred host's receipt stored, are admissible.
    const permitted = command.remote ? [join(value.place.dir, `${prefix}remote-${index}.log`)] : [`${prefix}${index}.log`, ...[0, 1].flatMap((attempt) => ["", "-rerun", "-main"]
      .map((suffix) => `${prefix}${attempt}-${index}${suffix}.log`)), `${prefix}main-bootstrap.log`]
      .map((name) => join(value.place.dir, name));
    const evidence = [{ log: command.log, sha256: command.sha256 }, ...(command.comparison ? comparisonLogs(command.comparison) : [])];
    for (const { log: file, sha256 } of evidence) {
      if (!permitted.includes(file)) throw new MainSyncError("Actual command evidence path changed", "NEEDS_CHANGE");
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024 * 1024
        || digest(readFileSync(file)) !== sha256) throw new MainSyncError("Actual command evidence changed; validation is required", "NEEDS_CHANGE");
    }
    if (command.comparison && !mainComparisonMatches(command.comparison)) return false;
    if (command.comparison && command.comparison.mainSha !== receipt.mainSha) throw new MainSyncError("Main comparison names another main", "NEEDS_CHANGE");
  }
  return true;
}

function commandIdentity(item: { argv: string[]; bindings?: Record<string, string>; cwd?: string }) {
  return { argv: item.argv, ...(item.bindings ? { bindings: item.bindings } : {}), ...(item.cwd ? { cwd: item.cwd } : {}) };
}

function publicationTurn(value: ReturnType<typeof syncContext>) {
  const { runtime, workerId, requestId, lease } = value.context;
  return { runtime, workerId, requestId, lease };
}

function consumePublication(value: ReturnType<typeof syncContext>, receipt: MainSyncReceipt) {
  const consumed = { ...receipt, publicationTurn: publicationTurn(value),
    requestContinuations: receipt.publicationTurn ? receipt.requestContinuations : value.context.mainSyncRequestContinuations ?? [] };
  saveSyncReceipt(value.place.dir, consumed);
  return consumed;
}

function consumeRequestContinuation(value: ReturnType<typeof syncContext>, receipt: MainSyncReceipt) {
  const index = receipt.requestContinuations.findIndex((intent) => intent.runtime === value.context.runtime
    && intent.requestId === value.context.requestId && intent.recordAction === value.context.recordAction);
  const intent = receipt.requestContinuations[index];
  const turn = publicationTurn(value);
  if (!receipt.publicationTurn || !intent || (intent.turn && JSON.stringify(intent.turn) !== JSON.stringify(turn))) {
    throw new MainSyncError("Canonical redeploy requires fresh preparation: no parent-authorized current-operation continuation", "NEEDS_CHANGE");
  }
  const continuations = [...receipt.requestContinuations];
  continuations[index] = { ...intent, turn };
  saveSyncReceipt(value.place.dir, { ...receipt, requestContinuations: continuations });
}

/**
 * Whether a publication merges fresh main (operator ruling, 2026-10-21: QA the feature-complete head,
 * conflicts included, then merge main once). Only final-merge mode (`vibe-sessions.mjs touch
 * --main-merge final`, set once QA passes or when the person asks for a main merge now) merges it.
 */
function mainMergeDecision(root: string, session: MainSyncSession, mainSha: string) {
  if (isAncestor(root, mainSha)) return { merge: true, reason: "main is already merged" };
  if (session.mainMerge === "final") return { merge: true, reason: "final-merge mode" };
  return { merge: false, reason: "main waits for final-merge mode" };
}

function isAncestor(root: string, commit: string) {
  try { git(root, ["merge-base", "--is-ancestor", commit, "HEAD"]); return true; }
  catch { return false; }
}
/** The commit origin's main names, read without fetching; empty when it cannot be read, so the caller scans. */
function remoteMainSha(root: string) {
  try { return remoteHead(root, defaultBranchName((...args) => git(root, args))); }
  catch { return ""; }
}
function remoteHead(root: string, branch: string) {
  const ref = `refs/heads/${branch}`;
  try {
    const matches = git(root, ["ls-remote", "origin", ref], { timeout: GIT_NETWORK_MS }).split("\n")
      .map(line => line.split("\t")).filter(([, name]) => name === ref);
    return matches.length === 1 ? commitSchema.parse(matches[0]![0]) : "";
  } catch { throw new MainSyncError("Could not verify the exact remote branch result"); }
}
function alreadyPublished(session: ReturnType<typeof syncLocation>["session"], head: string) {
  if (isOwnedPrototypeSession(session)) {
    try { return requirePrototypePublication(session, head).deployedCommit === head; }
    catch { return false; }
  }
  return session.vercel?.lastDeployedCommit === head && Boolean(session.vercel.verifiedAt && session.vercel.verifiedRequestId)
    && (!session.lastRequestId || session.lastRequestId === session.vercel.verifiedRequestId);
}

function featureTestHistory(root: string, originalBase: string, startingHead: string, previous?: MainSyncReceipt) {
  const entries = new Map((previous?.featureTestHistory ?? []).map((entry) => [`${entry.commit}:${entry.path}`, entry]));
  const knownImports = new Set(previous?.importedCommits ?? []);
  const commits = git(root, ["rev-list", "--first-parent", `${originalBase}..${startingHead}`]).split("\n").filter(Boolean);
  // A test path by name, or one under the repository's own test roots (its recipe's `testHistory`).
  const repositoryTests = mainSyncRecipe(root).testHistory;
  const isTestPath = (path: string) => TEST_HISTORY_PATH.test(path) || (repositoryTests !== undefined && new RegExp(repositoryTests).test(path));
  for (const commit of commits) {
    if (knownImports.has(commit)) continue;
    const parents = git(root, ["rev-list", "--parents", "-n", "1", commit]).split(" ").slice(1);
    const paths = git(root, ["diff", "--name-only", parents[0]!, commit]).split("\n").filter(Boolean);
    for (const path of paths) {
      if (!isTestPath(path)) continue;
      // Exact non-first-parent adoption is import; a newly combined assertion remains feature evidence.
      const result = git(root, ["ls-tree", commit, "--", path]);
      if (parents.slice(1).some((parent) => git(root, ["ls-tree", parent, "--", path]) === result)) continue;
      entries.set(`${commit}:${path}`, { commit, path });
    }
  }
  return [...entries.values()].sort((left, right) => left.commit.localeCompare(right.commit) || left.path.localeCompare(right.path));
}

/** Failures that also fail on the captured main go on the ticket for engineering; they never block publication. */
function comparedChecks(commands: NonNullable<MainSyncReceipt["validation"]>["commands"]) {
  const mainPreexistingFailures = [];
  const flakyChecks = [];
  const machineLimitedChecks = [];
  const unverifiedMainComparisons = [];
  for (const command of commands) {
    const comparison = command.comparison;
    if (comparison?.classification === "main-preexisting") {
      mainPreexistingFailures.push({ check: command.argv.join(" "), mainSha: comparison.mainSha,
        failures: comparison.failures, sessionExitCode: command.exitCode, mainExitCode: comparison.main.exitCode, mainArgv: comparison.main.argv,
        log: command.log, mainLog: comparison.main.log });
    } else if (comparison?.classification === "unverified") {
      unverifiedMainComparisons.push({ check: command.argv.join(" "), mainSha: comparison.mainSha,
        reason: comparison.reason, log: command.log, mainLog: comparison.main.log });
    } else if (comparison?.classification === "machine-limited") {
      machineLimitedChecks.push({ check: command.argv.join(" "), mainSha: comparison.mainSha, timeoutMs: command.timeoutMs,
        log: command.log, mainLog: comparison.main.log });
    } else if (comparison?.classification === "flaky") {
      flakyChecks.push({ check: command.argv.join(" "), mainSha: comparison.mainSha,
        logs: comparison.sessionRuns.map((run) => run.log), mainLog: comparison.main.log });
    }
  }
  return { mainPreexistingFailures, flakyChecks, machineLimitedChecks, unverifiedMainComparisons };
}


if (isEntryPoint(import.meta.url) && process.argv[2] === "preview-evidence") {
  try { process.stdout.write(`VIBE_PREVIEW_EVIDENCE ${JSON.stringify(remotePreviewEvidence(process.argv[3] ?? process.cwd()))}\n`); }
  catch { process.exitCode = 1; }
}
