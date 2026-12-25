// @vibe-test-reads plugins/vibe/lib/vibe/scripts/cloud-worker.mjs
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { committedInputs } from "./main-sync-checks.js";
import { mainSyncStateSchema } from "./main-sync-contracts.js";
import { exactTreeReport, exactTreeRequest, nameCloudDifferences } from "./main-sync-exact-tree.js";
import { originIdentity } from "./main-sync-input-files.js";
import { buildInfoInputFixture, docsInputFixture, huskyInputFixture } from "./main-sync-input-test-fixtures.js";
import { digest, MAIN_SYNC_FILE } from "./main-sync-state.js";
import { invokeSync, syncFixture } from "./main-sync-test-fixtures.js";
import { prepareMainSyncInputs } from "./main-sync.js";

vi.mock("node:zlib", async (importOriginal) => {
  const zlib = await importOriginal<typeof import("node:zlib")>();
  return { ...zlib, gzipSync: vi.fn(zlib.gzipSync) };
});

const fixtures: ReturnType<typeof syncFixture>[] = [];
let captured: ReturnType<typeof capture>;
beforeAll(async () => {
  const zlib = await vi.importActual<typeof import("node:zlib")>("node:zlib");
  vi.mocked(gzipSync).mockImplementationOnce((raw) => zlib.gzipSync(raw, { level: 0 }));
  captured = capture();
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});
afterAll(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

/** Capture one handoff on the producing checkout for both consumer tests. */
function capture() {
  const value = syncFixture();
  fixtures.push(value);
  const buildInfo = buildInfoInputFixture(value);
  const docs = docsInputFixture(value);
  const husky = huskyInputFixture(value);
  const oldHead = value.git(["rev-parse", "HEAD"]);
  value.write(buildInfo.output, buildInfo.derive());
  execFileSync(process.execPath, ["apps/desktop/scripts/generate-docs-bundle-manifest.mjs"], { cwd: value.worktree });
  const staleStamps = [buildInfo.output, docs.output].map(path => ({ path, body: readFileSync(join(value.worktree, path)) }));
  value.git(["commit", "--allow-empty", "-m", "Move the validation head"]);
  const publisher = value.start("redeploy", "handoff");
  try {
    const result = invokeSync(value, "prepare", publisher.context);
    expect(result.status, result.stdout).toBe(0);
  }
  finally { publisher.finish(); }

  const source = value.sourceTurn("handoff");
  const path = process.env.PATH;
  process.env.PATH = `${value.bin}:${path ?? ""}`;
  let captured;
  try { captured = prepareMainSyncInputs({ context: source.context }); }
  finally {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    source.finish();
  }
  const state = mainSyncStateSchema.parse(JSON.parse(readFileSync(join(value.metadata, MAIN_SYNC_FILE), "utf8")));
  if (!captured.validationWitness || !state.inputs) throw new Error("Missing generated handoff readiness");
  return { value, inputs: state.inputs, witness: captured.validationWitness, oldHead, staleStamps, husky };
}

/** Exact-tree replay gets the checked inputs without receiving the origin receipt or log. */
function proofCheckout(name: string, withReceipt = true) {
  const { value } = captured;
  // Keep both metadata paths the same length so the old basename slice still yields the correct name.
  const proofRoot = join(value.base, name);
  cpSync(value.worktree, proofRoot, { recursive: true, filter: (file) => withReceipt ||
    (basename(file) !== MAIN_SYNC_FILE && !basename(file).startsWith("vibe-input-origin-") && basename(file) !== "vibe-writer.json") });
  const metadata = join(proofRoot, ".git");
  // Model the destination's own session/writer bindings without altering captured input evidence.
  for (const name of withReceipt ? ["vibe-session.json", "vibe-writer.json", MAIN_SYNC_FILE] : ["vibe-session.json"]) {
    const file = join(metadata, name);
    const binding = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...binding, worktree: proofRoot }));
  }
  return { ...captured, proofRoot, metadata };
}

/** The request with one check. Every check measures all inputs twice, and these tests are about the inputs, not the matrix. */
function oneCheckRequest({ value, witness }: Pick<typeof captured, "value" | "witness">) {
  const request = exactTreeRequest(value.metadata, witness);
  return { ...request, commands: request.commands.slice(0, 1) };
}

/** A checkout without the receipt, with a runner that only counts the checks and `report` to replay the request. */
function countedProof(name: string) {
  const proof = proofCheckout(name, false);
  const request = oneCheckRequest(proof);
  const run = vi.fn(() => ({ exitCode: 0, logText: "checked refreshed inputs" }));
  vi.stubEnv("PATH", `${proof.value.bin}:${process.env.PATH ?? ""}`);
  const report = () => exactTreeReport(request, { dir: proof.proofRoot, run });
  return { ...proof, request, run, report, output: join(proof.proofRoot, proof.husky.output) };
}

it("preserves byte-identical producer execution evidence in a different Git directory", () => {
  const { value, proofRoot, metadata, inputs } = proofCheckout("logcopy");
  const log = inputs.producers[0]!.log;
  const copiedLog = join(metadata, basename(log));
  const body = readFileSync(copiedLog);
  expect(body).toEqual(readFileSync(resolve(value.metadata, log)));
  expect(committedInputs(proofRoot)).toEqual(committedInputs(value.worktree));
  const changed = Buffer.from(body);
  changed[0] = 0x20;
  writeFileSync(copiedLog, changed);
  expect(() => committedInputs(proofRoot)).toThrow("Actual generated-origin execution evidence changed");
  writeFileSync(copiedLog, body);

  const file = join(metadata, MAIN_SYNC_FILE);
  const state = JSON.parse(readFileSync(file, "utf8"));
  expect(state.inputs).not.toHaveProperty("identityVersion");
  // Even a pure producer must look stale to 1.1.222 before it opens the log reference.
  const pure = { trackedSha: inputs.trackedInputSha256, files: inputs.files.filter(file => file.path !== captured.husky.output)
    .sort((left, right) => left.path.localeCompare(right.path)), packages: [] };
  expect(originIdentity(pure.trackedSha, pure.files)).not.toBe(digest(JSON.stringify(pure)));
  state.inputs.producers[0].log = resolve(value.metadata, log);
  writeFileSync(file, JSON.stringify(state));
  expect(() => committedInputs(proofRoot)).toThrow(/capture inputs again with main-sync-inputs/);
});

it("runs the exact-tree handoff with a different gzip encoding of identical installed package names", async () => {
  const zlib = await vi.importActual<typeof import("node:zlib")>("node:zlib");
  const { value, proofRoot, metadata, inputs, witness } = proofCheckout("replica", false);
  expect(existsSync(join(metadata, MAIN_SYNC_FILE))).toBe(false);
  expect(existsSync(join(metadata, inputs.producers[0]!.log))).toBe(false);
  const owner = inputs.packages[0]!;
  const packed = Buffer.from(owner.names, "base64");
  const raw = gunzipSync(packed);
  const repacked = zlib.gzipSync(raw);
  expect(repacked).not.toEqual(packed);
  const identity = (next: typeof owner) => originIdentity(inputs.trackedInputSha256, inputs.files, [next]);
  expect(identity({ ...owner, names: repacked.toString("base64") })).toBe(inputs.inputSha256);
  const names: string[] = JSON.parse(raw.toString("utf8"));
  for (const changed of [[...names, "z-added.js"], names.slice(1), [...names.slice(1), "z-renamed.js"]]) {
    expect(identity({ ...owner, files: changed.length, names: zlib.gzipSync(JSON.stringify(changed)).toString("base64") }))
      .not.toBe(inputs.inputSha256);
  }
  const request = oneCheckRequest({ value, witness });
  const run = vi.fn(() => ({ exitCode: 0, logText: "checked exact inputs" }));
  vi.stubEnv("PATH", `${value.bin}:${process.env.PATH ?? ""}`);
  const report = exactTreeReport(request, { dir: proofRoot, run });
  expect(report.validation).toMatchObject({ headSha: witness.headSha, treeSha: witness.treeSha, inputSha256: witness.inputSha256 });
  expect(run).toHaveBeenCalledTimes(request.commands.length);
  const target = join(proofRoot, owner.path, "index.js");
  const body = readFileSync(target);
  writeFileSync(target, Buffer.concat([body, Buffer.from("\n")]));
  expect(() => exactTreeReport(request, { dir: proofRoot, run })).toThrow(/does not reproduce the witness/);
  writeFileSync(target, body);
  chmodSync(target, 0o755);
  expect(() => exactTreeReport(request, { dir: proofRoot, run })).toThrow(/does not reproduce the witness/);
  expect(run).toHaveBeenCalledTimes(request.commands.length);
});

it("refreshes stale commit stamps after the proof checkout moves", () => {
  const { value, proofRoot, witness, oldHead, staleStamps, request, run, report } = countedProof("stamped");
  value.git(["-C", proofRoot, "checkout", "--quiet", "--detach", oldHead]);
  for (const { path, body } of staleStamps) writeFileSync(join(proofRoot, path), body);
  value.git(["-C", proofRoot, "checkout", "--quiet", "--detach", witness.headSha]);
  for (const { path, body } of staleStamps) {
    expect(readFileSync(join(proofRoot, path))).toEqual(body);
    expect(body).not.toEqual(readFileSync(join(value.worktree, path)));
  }

  expect(report().validation.inputSha256).toBe(witness.inputSha256);
  for (const { path } of staleStamps) {
    expect(readFileSync(join(proofRoot, path))).toEqual(readFileSync(join(value.worktree, path)));
  }
  expect(run).toHaveBeenCalledTimes(request.commands.length);
});

it("refuses a changed output before any check runs and leaves it as it was", () => {
  const { husky, output, run, report } = countedProof("changed");
  const tampered = husky.body + "\n";
  writeFileSync(output, tampered);
  expect(report).toThrow(/Refreshed producers: desktop-build .*desktop-docs .*Found before any check ran: Changed producer husky \(\.husky\/_\/husky\.sh\): changed \.husky\/_\/husky\.sh\.$/);
  expect(readFileSync(output, "utf8")).toBe(tampered);
  expect(run).not.toHaveBeenCalled();
});

it("names a missing output before any check runs, with its paths only when the request carries them", () => {
  const { value, proofRoot, witness, output, request, run, report } = countedProof("missing");
  unlinkSync(output);
  expect(report).toThrow(/Found before any check ran: Missing producer husky \(.*\): missing \.husky\/_\/husky\.sh\./);
  // An older lead sends no producer digests and still gets the earlier refusal; a cloud brief carries them without paths.
  const { expectedInputs, ...older } = request;
  expect(() => exactTreeReport(older, { dir: proofRoot, run })).toThrow(/combined witness cannot identify individual differences/);
  const cloud = exactTreeRequest(value.metadata, witness, { cloud: true });
  expect(expectedInputs?.paths).toBeDefined();
  expect(cloud.expectedInputs).toEqual({ producers: expectedInputs?.producers });
  expect(() => exactTreeReport(cloud, { dir: proofRoot, run })).toThrow(/Missing producer husky \(\.husky\/_\/husky\.sh\)\./);
  expect(run).not.toHaveBeenCalled();
});

it("ISS-16226 AC-111 names, from the captured inputs, the files a cloud refusal could only count", () => {
  const { value, proofRoot, witness, output, husky, run } = countedProof("counted");
  const cloud = exactTreeRequest(value.metadata, witness, { cloud: true });
  expect(JSON.stringify(cloud)).not.toContain(husky.output);
  writeFileSync(output, "other\n");
  let refusal: (Error & { markedFiles?: string }) | undefined;
  try { exactTreeReport(cloud, { dir: proofRoot, run }); } catch (error) { refusal = error as Error & { markedFiles?: string }; }
  expect(refusal?.message).toMatch(/Changed producer husky \(\.husky\/_\/husky\.sh\): outputs differ, 1 files here and 1 expected\.$/);
  expect(refusal?.markedFiles).toMatch(/^EXACT-TREE-FILES husky:1:[\w-]{3}$/);
  const log = `tool_result ERROR: Exit code 1\nexact-tree-check: ${refusal?.message}\n${refusal?.markedFiles}\n`;
  const named = nameCloudDifferences(value.metadata, witness, log);
  expect(named).toContain("1 files here and 1 expected: changed or missing .husky/_/husky.sh; 1 of the files here matches no captured file.");
  expect(nameCloudDifferences(value.metadata, witness, named)).toBe(named);
  const polled = spawnSync(process.execPath, ["--input-type=module", "-e",
    `import { validationPollReader } from "./plugins/vibe/lib/vibe/scripts/cloud-worker.mjs";
    const [log, request] = JSON.parse(process.argv[1]);
    const read = validationPollReader({ startedAt: new Date().toISOString() }, request, { remote: () => ({ log }) });
    process.stdout.write(JSON.stringify(await read(remote => [remote("get_run_log").log, remote("list_runs").log])));`,
    JSON.stringify([log, { worktree: value.worktree, mainSync: { witness } }])],
  { cwd: resolve(import.meta.dirname, "../../.."), encoding: "utf8", timeout: 20_000 });
  expect(polled.status, polled.stderr).toBe(0);
  expect(JSON.parse(polled.stdout)).toEqual([named, log]);
  const other = { ...witness, transactionId: "11111111-1111-4111-8111-111111111111" };
  expect(nameCloudDifferences(value.metadata, other, log)).toBe(log);
  expect(nameCloudDifferences(proofRoot, witness, log)).toBe(log);
});

it("accepts an output folder that holds no file", () => {
  const { proofRoot, witness, report } = countedProof("nofiles");
  mkdirSync(join(proofRoot, "packages/database/generated"), { recursive: true });
  expect(report().validation.inputSha256).toBe(witness.inputSha256);
});

it("refuses a missing commit stamp before any check runs and does not create it", () => {
  const { proofRoot, staleStamps, run, report } = countedProof("nostamp");
  const missing = join(proofRoot, staleStamps[0]!.path);
  unlinkSync(missing);
  expect(report).toThrow(/main-sync-inputs\. Refreshed producers: .*Missing producer desktop-build \(apps\/desktop\/src\/shared\/build-info\.ts\): missing apps\/desktop\/src\/shared\/build-info\.ts\.$/);
  expect(existsSync(missing)).toBe(false);
  expect(run).not.toHaveBeenCalled();
});

it("ISS-16249 AC-5 names every producer that differs from the lead's own receipt", () => {
  const { proofRoot, staleStamps, husky } = proofCheckout("differences");
  writeFileSync(join(proofRoot, husky.output), "changed\n");
  unlinkSync(join(proofRoot, staleStamps[0]!.path));
  expect(() => committedInputs(proofRoot)).toThrow(/main-sync-inputs\. Missing producer desktop-build \(.*\): missing [^ ]*build-info\.ts\. Changed producer husky \(.*\): changed \.husky\/_\/husky\.sh\./);
});
