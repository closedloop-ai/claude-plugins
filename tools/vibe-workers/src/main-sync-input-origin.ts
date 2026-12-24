import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CreationKind, noteCreatedWorktree } from "../../../plugins/vibe/lib/vibe/scripts/created-worktrees.mjs";
import { readGitInventory } from "../../../plugins/vibe/lib/vibe/scripts/git-inventory.mjs";
import { git } from "../../../plugins/vibe/lib/vibe/scripts/session-record.mjs";
import { MainSyncError, commitSchema, originFileSchema, producerInputSchema, type OriginProof } from "./main-sync-contracts.js";
import { digest, type syncContext } from "./main-sync-state.js";
import { trackedInputs, verifyOriginProof, type inspectInputInventory } from "./main-sync-checks.js";
import { inputProducers, producerFiles, producerPackage, producerOwnerInputs, verifyProducerInputs, type InputProducer } from "./main-sync-input-catalog.js";
import { bootstrapFor, mainSyncRecipe } from "./main-sync-recipe.js";
import { originIdentity, sameOriginFiles, type OriginFile } from "./main-sync-input-files.js";
import { isRefreshable, pureOriginFiles, refreshPureOutput } from "./main-sync-input-pure.js";
import { captureReferenceRestoration } from "./main-sync-proof-restoration.js";
import { packPackageOwner, samePackageOwner } from "./main-sync-package-owner.js";
import { verifyReportExecution, verifyReportProducerInputs } from "./main-sync-report-inputs.js";
import { ReportExecutionOwner } from "./main-sync-report-execution.js";

const OWNER_MS = 15 * 60 * 1000;
type SourceIdentity = ReturnType<typeof trackedInputs>;

const identitySchema = z.object({ headSha: commitSchema, treeSha: commitSchema, inputSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const measureRequest = z.object({ source: identitySchema, producers: z.array(z.string().min(1).max(128)).max(16) }).strict();
const stepSeconds = z.number().finite().nonnegative();
const captureTimingSchema = z.object({ worktree: stepSeconds.optional(), bootstrap: stepSeconds.optional(),
  producers: z.array(z.object({ id: z.string().max(128), seconds: stepSeconds }).strict()).max(16) }).strict();
const measurementSchema = measureRequest.extend({ timing: captureTimingSchema.optional(), rows: z.array(z.object({ id: z.string(),
  expected: z.array(originFileSchema).min(1).max(10000),
  owner: z.array(producerInputSchema).max(10000) }).strict()).max(16) }).strict();
export type PristineRequest = z.infer<typeof measureRequest>;
type Measured = z.infer<typeof measurementSchema>;
type ProducerRun = (cwd: string, argv: string[]) => void;

/** The proof host owns the scratch checkout; its executable producer definitions come from the bound recipe. */
export function pristineInputReport(root: string, raw: unknown, execute: ProducerRun = canonicalRun(root)) {
  const request = measureRequest.parse(raw);
  const catalog = inputProducers(root);
  const selected = new Set(request.producers);
  const producers = catalog.filter(producer => selected.delete(producer.id));
  if (selected.size || producers.length !== request.producers.length) throw new MainSyncError("Unknown or duplicate pristine input producer");
  assertTracked(root, request.source);
  verifyProducerInputs(root, request.source.headSha, producers);
  verifyReportProducerInputs(root, root, ReportExecutionOwner.Producer, producers.flatMap(producer => producer.inputs));
  return measurePristine(root, request.source, producers, execute);
}

function measurePristine(root: string, before: SourceIdentity, producers: InputProducer[], run: ProducerRun): Measured {
  const started = performance.now();
  const secondsSince = (start: number) => Math.round(performance.now() - start) / 1000;
  const timing: z.infer<typeof captureTimingSchema> = { producers: [] };
  const needsCold = producers.some(producer => producer.argv || producer.package);
  const cold = needsCold ? realpathSync(mkdtempSync(join(tmpdir(), "vibe-input-origin-"))) : undefined;
  let registered = false;
  try {
    if (cold) {
      git(root, ["worktree", "add", "--detach", cold, before.headSha], { timeout: OWNER_MS });
      registered = true;
      noteCreatedWorktree({ worktree: cold, repo: root, kind: CreationKind.Scratch });
      timing.worktree = secondsSince(started);
      assertTracked(cold, before);
      for (const producer of producers) {
        for (const path of producer.roots) if (lstatSync(join(cold, path), { throwIfNoEntry: false })) {
          throw new MainSyncError(`Pristine output origin was not empty: ${path}`, "NEEDS_CHANGE");
        }
      }
      const { pristineEmpty } = mainSyncRecipe(root);
      if (pristineEmpty.some(path => lstatSync(join(cold, path), { throwIfNoEntry: false }))) {
        throw new MainSyncError("Pristine bootstrap prerequisites are not empty or contain a legacy migration artifact", "NEEDS_CHANGE");
      }
      const bootstrap = bootstrapFor(root, cold);
      if (!bootstrap) throw new MainSyncError("The repository declares no bootstrap for a pristine producer checkout", "NEEDS_CHANGE");
      const bootstrapStarted = performance.now();
      run(cold, [...bootstrap]);
      timing.bootstrap = secondsSince(bootstrapStarted);
      assertTracked(cold, before);
    }
    const rows = producers.map(producer => {
      const producerStarted = performance.now();
      const owner = producerOwnerInputs(cold ?? root, producer);
      if (producer.argv && cold) run(cold, producer.argv);
      if (cold) assertTracked(cold, before);
      const expected = producer.strategy === "pure" ? pureOriginFiles(root, producer, before.headSha) : producerFiles(cold!, producer);
      if (!expected.length) throw new MainSyncError(`Canonical producer emitted no complete output set: ${producer.id}`, "NEEDS_CHANGE");
      timing.producers.push({ id: producer.id, seconds: secondsSince(producerStarted) });
      return { id: producer.id, owner, expected };
    });
    return { source: identitySchema.parse(before), producers: producers.map(producer => producer.id), rows, timing };
  } finally {
    if (registered && cold) {
      try { git(root, ["worktree", "remove", "--force", cold], { timeout: OWNER_MS }); }
      catch { throw new MainSyncError("Owned validation checkout cleanup is unproven; preserve its operation evidence"); }
    } else if (cold) rmSync(cold, { recursive: true });
  }
}

/** Validate the report against the local producer inventory, before any local replacement or proof write. */
export function boundPristineReport(raw: unknown, source: SourceIdentity, producers: InputProducer[]) {
  const report = measurementSchema.parse(raw);
  const ids = producers.map(producer => producer.id);
  if (report.source.headSha !== source.headSha || report.source.treeSha !== source.treeSha ||
      report.source.inputSha256 !== source.inputSha256 || JSON.stringify(report.producers) !== JSON.stringify(ids) ||
      JSON.stringify(report.rows.map(row => row.id)) !== JSON.stringify(ids)) {
    throw new MainSyncError("Pristine input report names different committed inputs or producer set", "NEEDS_CHANGE");
  }
  for (const [index, row] of report.rows.entries()) {
    const producer = producers[index]!;
    if (new Set(row.expected.map(file => file.path)).size !== row.expected.length ||
        row.expected.some(file => !producer.roots.some(root => file.path === root || file.path.startsWith(root + "/"))) ||
        (!producer.package && row.owner.length)) throw new MainSyncError("Pristine report includes an undeclared or duplicate file", "NEEDS_CHANGE");
  }
  return report;
}


/** Establishes complete pristine origin without deleting or copying any retained feature output. */
export function prepareInputOrigins(value: ReturnType<typeof syncContext>, before: SourceIdentity,
  producers: InputProducer[], capture?: (request: PristineRequest) => unknown): OriginProof {
  const root = value.place.root;
  const attempt = randomUUID();
  const files: OriginFile[] = [];
  const evidence: OriginProof["producers"] = [];
  const packages: OriginProof["packages"] = [];
  if (!producers.length) return proof();
  const commands: CommandRecord[] = [];
  const logName = `vibe-input-origin-${attempt}.json`;
  const log = join(value.place.dir, logName);
  const run = canonicalRun(root, commands, log);
  let measurement: Measured | undefined;
  try {
    verifyProducerInputs(root, before.headSha, producers);
    verifyReportProducerInputs(root, root, ReportExecutionOwner.Producer, producers.flatMap(producer => producer.inputs));
    const source = { headSha: before.headSha, treeSha: before.treeSha, inputSha256: before.inputSha256 };
    measurement = capture
      ? boundPristineReport(capture({ source, producers: producers.map(producer => producer.id) }), source, producers)
      : measurePristine(root, source, producers, run);
    const prepared: { producer: InputProducer; expected: OriginFile[]; actual: OriginFile[];
      ownerInputs: ReturnType<typeof producerOwnerInputs>; stale: boolean; ownerPath?: string }[] = [];
    for (const [index, producer] of producers.entries()) {
      const sourceOwner = producerPackage(root, producer);
      const { owner: expectedOwner, expected } = measurement.rows[index]!;
      const ownerInputs = producerOwnerInputs(root, producer, new Set(expectedOwner.map((file) => file.path)));
      if (JSON.stringify(ownerInputs) !== JSON.stringify(expectedOwner)) {
        throw new MainSyncError(`Selected installed producer differs from the pristine locked owner: ${producer.id}`, "NEEDS_CHANGE");
      }
      let ownerPath: string | undefined;
      if (sourceOwner && producer.package) {
        const packed = packPackageOwner(root, sourceOwner, producer.package.name, ownerInputs);
        const previous = packages.find((owner) => owner.path === packed.path);
        if (previous && !samePackageOwner(previous, packed)) {
          throw new MainSyncError("Canonical package owner conflicts within one origin operation", "NEEDS_CHANGE");
        }
        if (!previous) packages.push(packed);
        ownerPath = packed.path;
      }
      const names = new Set(expected.map((file) => file.path));
      const actual = producerFiles(root, producer, names);
      // A stale gitignored output (build-info, the docs bundle manifest) is rewritten below by the repository's own
      // producer, once every original set is known.
      const stale = !sameOriginFiles(actual, expected) && isRefreshable(producer);
      if (producer.strategy !== "full-write" && !stale && !sameOriginFiles(actual, expected)) {
        throw new MainSyncError(`Generated input differs from canonical committed production: ${producer.id}; SAME source must use the existing canonical producer then recheck`, "NEEDS_CHANGE");
      }
      prepared.push({ producer, expected, actual, ownerInputs, stale, ...(ownerPath ? { ownerPath } : {}) });
    }
    // Every original set must be known before any canonical writer touches the feature checkout.
    for (const item of prepared) {
      const { producer, expected, ownerInputs, ownerPath } = item;
      const names = new Set(expected.map((file) => file.path));
      let actual = item.actual;
      if (item.stale) {
        refreshInputProducer(root, producer, before.headSha, run);
        assertTracked(root, before);
        actual = producerFiles(root, producer, names);
        if (!sameOriginFiles(actual, expected)) {
          throw new MainSyncError(`Generated input differs from canonical committed production after its own renderer rewrote it: ${producer.id}`, "NEEDS_CHANGE");
        }
      }
      if (producer.strategy === "full-write") {
        verifyProducerInputs(root, before.headSha, producers);
        const restore = captureReferenceRestoration(root, [producer]);
        run(root, producer.argv!);
        restore();
        assertTracked(root, before);
        if (JSON.stringify(producerOwnerInputs(root, producer, new Set(ownerInputs.map((file) => file.path)))) !== JSON.stringify(ownerInputs)) {
          throw new MainSyncError("Trusted full-write producer changed during preparation", "NEEDS_CHANGE");
        }
        actual = producerFiles(root, producer, names);
        if (JSON.stringify(actual.map((file) => file.path)) !== JSON.stringify(expected.map((file) => file.path))) {
          throw new MainSyncError("Trusted full-write producer left a partial output set; no origin was issued", "NEEDS_CHANGE");
        }
      }
      files.push(...actual);
      evidence.push({ id: producer.id, ...(ownerPath ? { ownerPath } : {}), files: actual.map((file) => file.path), log: logName, logSha256: "" });
    }
    assertTracked(root, before);
    verifyProducerInputs(root, before.headSha, producers);
  } finally {
    writeLog();
  }
  const logSha256 = digest(readFileSync(log));
  for (const producer of evidence) producer.logSha256 = logSha256;
  return proof();

  function proof(): OriginProof {
    return { headSha: before.headSha, treeSha: before.treeSha, trackedInputSha256: before.inputSha256,
      inputSha256: originIdentity(before.inputSha256, files, packages), source: { runtime: value.context.runtime, workerId: value.context.workerId },
      checkedAt: new Date().toISOString(), files, packages, producers: evidence };
  }
  function writeLog() {
    // The admitted report can hold thousands of file tuples. Keep a verifiable fingerprint in the bounded log.
    const { timing, ...reported } = measurement ?? {};
    const remoteMeasurement = capture && measurement ? {
      sha256: digest(JSON.stringify(reported)), source: measurement.source, producers: measurement.producers,
    } : undefined;
    writeFileSync(log, JSON.stringify({ headSha: before.headSha, treeSha: before.treeSha, remoteMeasurement, timing, commands }), { mode: 0o600 });
  }
}

type CommandRecord = { argv: string[]; exitCode: number | null; stdoutSha256: string; stderrSha256: string };

/** Refresh one repository-declared derivative through its canonical writer. */
export function refreshInputProducer(root: string, producer: InputProducer, head: string, run = canonicalRun(root)) {
  if (!isRefreshable(producer) || producer.strategy === "full-write") {
    throw new MainSyncError(`Producer is not eligible for refresh: ${producer.id}`, "NEEDS_CHANGE");
  }
  if (producer.strategy === "pure") return refreshPureOutput(root, producer, head);
  if (!producer.argv) throw new MainSyncError(`Refreshable producer has no canonical command: ${producer.id}`, "NEEDS_CHANGE");
  if (readGitInventory(root, ["ls-files", "-z", "--", ...producer.roots.map(path => `:(literal)${path}`)])) {
    throw new MainSyncError(`A tracked output is never rewritten by producer ${producer.id}`, "NEEDS_CHANGE");
  }
  run(root, producer.argv);
}

function canonicalRun(root: string, commands: CommandRecord[] = [], log?: string): ProducerRun {
  return (cwd, argv) => {
    const owner = argv[0] === "bash" ? ReportExecutionOwner.Bootstrap : ReportExecutionOwner.Producer;
    verifyReportExecution(root, cwd, owner, argv, cwd);
    const executable = argv[0] === "node" ? process.execPath : argv[0]!;
    const result = spawnSync(executable, argv.slice(1), { cwd, encoding: "utf8", timeout: OWNER_MS, maxBuffer: 16 * 1024 * 1024 });
    commands.push({ argv, exitCode: result.status, stdoutSha256: digest(result.stdout ?? ""), stderrSha256: digest(result.stderr ?? "") });
    if (result.error || result.status !== 0) {
      const command = argv.slice(0, 4).join(" ");
      const lastLine = (result.stderr ?? "").trim().split("\n").at(-1)?.slice(0, 300);
      const cause = result.error && "code" in result.error && result.error.code === "ETIMEDOUT"
        ? `timed out after ${OWNER_MS / 60000} minutes` : `exited ${result.status ?? result.signal}${lastLine ? `: ${lastLine}` : ""}`;
      throw new MainSyncError(`Canonical generated-input producer ${command} ${cause}${log ? `; private log ${log}` : ""}`, "NEEDS_CHANGE");
    }
  };
}

function assertTracked(root: string, before: SourceIdentity) {
  const after = trackedInputs(root);
  if (after.headSha !== before.headSha || after.treeSha !== before.treeSha || after.inputSha256 !== before.inputSha256) {
    throw new MainSyncError("Canonical input preparation changed committed source or lock identity", "NEEDS_CHANGE");
  }
}

/** A stored proof for the same HEAD, tree and tracked inputs is reused only while it still verifies in full. */
export function reusableInputOrigin(value: ReturnType<typeof syncContext>, before: ReturnType<typeof inspectInputInventory>,
  stored: OriginProof | undefined) {
  if (!stored || !before.producers.length || stored.headSha !== before.headSha || stored.treeSha !== before.treeSha
    || stored.trackedInputSha256 !== before.inputSha256) return undefined;
  try { verifyOriginProof(value.place.root, value.place.dir, before, stored); }
  catch (error) {
    if (error instanceof MainSyncError) return undefined;
    throw error;
  }
  return stored;
}
