import { policyAdvisory } from "../../../plugins/vibe/lib/vibe/scripts/policy-advisory.mjs";
import { readGitInventory } from "../../../plugins/vibe/lib/vibe/scripts/git-inventory.mjs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { git, readSessionRecord } from "../../../plugins/vibe/lib/vibe/scripts/session-record.mjs";
import { isLocalFix, localFixPaths } from "../../../plugins/vibe/lib/vibe/scripts/local-fix-paths.mjs";
import { MAX_CHECK_MS, MainSyncError, mainSyncStateSchema, requirePortableOrigin, type MainComparison, type MainSyncReceipt, type OriginProof, type e2eLimitationSchema } from "./main-sync-contracts.js";
import { committedIdentity, digest, syncContext, readPrivateJson, writePrivateSyncReport, saveSyncReceipt, MAIN_SYNC_FILE } from "./main-sync-state.js";
import { CapturedMainComparison, comparisonLogs, runBounded } from "./main-sync-main-comparison.js";
import { comparisonBudgetMs } from "./main-sync-validation-recipe.js";
import { discoverRequiredE2eLanes, type CheckCommand } from "./main-sync-lanes.js";
import { GENERATED_BIOME_PATH, MAX_INPUT_BYTES, verifyGeneratedBiomeInput } from "./main-sync-generated-input.js";
import { committedLocalPlans } from "../../../plugins/vibe/skills/vibe/scripts/local-plans.mjs";
import { artifactRootOf, isPlanFile, planPrefixesOf } from "./main-sync-plan-folder.js";
import { invalidReportParent, privateInputVerifier, verifyPrivateRoot, verifyEvidencePath } from "./main-sync-private-inputs.js";
import { inputProducers, presentProducers, producerInputProblems, producerFor, producerFiles, producerPackage, producerOwnerInputs, verifyProducerInputs, verifyProducerInputsForOrigin } from "./main-sync-input-catalog.js";
import { isOwnedPrototypeSession } from "../../../plugins/vibe/skills/vibe/scripts/prototype-session.mjs";
import { checkSteps, reportOutputsFor, runLeftoverScope, type MainSyncStep } from "./main-sync-recipe.js";
import { originIdentity, sameOriginFiles } from "./main-sync-input-files.js";
import { capturedProducers, compareProducers, type MeasuredProducer } from "./main-sync-input-differences.js";
import { checkoutLocation, isRecordedWriter } from "./ledger.js";
import { bindCheckBudgets } from "./main-sync-budget.js";
import { verifyReportRecipe } from "./main-sync-report-inputs.js";
import { checkCwd, checkEnvironment, checkSelection, verifyCheckExecution } from "./main-sync-check-command.js";
import { recheckSelectedProduction, selectedRecoveryReserve } from "./main-sync-check-production.js";
import { verifySelectedGeneratedInputs } from "./main-sync-required-generated.js";
import { performance } from "node:perf_hooks";
import { relative } from "node:path";
import { packageOwnerPaths, packageTupleIdentity } from "./main-sync-package-owner.js";

const EXECUTABLE_INPUT = /(?:\.(?:[cm]?js|tsx?|jsx|py|sh|jsonc?|ya?ml|toml|css|scss|html|sql|prisma)$|(?:^|\/)\.(?:npmrc|nvmrc)|(?:^|\/)(?:package-lock|pnpm-lock))/;
const BIOME_PATHS_PER_COMMAND = 120;
const SOURCE_PATH = /\.(?:[cm]?js|tsx?|jsx|py|sh|jsonc?|ya?ml|toml|css|scss)$/;
const PRIVATE_ARTIFACT = /\.(?:md|json|log|txt|png|webp)$/;
const CACHE_SEGMENTS = new Set(["node_modules", ".next", ".turbo", "dist", "storybook-static", ".cache"]);
/** Git leaves these out of a listing: nothing below reads them, and naming every installed file took about 190 MB a time. */
const WITHOUT_CACHES = ["--", ...[...CACHE_SEGMENTS].map((segment) => `:(exclude,glob)**/${segment}/**`)];
/** A person's own agent and editor config: ignored files here are never a validation input. */
const LOCAL_CONFIG_DIRS = new Set([".codex", ".claude", ".agents", ".vscode", ".idea"]);

/** Every tracked byte/mode and nonprivate executable overlay must match the committed publication tree. */
export function committedInputs(root: string) {
  const inspected = inspectInventory(root, "origin");
  const before = inspected.inventory;
  if (!before.producers.length) return { headSha: before.headSha, treeSha: before.treeSha, inputSha256: before.inputSha256 };
  const metadata = inspected.metadata!;
  const file = join(metadata, MAIN_SYNC_FILE);
  if (!existsSync(file)) throw new MainSyncError("Canonical source input readiness is required before generated dependencies can be consumed", "NEEDS_CHANGE");
  const state = mainSyncStateSchema.parse(readPrivateJson(file));
  if (state.worktree !== root) throw new MainSyncError("Generated input origin belongs to another worktree", "NEEDS_CHANGE");
  const proof = state.inputs;
  if (!proof) throw new MainSyncError("Canonical source input readiness proof is missing", "NEEDS_CHANGE");
  verifyOriginProof(root, metadata, before, proof);
  return { headSha: before.headSha, treeSha: before.treeSha, inputSha256: proof.inputSha256 };
}

/** Recheck the pending receipt against the current checkout before publishing it to disk. */
export function verifyInputReadiness(root: string, metadata: string, proof: OriginProof) {
  const inventory = inspectInputInventory(root);
  // The inventory can run the Biome derivative probe after it selects producers. Sample the roots again after that probe.
  verifyOriginProof(root, metadata, { ...inventory, producers: presentProducers(root) }, proof);
}

/** Inventory is not admission: only source preparation or a verified canonical origin can consume its generated set. */
export function inspectInputInventory(root: string) {
  return inspectInventory(root, "standalone").inventory;
}

/**
 * Item 144's run leftover check (AC-91), for the handoff inventory alone: each undeclared git-ignored executable a run
 * left in the recipe's run scope, in byte order. Main sync's own inputs, preparation and recheck pass every ignored file
 * (#446), since an ignored file is never a validation input.
 */
export function runLeftovers(root: string): string[] {
  const inScope = runLeftoverScope(root);
  const reportOutputs = reportOutputsFor(root);
  const artifactRoot = artifactRootOf(root);
  const headSha = git(root, ["rev-parse", "HEAD"]).trim();
  const verifyPlan = privateInputVerifier(root, headSha);
  return readGitInventory(root, ["ls-files", "--others", "--exclude-standard", "-z", "--ignored", ...WITHOUT_CACHES]).split("\0")
    .filter((file) => {
      const classified = file && inScope(file) ? classifyUntrackedPath(root, file, true, headSha, reportOutputs, artifactRoot, verifyPlan) : null;
      return classified !== null && "unclaimed" in classified;
    })
    .sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
}

/**
 * What one untracked or ignored path is: a blocking offender, a read deferred until no path blocks, an ignored
 * executable no rule claims, or nothing to check.
 */
type Classified = { offender: Offender } | { read: () => boolean } | { unclaimed: true } | null;

/** Classify one candidate while retaining the existing producer, private input and report checks; nothing is read here. */
function classifyUntrackedPath(root: string, file: string, ignored: boolean, headSha: string, reportOutputs: ReadonlySet<string>,
  artifactRoot: string | null, verifyPlan: (file: string) => void): Classified {
  if (file.split("/").some((segment) => CACHE_SEGMENTS.has(segment))) return null;
  if (ignored && file.split("/").slice(0, -1).some((segment) => LOCAL_CONFIG_DIRS.has(segment))) return null;
  if (isPlanFile(root, file)) {
    if (!ignored) return { offender: { message: `Private planning evidence must remain ignored: ${file}` } };
    return { read: () => { verifyPlan(file); return false; } };
  }
  if (PRIVATE_ARTIFACT.test(file) && ((artifactRoot && file.startsWith(`${artifactRoot}decision-tables/`)) || file.startsWith(".control/"))) return null;
  if (producerFor(root, file)) {
    return ignored ? null : { offender: { message: `Canonical generated dependency must remain ignored: ${file}` } };
  }
  if (ignored && reportOutputs.has(file)) {
    const stat = lstatSync(join(root, file));
    return !stat.isFile() || stat.isSymbolicLink() ? { offender: { message: `Retained report must be a regular owned output: ${file}` } } : null;
  }
  if (ignored && file === GENERATED_BIOME_PATH) return { read: () => { verifyGeneratedBiomeInput(root, headSha); return true; } };
  // A name in the generated-input family is checked against its producer contract wherever it sits.
  if (file.split("/").at(-1)?.startsWith(GENERATED_BIOME_PATH)) return { offender: { input: `unsupported generated-input path ${file}` } };
  // A git-ignored file is never a validation input: only an untracked one can differ from HEAD.
  if (!ignored && EXECUTABLE_INPUT.test(file)) return { offender: { input: `uncommitted executable ${file}` } };
  // Main sync passes it; the inventory's run leftover check reads it.
  return ignored && EXECUTABLE_INPUT.test(file) ? { unclaimed: true } : null;
}

const BLOCKING_REPORT = "vibe-main-sync-blocking-inputs.json";
const MAX_REFUSAL_BYTES = 2048;
const MAX_ORIGIN_LOG_BYTES = 1024 * 1024;

/**
 * Store every blocking path privately, then refuse with all of them in one message. A message over its byte bound lists
 * the paths that fit and names the private report that holds the rest.
 */
function refuseInputPaths(root: string, paths: { path: string; offender: Offender }[]): never {
  paths.sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path)));
  const reason = (offender: Offender) => "input" in offender ? `Committed validation inputs differ from HEAD: ${offender.input}` : offender.message;
  writePrivateSyncReport(join(checkoutLocation(root).dir, BLOCKING_REPORT), JSON.stringify({ paths: paths.map(({ path, offender }) => ({ path, reason: reason(offender) })) }));
  // A path's control characters never reach the message as line breaks or terminal codes.
  const printable = (text: string) => text.replace(/[\x00-\x1f\x7f]/g, " ");
  const labeled = paths.map(({ path, offender }): Offender => "input" in offender ? { input: printable(offender.input) }
    : { message: printable(offender.message.includes(path) ? offender.message : `${path}: ${offender.message}`) });
  const full = offendersMessage(labeled);
  if (Buffer.byteLength(full) <= MAX_REFUSAL_BYTES) throw new MainSyncError(full, "NEEDS_CHANGE");
  const bounded = (shown: number) => [offendersMessage(labeled.slice(0, shown)),
    `${shown} of ${paths.length} blocking inputs shown. Full report in the private Git directory: ${BLOCKING_REPORT}`].filter(Boolean).join("; ");
  let shown = 0;
  while (shown < labeled.length && Buffer.byteLength(bounded(shown + 1)) <= MAX_REFUSAL_BYTES) shown += 1;
  throw new MainSyncError(bounded(shown), "NEEDS_CHANGE");
}

function inspectInventory(root: string, completion: "standalone" | "origin") {
  const before = trackedInputs(root);
  const invalidPrivateRoots = verifyPrivateRoot(root);
  const reportOutputs = reportOutputsFor(root);
  const blocking = new Map<string, Offender>(Array.from(invalidPrivateRoots, ([path, message]) => [path, { message }]));
  for (const path of reportOutputs) {
    const invalid = invalidReportParent(root, path);
    if (invalid) {
      blocking.set(invalid, { message: "Retained report requires a canonical directory parent: " + invalid });
      continue;
    }
    if (!lstatSync(join(root, path), { throwIfNoEntry: false })) continue;
    try { verifyEvidencePath(root, path, "Retained report"); }
    catch (error) {
      if (!(error instanceof MainSyncError)) throw error;
      blocking.set(path, { message: `${path}: ${error.message}` });
    }
  }
  const generated = lstatSync(join(root, GENERATED_BIOME_PATH), { throwIfNoEntry: false });
  if (generated && !generated.isFile()) {
    blocking.set(GENERATED_BIOME_PATH, { message: `Generated-input verification requires a bounded canonical regular file: ${GENERATED_BIOME_PATH}` });
  }
  let recognizedDerivative = false;
  // Both listings are classified first, so one refusal reports every offender; files are read only after none.
  const reads: (() => boolean)[] = [];
  const verifyPlan = privateInputVerifier(root, before.headSha);
  const artifactRoot = artifactRootOf(root);
  const localFixes = [...localFixPaths(readSessionRecord(root)).keys()];
  for (const ignored of [false, true]) {
    const args = ["ls-files", "--others", "--exclude-standard", "-z", ...(ignored ? ["--ignored"] : []), ...WITHOUT_CACHES];
    for (const file of readGitInventory(root, args).split("\0").filter(Boolean)) {
      if (blocking.has(file) || [...invalidPrivateRoots.keys()].some(parent => file.startsWith(parent + "/"))) continue;
      const classified = classifyUntrackedPath(root, file, ignored, before.headSha, reportOutputs, artifactRoot, verifyPlan);
      if (classified && "offender" in classified && "input" in classified.offender && isLocalFix(file, localFixes)) continue;
      if (classified && "offender" in classified) blocking.set(file, classified.offender);
      else if (classified && "read" in classified) reads.push(classified.read);
    }
  }
  const producers = inputProducers(root).filter(producer => {
    const roots = producer.roots.filter(output => {
      const parent = invalidReportParent(root, output);
      if (parent) blocking.set(parent, { message: "Producer output requires a canonical directory: " + parent });
      return !parent;
    });
    return presentProducers(root, [{ ...producer, roots }]).length > 0;
  });
  for (const { path, reason } of producerInputProblems(root, producers)) {
    if (!blocking.has(path)) blocking.set(path, { message: reason });
  }
  if (blocking.size) refuseInputPaths(root, Array.from(blocking, ([path, offender]) => ({ path, offender })));
  for (const read of reads) if (read()) recognizedDerivative = true;
  const plans = planPrefixesOf(root).flatMap((prefix) => committedLocalPlans(root, prefix));
  if (plans.length) throw new MainSyncError("Local technical plans are committed; publication is blocked");
  if (recognizedDerivative) {
    const after = trackedInputs(root);
    if (after.headSha !== before.headSha || after.treeSha !== before.treeSha || after.inputSha256 !== before.inputSha256) {
      throw new MainSyncError("Committed validation inputs changed during the read-only derivative probe", "NEEDS_CHANGE");
    }
  }
  let metadata: string | undefined;
  if (completion === "origin" && producers.length) metadata = verifyProducerInputsForOrigin(root, before.headSha, producers);
  else verifyProducerInputs(root, before.headSha, producers);
  return { inventory: { ...before, producers }, metadata };
}

/** An untracked path that blocks validation: a source input that differs from HEAD, or a whole refusal of its own. */
type Offender = { input: string } | { message: string };

/** One offender keeps its own sentence; several are listed in one, with the source inputs together under one prefix. */
function offendersMessage(offenders: readonly Offender[]) {
  const inputs = offenders.flatMap((offender) => "input" in offender ? [offender.input] : []);
  const messages = offenders.flatMap((offender) => "message" in offender ? [offender.message] : []);
  return [...messages, ...(inputs.length ? [`Committed validation inputs differ from HEAD: ${inputs.join("; ")}`] : [])].join("; ");
}

/** Recovery may replace authenticated changed output bodies, never untouched bytes, package refs or evidence. */
export function verifyOriginProof(root: string, metadata: string, before: ReturnType<typeof inspectInputInventory>, proof: OriginProof,
  changed: ReadonlySet<string> = new Set()) {
  requirePortableOrigin(proof);
  if (proof.headSha !== before.headSha || proof.treeSha !== before.treeSha || proof.trackedInputSha256 !== before.inputSha256
    || !isRecordedWriter(root, proof.source)) {
    throw new MainSyncError("Canonical generated input origin is stale or belongs to another source actor", "NEEDS_CHANGE");
  }
  const allowed = new Set(proof.files.map((file) => file.path));
  const unknown = new Map<string, string>();
  const measured = before.producers.map((producer): MeasuredProducer => {
    if (changed.has(producer.id)) return { id: producer.id,
      files: proof.files.filter((file) => producer.roots.some((path) => file.path === path || file.path.startsWith(`${path}/`))) };
    try { return { id: producer.id, files: producerFiles(root, producer, allowed) }; }
    catch (error) {
      if (!(error instanceof MainSyncError)) throw error;
      unknown.set(producer.id, error.message);
      return { id: producer.id, files: [] };
    }
  });
  const files = measured.flatMap((producer) => producer.files);
  if (unknown.size || !sameOriginFiles(files, proof.files) || originIdentity(before.inputSha256, files, proof.packages) !== proof.inputSha256
    || JSON.stringify(before.producers.map((producer) => producer.id)) !== JSON.stringify(proof.producers.map((producer) => producer.id))) {
    const actualByPath = new Map(files.map(file => [file.path, file]));
    const changedFile = proof.files.find(expected => {
      const actual = actualByPath.get(expected.path);
      return !actual || actual.sha256 !== expected.sha256 || actual.mode !== expected.mode || actual.bytes !== expected.bytes;
    });
    // An unknown output is named by its own refusal; package differences keep the one below.
    const outputs = (producers: readonly MeasuredProducer[]) => producers.filter(({ id }) => !unknown.has(id)).map(({ id, files }) => ({ id, files }));
    const differences = compareProducers(outputs(capturedProducers(proof)), outputs(measured), (id) => {
      const roots = inputProducers(root).find((producer) => producer.id === id)?.roots;
      return roots ? `${id} (${roots.join(", ")})` : id;
    });
    const path = changedFile ? `: ${changedFile.path}` : "";
    const problems = unknown.size ? [...unknown.values()]
      : [`Generated dependency bytes or complete output set changed${path}. Preserve the output and capture inputs again with main-sync-inputs`];
    throw new MainSyncError([problems.join("; "), ...(differences.length ? [differences.join(" ")] : [])].join(". "), "NEEDS_CHANGE");
  }
  if (new Set(proof.packages.map((owner) => owner.path)).size !== proof.packages.length
    || proof.packages.some((owner) => !proof.producers.some((producer) => producer.ownerPath === owner.path))) {
    throw new MainSyncError("Duplicate, conflicting or unreferenced canonical package owner", "NEEDS_CHANGE");
  }
  for (const producer of proof.producers) {
    const selected = before.producers.find((item) => item.id === producer.id)!;
    const currentOwner = producerPackage(root, selected);
    if (currentOwner) {
      const path = relative(root, currentOwner.directory);
      const owner = proof.packages.find((item) => item.path === path);
      if (producer.ownerPath !== path || !owner || owner.name !== selected.package?.name || owner.version !== currentOwner.version
        || packageTupleIdentity(producerOwnerInputs(root, selected, packageOwnerPaths(root, owner))) !== owner.sha256) {
        throw new MainSyncError("Selected canonical package ref, complete bytes or modes changed; source readiness required", "NEEDS_CHANGE");
      }
    } else if (producer.ownerPath) {
      throw new MainSyncError("Pure owner cannot borrow an installed package reference", "NEEDS_CHANGE");
    }
    // A captured basename is resolved only inside this checkout's private Git directory.
    const canonicalName = /^vibe-input-origin-[a-f0-9-]{36}\.json$/.test(producer.log);
    const log = join(metadata, producer.log);
    const stat = canonicalName ? lstatSync(log, { throwIfNoEntry: false }) : undefined;
    if (stat?.isFile() && stat.size > MAX_ORIGIN_LOG_BYTES) {
      throw new MainSyncError(`Generated-origin execution log size ${stat.size} bytes exceeds the limit of ${MAX_ORIGIN_LOG_BYTES} bytes`, "NEEDS_CHANGE");
    }
    if (!stat?.isFile() || stat.isSymbolicLink() || digest(readFileSync(log)) !== producer.logSha256) {
      throw new MainSyncError("Actual generated-origin execution evidence changed", "NEEDS_CHANGE");
    }
  }
}

/**
 * Every tracked byte and mode must equal HEAD, even while the same source writer prepares generated dependencies. Only
 * a recorded local fix may differ: no commit takes it, so the identity names HEAD's own bytes for it.
 */
export function trackedInputs(root: string) {
  const identity = committedIdentity(root);
  // `write-tree` compares the same thing but takes the index lock, so another git process's lock failed a whole capture.
  if (git(root, ["diff-index", "--cached", "--ita-invisible-in-index", "--name-only", "HEAD"])) throw new MainSyncError("Committed validation inputs differ from HEAD: staged source", "NEEDS_CHANGE");
  const hash = createHash("sha256");
  const localFixes = [...localFixPaths(readSessionRecord(root)).keys()];
  const entries = readGitInventory(root, ["ls-tree", "-r", "-z", "HEAD"]);
  for (const entry of entries.split("\0").filter(Boolean)) {
    const tab = entry.indexOf("\t");
    const [mode, kind, object] = entry.slice(0, tab).split(" ");
    const file = entry.slice(tab + 1);
    const target = join(root, file);
    if (kind === "blob" && isLocalFix(file, localFixes)) {
      hash.update(`${mode}\0${object}\0${file}\0`);
      continue;
    }
    if (kind !== "blob" || !existsSync(target)) throw new MainSyncError(`Committed validation inputs differ from HEAD: ${file}`, "NEEDS_CHANGE");
    const stat = lstatSync(target);
    if (stat.size > MAX_INPUT_BYTES) throw new MainSyncError(`Validation input exceeds the bounded file limit: ${file}`);
    const content = mode === "120000" && stat.isSymbolicLink() ? Buffer.from(readlinkSync(target)) : stat.isFile() ? readFileSync(target) : undefined;
    const actual = content && createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
    const executable = Boolean(stat.mode & 0o111);
    if (!content || actual !== object || (mode !== "120000" && executable !== (mode === "100755"))) {
      throw new MainSyncError(`Committed validation inputs differ from HEAD: ${file}`, "NEEDS_CHANGE");
    }
    hash.update(`${mode}\0${object}\0${file}\0`);
  }
  return { ...identity, inputSha256: hash.digest("hex") };
}

/** Existing fixed recipes are selected from actual feature scope, never caller-supplied commands or PASS bits. */
export function checkRecipe(value: Pick<ReturnType<typeof syncContext>, "place" | "purpose">, receipt: MainSyncReceipt) {
  const root = value.place.root;
  const files = git(root, ["diff", "--name-only", "--no-renames", receipt.mainSha, "HEAD"]).split("\n").filter(Boolean);
  const prototype = isOwnedPrototypeSession(value.place.session,value.place.branch);
  const paths = files.filter((file) => SOURCE_PATH.test(file) && existsSync(join(root, file)));
  const commands: CheckCommand[] = [];
  const e2eLimitations: z.infer<typeof e2eLimitationSchema>[] = [];
  // The repository's check matrix (its main-sync recipe, else its AGENTS.md test command), selected by purpose and
  // expanded against the session's actual scope: the changed source paths, the captured main and the session slug.
  const purpose = value.purpose === "build" ? "build" : prototype ? "prototype" : "handoff";
  const { steps, final } = checkSteps(root, purpose);
  const expand = (step: MainSyncStep) => {
    if ("biome" in step) commands.push(...biomeCheckCommands(paths));
    else if ("laneDiscovery" in step) e2eLimitations.push(...discoverRequiredE2eLanes(root, receipt));
    else if (!step.when || files.some((file) => new RegExp(step.when!).test(file))) {
      commands.push({ argv: step.argv.map((word) => word.replaceAll("{mainSha}", receipt.mainSha).replaceAll("{slug}", value.place.session.slug)) });
    }
  };
  steps.forEach(expand);
  if (value.purpose !== "build") final.forEach(expand);
  verifyReportRecipe(commands);
  verifySelectedGeneratedInputs(root, commands);
  const bound = bindCheckBudgets(commands);
  if (value.purpose === "build") return { commands: bound, e2eLimitations, recovery: selectedRecoveryReserve(root, bound) };
  // operator ruling, 2026-10-16: a handoff failure is compared against the captured main; the reserve bounds that.
  return { commands: bound, e2eLimitations, recovery: selectedRecoveryReserve(root, bound),
    comparison: { timeoutMs: comparisonBudgetMs(bound.map((command) => ({ timeoutMs: command.timeoutMs ?? MAX_CHECK_MS }))) } };
}

/** Name the local fixes the checks are about to run over, since a pass then says nothing about HEAD's own bytes there. */
function adviseLocalFixes(root: string) {
  const localFixes = [...localFixPaths(readSessionRecord(root)).keys()];
  if (!localFixes.length) return;
  const listed = readGitInventory(root, ["ls-files", "--modified", "--others", "--exclude-standard", "-z"]).split("\0");
  const changed = [...new Set(listed)].filter((file) => isLocalFix(file, localFixes)).sort();
  if (changed.length) {
    policyAdvisory({ code: "LOCAL_FIX_IN_VALIDATION", worktree: root,
      found: `the checks run with recorded local fixes that the pushed commit does not hold: ${changed.join(", ")}`,
      suggest: "read the pushed commit's CI for these files before calling it ready" });
  }
}

/** Runs the fixed matrix; verified producer changes invalidate old evidence and get one bounded clean restart. */
export function executeChecks(value: ReturnType<typeof syncContext>, receipt: MainSyncReceipt,
  preparedRecipe?: ReturnType<typeof checkRecipe>) {
  let before = committedInputs(value.place.root);
  adviseLocalFixes(value.place.root);
  const recipe = preparedRecipe ?? checkRecipe(value, receipt);
  const spent = recipe.commands.map(() => 0);
  const drySpent = recipe.commands.map(() => 0);
  const main = value.purpose === "handoff" ? new CapturedMainComparison(value.place.root, value.place.dir, receipt) : undefined;
  try {
  for (let attempt = 0; attempt < 2; attempt++) {
   const results = [];
   let restart = false;
   for (const [index, command] of recipe.commands.entries()) {
    assertIdentity(value.place.root, before);
    const selecting = performance.now();
    const selection = checkSelection(value.place.root, command, receipt.mainSha, remainingBudget(MAX_CHECK_MS, drySpent[index]!));
    if (selection) {
      drySpent[index]! += performance.now() - selecting;
      assertIdentity(value.place.root, before);
    }
    const env = checkEnvironment(process.env, command);
    const start = performance.now();
    verifyCheckExecution(value.place.root, command, selection);
    const result = spawnSync(command.argv[0]!, command.argv.slice(1), { cwd: checkCwd(value.place.root, command), encoding: "utf8",
      timeout: remainingBudget(command.timeoutMs ?? MAX_CHECK_MS, spent[index]!), maxBuffer: 16 * 1024 * 1024,
      env });
    spent[index]! += performance.now() - start;
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    const prefix = join(value.place.dir, `vibe-main-sync-${receipt.transactionId}-${attempt}-${index}`);
    const log = `${prefix}.log`;
    writeFileSync(log, output, { mode: 0o600 });
    let evidence = { exitCode: 0, log, sha256: digest(output) };
    let comparison: MainComparison | undefined;
    if (result.error || result.status !== 0) {
      if (!main) throw new MainSyncError(`Required validation command failed: ${command.argv.join(" ")}; private log ${log}`);
      const failed = { ...evidence, exitCode: result.status ?? 1 };
      const sessionTimedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
      comparison = main.classify(command, selection, failed, prefix, env, (rerunLog) => {
        verifyCheckExecution(value.place.root, command, selection);
        const again = runBounded(command.argv, checkCwd(value.place.root, command), env,
          command.timeoutMs ?? MAX_CHECK_MS, rerunLog);
        return { exitCode: again.exitCode, log: again.log, sha256: again.sha256 };
      }, sessionTimedOut);
      if (comparison.classification === "session-caused") {
        recordFailedCheck(value, command, comparison);
        throw new MainSyncError(sessionCausedMessage(command, comparison));
      }
      if (comparison.classification === "unverified") policyAdvisory({
        code: "MAIN_COMPARISON_UNVERIFIED", worktree: value.place.root,
        found: `${command.argv.join(" ")} also failed on captured main ${comparison.mainSha}. ${comparison.reason}`,
        suggest: "inspect both command logs or rerun with a diagnostic reporter",
      });
      evidence = comparison.classification === "flaky" ? comparison.sessionRuns[1]! : failed;
    }
    if (selection) {
      writeFileSync(`${log}.selection.json`, JSON.stringify(selection), { mode: 0o600 });
    }
    try { assertIdentity(value.place.root, before); }
    catch (error) {
      if (!(error instanceof MainSyncError) || error.status !== "NEEDS_CHANGE" || attempt !== 0) throw error;
      recheckSelectedProduction(value, receipt, command, selection, recipe.recovery.owners);
      before = committedInputs(value.place.root);
      restart = true;
      break;
    }
    results.push({ argv: command.argv, ...(command.bindings ? { bindings: command.bindings } : {}),
      ...(command.cwd ? { cwd: command.cwd } : {}), timeoutMs: command.timeoutMs ?? MAX_CHECK_MS,
      ...evidence, ...(comparison ? { comparison } : {}) });
   }
   if (restart) continue;
   assertIdentity(value.place.root, before);
   return { ...before, commands: results, checkedAt: new Date().toISOString(), e2eLimitations: recipe.e2eLimitations };
  }
  } finally { main?.dispose(); }
  throw new MainSyncError("Canonical outputs changed repeatedly; current validation remains incomplete", "NEEDS_CHANGE");
}

function remainingBudget(total: number, spent: number) {
  const remaining = Math.floor(total - spent);
  if (remaining <= 0) throw new MainSyncError("Fixed command execution budget exhausted; no validation receipt");
  return remaining;
}

function assertIdentity(root: string, expected: ReturnType<typeof committedInputs>) {
  const current = committedInputs(root);
  if (current.headSha !== expected.headSha || current.treeSha !== expected.treeSha || current.inputSha256 !== expected.inputSha256) {
    throw new MainSyncError("Committed validation inputs changed during the operation; same-writer recheck required", "NEEDS_CHANGE");
  }
}

/** A blocked handoff keeps its classification and evidence in the receipt it already owns, beside the phase it is in. */
function recordFailedCheck(value: ReturnType<typeof syncContext>, command: CheckCommand, comparison: MainComparison) {
  const state = mainSyncStateSchema.parse(readPrivateJson(join(value.place.dir, MAIN_SYNC_FILE)));
  const failedChecks = [{ argv: command.argv, ...(command.bindings ? { bindings: command.bindings } : {}),
    ...(command.cwd ? { cwd: command.cwd } : {}), comparison }];
  if (state.phase === "input-readiness") {
    if (state.previous) saveSyncReceipt(value.place.dir, { ...state, previous: { ...state.previous, failedChecks } });
  } else saveSyncReceipt(value.place.dir, { ...state, failedChecks });
}

function sessionCausedMessage(command: CheckCommand, comparison: MainComparison) {
  const check = command.argv.join(" ");
  const logs = comparisonLogs(comparison).map((item) => item.log).join(", ");
  if (comparison.main.outcome === "unrunnable") {
    return `Required validation command failed: ${check}; it could not run on captured main ${comparison.mainSha} (${comparison.main.reason}), so it is treated as session-caused; private logs ${logs}`;
  }
  if (comparison.main.outcome === "failed") {
    return `Required validation command failed: ${check}; ${comparison.reason ?? "failures differ"} on captured main ${comparison.mainSha} (session-caused); private logs ${logs}`;
  }
  return `Required validation command failed: ${check}; it passes on captured main ${comparison.mainSha} and failed again on a rerun of the session commit, so the session caused it (session-caused); private logs ${logs}`;
}

/**
 * Biome over the changed source, split so no command's argv passes the report-execution bound of 128 entries
 * (#8960: one Biome command per change set failed `schema: argv too_big` and forced the plain-push fallback).
 */
export function biomeCheckCommands(paths: string[]): CheckCommand[] {
  const commands: CheckCommand[] = [];
  for (let start = 0; start < paths.length; start += BIOME_PATHS_PER_COMMAND) {
    commands.push({ argv: ["pnpm", "exec", "biome", "check", ...paths.slice(start, start + BIOME_PATHS_PER_COMMAND)] });
  }
  return commands;
}
