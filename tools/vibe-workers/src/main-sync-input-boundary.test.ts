import { spawnSync } from "node:child_process";
import { bundleDirectory } from "./test-fixtures.js";
import { chmodSync, mkdirSync, existsSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { advanceMain, captureMain, finalMerge, invokeSync, syncFixture, validateFixture, currentSyncDefinitions, generatedBiomeFixture, selectedReportFixture } from "./main-sync-test-fixtures.js";
import { prismaInputFixture, fumadocsInputFixture, docsIndexes, buildInfoInputFixture, largeProducerInputFixture, nextInputFixture, pureInputFixture,
  docsInputFixture, huskyInputFixture, desktopPrismaInputFixture, producerShimInputFixture } from "./main-sync-input-test-fixtures.js";
import { gzipSync, gunzipSync } from "node:zlib";
import { committedInputs, inspectInputInventory, trackedInputs } from "./main-sync-checks.js";
import { originIdentity } from "./main-sync-input-files.js";
import { prepareMainSyncInputs } from "./main-sync.js";
import { checkPreparationResult } from "./main-sync-preparation.js";
import { boundPristineReport, pristineInputReport } from "./main-sync-input-origin.js";
import { digest } from "./main-sync-state.js";
import { expectedInputs } from "./main-sync-input-differences.js";
import { exactTreeReport, prepareExactTreeCloudInputs } from "./main-sync-exact-tree.js";
import { bindCheckBudgets } from "./main-sync-budget.js";
import { recipeIdentity } from "./main-sync-validation-recipe.js";
import { producerFiles, producerOwnerInputs, producerPackage, presentProducers } from "./main-sync-input-catalog.js";
import { packPackageOwner } from "./main-sync-package-owner.js";
import { verifySelectedGeneratedInputs } from "./main-sync-required-generated.js";
import { selectedRecoveryReserve } from "./main-sync-check-production.js";

const fixtures: ReturnType<typeof syncFixture>[] = [];
afterEach(() => { for (const value of fixtures.splice(0)) value.cleanup(); });
function setup() { const value = syncFixture(); fixtures.push(value); return value; }

/** Commit a docs generator that writes `index`. */
function generateDocs(value: ReturnType<typeof setup>, paths: string[], index: ReturnType<typeof docsIndexes>) {
  const generator = "scripts/fixture-fumadocs.cjs";
  value.write(generator, `${readFileSync(join(value.worktree, generator), "utf8")}
fs.writeFileSync(${JSON.stringify(paths[0])}, ${JSON.stringify(index.browser)});
fs.writeFileSync(${JSON.stringify(paths[2])}, ${JSON.stringify(index.server)});
`);
  value.git(["commit", "-am", "Generate the docs indexes"]);
}

/** The witness and captured inputs of a lead checkout holding its first producer's outputs as they are now. */
function leadInputs(value: ReturnType<typeof setup>) {
  const tracked = trackedInputs(value.worktree);
  const producer = presentProducers(value.worktree)[0]!;
  const files = producerFiles(value.worktree, producer);
  const pkg = packPackageOwner(value.worktree, producerPackage(value.worktree, producer)!, producer.package!.name, producerOwnerInputs(value.worktree, producer));
  return { producer, captured: { files, packages: [pkg], producers: [{ id: producer.id, ownerPath: pkg.path, files: files.map(file => file.path) }] },
    witness: { operation: "main-sync-validate", transactionId: "5eae9d2c-65aa-443c-887c-0ac345bc4956", ...tracked,
      inputSha256: originIdentity(tracked.inputSha256, files, [pkg]), recipeSha256: "a".repeat(64) } };
}

/** Emit the side effect on the final inventory's probe, after it sampled the producer list. */
function mutateOnSecondBiomeProbe(value: ReturnType<typeof setup>, output: string, body: string) {
  const pnpm = join(value.bin, "pnpm");
  const count = join(value.metadata, "probe-count");
  const marker = "if (args[0] === 'exec' && args[1] === 'node') {";
  writeFileSync(pnpm, readFileSync(pnpm, "utf8").replace(marker, `${marker}
if (args.some(arg => arg.includes('Canonical pure export unavailable'))) {
  const count = ${JSON.stringify(count)};
  if (fs.existsSync(count)) {
    fs.mkdirSync(path.dirname(${JSON.stringify(output)}), { recursive: true });
    fs.writeFileSync(${JSON.stringify(output)}, ${JSON.stringify(body)});
  } else fs.writeFileSync(count, 'first probe');
}`));
}


describe("production committed-input privacy and origin boundaries", () => {
  it.each([false, true])("ISS-15803 binds a separate pristine measurement to its source (match=%s)", (matches) => {
    const value = setup();
    const owner = buildInfoInputFixture(value);
    const proof = join(value.worktree, "..", "pristine-proof");
    const oldPath = process.env.PATH;
    const pnpm = join(value.bin, "pnpm");
    writeFileSync(pnpm, readFileSync(pnpm, "utf8").replace("path.join(process.cwd(), '.git', 'validation-calls.jsonl')",
      "path.join(require('node:child_process').execFileSync('git',['rev-parse','--absolute-git-dir'],{cwd:process.cwd(),encoding:'utf8'}).trim(),'validation-calls.jsonl')"));
    value.git(["worktree", "add", "--detach", proof, "HEAD"]);
    const turn = value.sourceTurn();
    process.env.PATH = `${value.bin}:${oldPath}`;
    try {
      const measure = () => prepareMainSyncInputs({ context: turn.context }, request => {
        const report = pristineInputReport(proof, request);
        return matches ? report : { ...report, source: { ...request.source, treeSha: "0".repeat(40) } };
      });
      if (!matches) expect(measure).toThrow(/different committed inputs/);
      else {
        expect(measure().generatedFiles).toBe(1);
        expect(readFileSync(join(value.worktree, owner.output), "utf8")).toBe(owner.body);
      }
    } finally {
      process.env.PATH = oldPath;
      turn.finish();
      value.git(["worktree", "remove", proof]);
    }
  });
  it("AC-092 refuses preparation without a parent-issued purpose before creating a transaction", () => {
    const value = setup();
    const turn = value.start("redeploy", null);
    try {
      const result = invokeSync(value, "prepare", turn.context);
      expect(result.json?.error).toMatch(/MAIN_SYNC_PURPOSE_REQUIRED/);
      expect(existsSync(join(value.metadata, "vibe-main-sync.json"))).toBe(false);
    } finally { turn.finish(); }
  });

  it("AC-092 binds a completed native preparation to its own main facts even for a legacy caller", () => {
    const value = setup();
    const turn = value.start("redeploy");
    const result = invokeSync(value, "prepare", turn.context);
    expect(result.status, result.stdout).toBe(0);
    expect(result.json?.mainSync).toMatchObject({ importedFileCount: expect.any(Number), importedFilesSha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(result.json?.mainSync).not.toHaveProperty("importedFiles");
    const before = readFileSync(join(value.metadata, "vibe-main-sync.json"), "utf8");
    expect(() => turn.finish({ status: "DONE" })).toThrow(/UUID and captured main facts/);
    expect(readFileSync(join(value.metadata, "vibe-main-sync.json"), "utf8")).toBe(before);
    const release = (output: object) => spawnSync(process.execPath, [join(bundleDirectory, "writer-state.mjs"), "release-record"], {
      input: JSON.stringify({ ...turn.grant, lease: turn.context.lease, stoppedTurn: { runtime: "codex", workerId: turn.grant.workerId,
        requestId: turn.grant.requestId, lease: turn.context.lease, state: "completed", result: output } }), encoding: "utf8",
    });
    const refused = release({ status: "DONE" });
    expect(refused.status).toBe(1);
    expect(JSON.parse(refused.stdout).code).toBe("MAIN_SYNC_RESULT_INVALID");
    const contradicted = release({ status: "DONE", data: { mainSyncResult: { mainSync: { ...result.json?.mainSync as object, importedFilesSha256: "0".repeat(64) } } } });
    expect(JSON.parse(contradicted.stdout).code).toBe("MAIN_SYNC_RESULT_INVALID");
    const released = release({ status: "DONE", data: { mainSyncResult: result.json } });
    expect(released.status, released.stderr).toBe(0);
    expect(JSON.parse(released.stdout).released).toBe(true);
  });

  it("reports an owned staged main merge as needing commit when the worker omits the preparation result", () => {
    const value = setup();
    advanceMain(value);
    finalMerge(value);
    const turn = value.start("redeploy");
    const prepared = invokeSync(value, "prepare", turn.context);
    expect(prepared.json, prepared.stdout).toMatchObject({ ok: true, mainSync: { status: "NEEDS_COMMIT" } });
    const output: { status: string; data?: Record<string, unknown> } = { status: "BLOCKED" };
    const grant = { publicationStep: "prepare", publicationPurpose: "build" } as const;
    checkPreparationResult(output, value.metadata, grant, turn.context.lease);
    expect(output).toMatchObject({ status: "NEEDS_COMMIT", data: { mainSyncResult: { status: "NEEDS_COMMIT", mainSync: {
      transactionId: (prepared.json?.mainSync as { transactionId: string }).transactionId, requiresCommit: true,
    } } } });
    turn.finish(output);
  });

  it("orders distinct paths sharing a prefix and collapses report-parent ties to one labeled row", () => {
    const value = setup();
    for (const file of ["same/ba.js","same/b.js",".vitest"]) value.write(file,"fixture");
    // One message in main's ISS-14689 AC2 form, in the report's byte order.
    expect(() => inspectInputInventory(value.worktree)).toThrow(/^Retained report requires a canonical directory parent: \.vitest; Committed validation inputs differ from HEAD: uncommitted executable same\/b\.js; uncommitted executable same\/ba\.js$/);
    const rows = JSON.parse(readFileSync(join(value.metadata,"vibe-main-sync-blocking-inputs.json"),"utf8")).paths;
    expect(rows.map((row: {path: string}) => row.path)).toEqual([".vitest","same/b.js","same/ba.js"]);
    expect(rows[0].reason).toBe("Retained report requires a canonical directory parent: .vitest");
  });
  it("AC-090 review aggregates a non-directory parent of a declared producer with other blockers", () => {
    const value = setup();
    for (const file of ["apps/api/.next", "apps/api/next-env.d.ts", "apps/api/app/extra", "leftover/test.js"]) value.write(file, "fixture");
    expect(() => inspectInputInventory(value.worktree)).toThrow(/apps\/api\/\.next/);
    const entries = JSON.parse(readFileSync(join(value.metadata, "vibe-main-sync-blocking-inputs.json"), "utf8")).paths;
    for (const path of ["apps/api/.next", "apps/api/app/extra", "leftover/test.js"]) expect(entries).toContainEqual(expect.objectContaining({path}));
  });
  it("AC-090 reports an invalid retained report parent together with independent inputs", () => {
    const value = setup();
    for (const file of ["playwright-report", "leftover/test.js"]) value.write(file, "fixture");
    let refusal: unknown;
    try { inspectInputInventory(value.worktree); } catch (error) { refusal = error; }
    expect(String(refusal)).toContain("playwright-report");
    expect(String(refusal)).toContain("leftover/test.js");
    expect(JSON.parse(readFileSync(join(value.metadata, "vibe-main-sync-blocking-inputs.json"), "utf8")).paths)
      .toContainEqual(expect.objectContaining({path:"playwright-report"}));
  });
  it("AC-090 includes an invalid private directory and independent files in the same labeled report", () => {
    const value = setup();
    const paths = [".closedloop-ai/vibe-plans", "leftover/a.js", "leftover/b.json"];
    for (const file of paths) value.write(file, "{}");
    let refusal: unknown;
    try { inspectInputInventory(value.worktree); } catch (error) { refusal = error; }
    for (const file of paths) expect(String(refusal)).toContain(file);
    const report = JSON.parse(readFileSync(join(value.metadata, "vibe-main-sync-blocking-inputs.json"), "utf8"));
    expect(report.paths.map((row: { path: string }) => row.path)).toEqual(paths);
  });

  it("AC-090 reports three unsupported inputs together and preserves all paths in private evidence", () => {
    const value = setup();
    const paths = ["leftover/a.js", "leftover/b.html", "leftover/c.json"];
    for (const file of paths) value.write(file, "{}");
    mkdirSync(join(value.worktree, ".biome-noscan.jsonc"));
    paths.unshift(".biome-noscan.jsonc");
    let error: unknown;
    try { inspectInputInventory(value.worktree); } catch (failure) { error = failure; }
    for (const file of paths) expect(String(error)).toContain(file);
    const report = JSON.parse(readFileSync(join(value.metadata, "vibe-main-sync-blocking-inputs.json"), "utf8"));
    expect(report.paths.map((row: { path: string }) => row.path)).toEqual(paths);
  });

  it("AC-090 a refusal past its 2048-byte bound lists the paths that fit in order, counts them, and names the private report that keeps every path", () => {
    const value = setup();
    const paths = Array.from({ length: 40 }, (_, index) => `leftover/${String(index).padStart(2, "0")}-${"x".repeat(60)}.js`);
    for (const file of paths) value.write(file, "{}");
    let refusal: unknown;
    try { inspectInputInventory(value.worktree); } catch (error) { refusal = error; }
    const message = refusal instanceof Error ? refusal.message : "";
    expect(Buffer.byteLength(message)).toBeLessThanOrEqual(2048);
    const shown = paths.filter((file) => message.includes(file));
    expect(shown.length).toBeGreaterThan(0);
    expect(shown).toEqual(paths.slice(0, shown.length));
    expect(message).toMatch(new RegExp(`^Committed validation inputs differ from HEAD: uncommitted executable leftover/00-x+\\.js; .*; ${shown.length} of 40 blocking inputs shown\\. Full report in the private Git directory: vibe-main-sync-blocking-inputs\\.json$`));
    const report = JSON.parse(readFileSync(join(value.metadata, "vibe-main-sync-blocking-inputs.json"), "utf8"));
    expect(report.paths.map((row: { path: string }) => row.path)).toEqual(paths);
  });

  it("reports extensionless producer inputs with other inventory refusals", () => {
    const value = setup();
    prismaInputFixture(value);
    const paths = ["leftover/file.js", "packages/database/prisma/first", "packages/database/prisma/second"];
    for (const file of paths) value.write(file, "fixture");
    let refusal: unknown;
    try { inspectInputInventory(value.worktree); } catch (error) { refusal = error; }
    for (const file of paths) expect(String(refusal)).toContain(file);
    const report = JSON.parse(readFileSync(join(value.metadata, "vibe-main-sync-blocking-inputs.json"), "utf8"));
    expect(report.paths.map((row: { path: string }) => row.path)).toEqual(expect.arrayContaining(paths));
  });

  it("blocks a retained report selected as reader input without reading or removing it", () => {
    const value = setup();
    const output = ".vitest/blob/blob.json";
    value.write(".gitignore", `${readFileSync(join(value.worktree, ".gitignore"), "utf8")}\n.vitest/\n`);
    value.write("apps/app/probe.ts", "import {readFileSync} from 'node:fs';\nreadFileSync('../../.vitest/blob/blob.json');\n");
    value.git(["add", "."]); value.git(["commit", "-m", "Synthetic selected retained-report reader"]);
    const body = "retained failed evidence is not current PASS\n";
    value.write(output, body);
      const result = selectedReportFixture(value, "apps/app/probe.ts");
      expect(result.status, result.stdout).toBe(1);
      expect(String(result.json?.error)).toMatch(/retained report/i);
      const calls = value.calls().trim().split("\n").map(line => JSON.parse(line) as string[]);
      expect(calls.some(argv => argv[0] === "check:source-gates")).toBe(false);
      expect(JSON.parse(readFileSync(join(value.metadata, "vibe-main-sync.json"), "utf8")).validation).toBeUndefined();
      expect(readFileSync(join(value.worktree, output), "utf8")).toBe(body);
  }, 30000);

  it("preserves retained failed reports when the fixed default checks do not consume them", () => {
    const value = setup();
    const output = ".vitest/blob/blob.json";
    value.write(".gitignore", `${readFileSync(join(value.worktree, ".gitignore"), "utf8")}\n.vitest/\n`);
    value.git(["add", ".gitignore"]); value.git(["commit", "-m", "Synthetic reporter output contract"]);
    value.write(output, "{\"failed\":true}\n");
    expect(validateFixture(value).status).toBe(0);
    expect(readFileSync(join(value.worktree, output), "utf8")).toBe("{\"failed\":true}\n");
  }, 30000);
  it("preserves an ignored uncollected private diagnostic regardless of its executable extension", () => {
    const value = setup();
    const path = ".closedloop-ai/vibe-plans/probes/retained-diagnostic.test.tsx";
    const content = "throw new Error('retained diagnostic must never execute');\n";
    value.write(path, content);
    const result = validateFixture(value);
    expect(result.status, result.stdout).toBe(0);
    expect(readFileSync(join(value.worktree, path), "utf8")).toBe(content);
    expect(value.calls()).toContain('"typecheck:affected"');
    expect(value.git(["ls-files", path])).toBe("");
  }, 30000);

  it("blocks a committed explicit private-code import before capture or execution", () => {
    const value = setup();
    const path = ".closedloop-ai/vibe-plans/probes/retained-diagnostic.test.tsx";
    value.write(path, "throw new Error('private input');\n");
    value.write("apps/app/probe.ts", `import '../../${path}';\n`);
    value.git(["add", "apps/app/probe.ts"]);
    value.git(["commit", "-m", "Synthetic consumed private input"]);
    // Only a branch behind main is scanned at preparation (ISS-14689 AC1).
    advanceMain(value);
    const turn = value.start("redeploy");
    try {
      const result = invokeSync(value, "prepare", turn.context);
      expect(result.status, result.stdout).toBe(1);
      expect(String(result.json?.error)).toMatch(/private|uncommitted executable/i);
      expect(existsSync(join(value.metadata, "FETCH_HEAD"))).toBe(false);
      expect(existsSync(join(value.metadata, "vibe-main-sync.json"))).toBe(false);
      expect(readFileSync(join(value.worktree, path), "utf8")).toContain("private input");
    } finally { turn.finish(); }
  }, 30000);

  it("blocks a root collector whose wildcard reaches the canonical private diagnostic", () => {
    const value = setup();
    const path = ".closedloop-ai/vibe-plans/probes/retained-diagnostic.test.tsx";
    value.write(path, "throw new Error('must remain uncollected');\n");
    value.write("vitest.config.ts", "export default {test:{include:['**/*.test.tsx']}};\n");
    value.git(["add", "vitest.config.ts"]); value.git(["commit", "-m", "Synthetic root collector expansion"]);
    // Only a branch behind main is scanned at preparation (ISS-14689 AC1).
    advanceMain(value);
    const turn = value.start("redeploy");
    try {
      const result = invokeSync(value, "prepare", turn.context);
      expect(result.status, result.stdout).toBe(1);
      expect(String(result.json?.error)).toMatch(/private.*collector/i);
      expect(existsSync(join(value.metadata, "FETCH_HEAD"))).toBe(false);
      expect(readFileSync(join(value.worktree, path), "utf8")).toContain("must remain uncollected");
    } finally { turn.finish(); }
  }, 30000);

  it("honors the owning literal collector exclusion without opening the archived diagnostic", () => {
    const value = setup();
    const path = ".closedloop-ai/vibe-plans/probes/retained-diagnostic.test.tsx";
    value.write(path, "throw new Error('preserved and excluded');\n");
    value.write("vitest.config.ts", "export default {test:{include:['**/*.test.tsx'],exclude:['.closedloop-ai/**']}};\n");
    value.git(["add", "vitest.config.ts"]); value.git(["commit", "-m", "Synthetic literal private exclusion"]);
    expect(validateFixture(value).status).toBe(0);
    expect(readFileSync(join(value.worktree, path), "utf8")).toContain("preserved and excluded");
  }, 30000);

  it.each(["private-parent", "report-parent", "unignored", "staged"] as const)("rejects %s evidence before capture and preserves its bytes", (failure) => {
    const value = setup();
    const body = "retained private failure\n";
    const path = failure === "report-parent" ? ".vitest/blob/blob.json" : ".closedloop-ai/vibe-plans/probes/retained.test.tsx";
    if (failure === "report-parent") {
      value.write(".gitignore", `${readFileSync(join(value.worktree, ".gitignore"), "utf8")}\n.vitest/\n`);
      value.git(["add", ".gitignore"]); value.git(["commit", "-m", "Synthetic report owner"]);
    }
    value.write(path, body);
    if (failure === "private-parent" || failure === "report-parent") {
      const parent = failure === "private-parent" ? ".closedloop-ai/vibe-plans/probes" : ".vitest/blob";
      value.write("../retained-evidence/retained.test.tsx", body);
      value.write("../retained-evidence/blob.json", body);
      rmSync(join(value.worktree, parent), { recursive: true });
      symlinkSync(join(value.base, "retained-evidence"), join(value.worktree, parent));
    }
    if (failure === "unignored") {
      value.write(".gitignore", "node_modules/\n.control/\n"); value.git(["add", ".gitignore"]);
      value.git(["commit", "-m", "Synthetic unignored evidence"]);
    }
    if (failure === "staged") value.git(["add", "-f", path]);
    // Only a branch behind main is scanned at preparation (ISS-14689 AC1).
    advanceMain(value);
    const turn = value.start("redeploy");
    try {
      const result = invokeSync(value, "prepare", turn.context);
      expect(result.status, result.stdout).toBe(1);
      expect(existsSync(join(value.metadata, "FETCH_HEAD"))).toBe(false);
      expect(readFileSync(join(value.worktree, path), "utf8")).toBe(body);
    } finally { turn.finish(); }
  }, 30000);

  it("exposes canonical source-owned readiness before any captured-main receipt exists", () => {
    const value = setup();
    const source = value.sourceTurn();
    try {
      const result = invokeSync(value, "inputs", source.context);
      expect(result.status, result.stdout).toBe(0);
      expect(result.json?.mainSync).toMatchObject({ status: "DONE", phase: "input-readiness" });
      const receipt = JSON.parse(readFileSync(join(value.metadata, "vibe-main-sync.json"), "utf8"));
      expect(receipt.phase).toBe("input-readiness");
      expect(receipt).not.toHaveProperty("mainSha");
      expect(receipt).not.toHaveProperty("validation");
      expect(existsSync(join(value.metadata, "FETCH_HEAD"))).toBe(false);
    } finally { source.finish(); }
  }, 30000);

  it("retains original feature-test history across captured readiness and a later capture without inferring phase", () => {
    const value = setup();
    const path = "apps/app/retained-feature.test.ts";
    value.write(path, "export const historicalFeatureAssertion = true;\n");
    value.git(["add", path]); value.git(["commit", "-m", "Synthetic original feature-test history"]);
    const original = value.git(["rev-parse", "HEAD"]);
    expect(validateFixture(value).status).toBe(0);
    const file = join(value.metadata, "vibe-main-sync.json");
    const before = JSON.parse(readFileSync(file, "utf8"));
    expect(before.featureTestHistory).toContainEqual({ commit: original, path });
    const source = value.sourceTurn();
    try { expect(invokeSync(value, "inputs", source.context).status).toBe(0); } finally { source.finish(); }
    const ready = JSON.parse(readFileSync(file, "utf8"));
    expect(ready.phase).toBe("input-readiness");
    expect(ready.previous.featureTestHistory).toEqual(before.featureTestHistory);
    expect(ready.previous.importedCommits).toEqual(before.importedCommits);
    expect(ready.originalBase).toBe(value.baseCommit);
    const next = value.start("redeploy");
    try { expect(invokeSync(value, "prepare", next.context).status).toBe(0); } finally { next.finish(); }
    const captured = JSON.parse(readFileSync(file, "utf8"));
    expect(captured.featureTestHistory).toEqual(before.featureTestHistory);
    expect(captured.originalBase).toBe(before.originalBase);
    expect(captured.featureTestHistory[0]).not.toHaveProperty("testAuthoringAuthorized");
  }, 60000);

  it("prepares input readiness from current helpers with the original native actor and an absent old cache", () => {
    const value = setup();
    const first = value.sourceTurn(); first.finish();
    const ledger = join(value.metadata, "vibe-writer.json");
    const original = JSON.parse(readFileSync(ledger, "utf8"));
    const current = currentSyncDefinitions(value);
    rmSync(value.agentRoot, { recursive: true });
    const source = value.sourceTurn(undefined, current);
    try { expect(invokeSync(value, "inputs", source.context).status).toBe(0); } finally { source.finish(); }
    const after = JSON.parse(readFileSync(ledger, "utf8"));
    expect(after.workerId).toBe(original.workerId);
    expect(after.binding).toEqual(original.binding);
    expect(existsSync(value.agentRoot)).toBe(false);
    const publisher = value.start("redeploy", undefined, current);
    try { expect(invokeSync(value, "prepare", publisher.context).status).toBe(0); } finally { publisher.finish(); }
  }, 30000);

  it.each(["canonical", "unknown"] as const)("ISS-16249 AC-2 AC-3 captures canonical output that appears during a capture and refuses %s output otherwise", (kind) => {
    const value = setup();
    const generated = prismaInputFixture(value);
    const output = join(value.worktree, generated.output);
    const directory = dirname(output);
    rmSync(directory, { recursive: true });
    generatedBiomeFixture(value);
    const capture = () => {
      const source = value.sourceTurn();
      try { return invokeSync(value, "inputs", source.context); } finally { source.finish(); }
    };
    const first = capture();
    expect(first.status, first.stdout).toBe(0);
    expect(first.json?.mainSync).toMatchObject({ generatedFiles: 0 });
    const receipt = join(value.metadata, "vibe-main-sync.json");
    const prior = readFileSync(receipt, "utf8");

    const body = kind === "canonical" ? generated.body : generated.body + "// not what the producer writes";
    mutateOnSecondBiomeProbe(value, output, body);
    const second = capture();
    expect(readFileSync(output, "utf8")).toBe(body);
    if (kind === "canonical") {
      expect(second.status, second.stdout).toBe(0);
      expect(second.json?.mainSync).toMatchObject({ generatedFiles: 1 });
      expect(JSON.parse(readFileSync(receipt, "utf8")).inputs.files).toMatchObject([{ path: generated.output }]);
    } else {
      expect(second.status, second.stdout).toBe(1);
      expect(second.stdout).toContain("Generated input differs from canonical committed production: shared-prisma");
      expect(readFileSync(receipt, "utf8")).toBe(prior);
    }
  });

  it("ISS-16249 AC-4 names an unrecorded generated directory and says to capture again", () => {
    const value = setup();
    const generated = prismaInputFixture(value);
    rmSync(dirname(join(value.worktree, generated.output)), { recursive: true });
    const source = value.sourceTurn();
    try {
      const result = invokeSync(value, "inputs", source.context);
      expect(result.status, result.stdout).toBe(0);
      expect(result.json?.mainSync).toMatchObject({ generatedFiles: 0 });
      value.write(generated.output, generated.body);
      expect(() => committedInputs(value.worktree)).toThrow(
        "Unknown generated directory must be preserved: packages/database/generated. Capture inputs again with main-sync-inputs");
      expect(readFileSync(join(value.worktree, generated.output), "utf8")).toBe(generated.body);
    } finally { source.finish(); }
  });

  it("ISS-16249 reads the committed inputs while another git process holds the index lock", () => {
    const value = setup();
    const before = trackedInputs(value.worktree);
    const lock = join(value.metadata, "index.lock");
    writeFileSync(lock, "");
    try { expect(trackedInputs(value.worktree)).toEqual(before); } finally { rmSync(lock); }
    value.write("staged.ts", "export {};\n");
    value.git(["add", "staged.ts"]);
    expect(() => trackedInputs(value.worktree)).toThrow("staged source");
  });

  it("ISS-16230 never lists installed packages or caches while it checks the inputs", () => {
    const value = setup();
    value.write("node_modules/listed/index.js", "module.exports = 1;\n");
    value.write(".vibe-listing-control/ignored.ts", "export {};\n");
    const listing = join(value.metadata, "listed");
    const git = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
    writeFileSync(join(value.bin, "git"), `#!/bin/sh
case " $* " in *" --others "*) ${git} "$@" | tee -a ${JSON.stringify(listing)};; *) exec ${git} "$@";; esac\n`, { mode: 0o700 });
    writeFileSync(join(value.metadata, "info", "exclude"), ".vibe-listing-control/\nnode_modules/\n");
    const path = process.env.PATH;
    process.env.PATH = `${value.bin}:${path}`;
    try { inspectInputInventory(value.worktree); } finally { process.env.PATH = path; }
    const listed = readFileSync(listing, "utf8");
    expect(listed).toContain(".vibe-listing-control/ignored.ts");
    expect(listed).not.toContain("node_modules/");
  });

  it("ISS-16249 a proof checkout drops output a check created for a producer the capture did not hold", () => {
    const value = setup();
    const generated = prismaInputFixture(value);
    const output = join(value.worktree, generated.output);
    rmSync(dirname(output), { recursive: true });
    const witness = { operation: "main-sync-validate" as const, transactionId: "11111111-1111-4111-8111-111111111111",
      ...trackedInputs(value.worktree), recipeSha256: "0".repeat(64) };
    const seen: boolean[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const report = exactTreeReport({ witness, mainSha: value.baseCommit, e2eLimitations: [],
        commands: bindCheckBudgets([{ argv: ["pnpm", "typecheck:affected"] }, { argv: ["pnpm", "vibe", "storybook-diff"] }]) }, {
        dir: value.worktree, verify: () => {}, select: () => ({ tasks: [{ taskId: "api#typecheck", package: "api" }] }),
        run: () => {
          seen.push(existsSync(output));
          value.write(generated.output, generated.body);
          return { exitCode: 0, logText: "synthetic check" };
        },
      });
      expect(report.validation.commands).toHaveLength(2);
      expect(stderr.mock.calls.map(([line]) => String(line)).join("")).toContain("which pnpm typecheck:affected created and the captured inputs do not hold");
    } finally { stderr.mockRestore(); }
    expect(seen).toEqual([false, false]);
    expect(existsSync(output)).toBe(false);
  });

  it.each(["build", "handoff"] as const)(
    "ISS-16249 AC-8 checks a missing generated import only when the command is selected for %s",
    (purpose) => {
      const value = setup();
      const generated = prismaInputFixture(value);
      const missing = join(value.worktree, generated.output);
      rmSync(dirname(missing), { recursive: true });
      const manifest = JSON.parse(readFileSync(join(value.worktree, "package.json"), "utf8"));
      manifest.scripts.vibe = "node --import tsx/esm scripts/generated-check.ts";
      value.write("package.json", JSON.stringify(manifest));
      value.write("scripts/generated-check.ts", "import './check-dependency';\n");
      value.write("scripts/check-dependency.ts", "export { canonicalGeneratedValue } from '../packages/database/generated/client';\n");
      value.git(["add", "package.json", "scripts/generated-check.ts", "scripts/check-dependency.ts"]);
      value.git(["commit", "-m", "Add the selected check's literal generated import"]);
      captureMain(value, purpose);
      const receipt = join(value.metadata, "vibe-main-sync.json");
      const previous = readFileSync(receipt, "utf8");
      const source = value.sourceTurn(purpose);
      try {
        const result = invokeSync(value, "inputs", source.context);
        if (purpose === "build") {
          expect(result.status, result.stdout).toBe(0);
          expect(result.json?.mainSync).toMatchObject({ generatedFiles: 0 });
        } else {
          expect(result.status, result.stdout).toBe(1);
          expect(result.json?.error).toContain(
            "Selected check pnpm vibe storybook-diff needs missing generated input packages/database/generated/client from shared-prisma.");
          expect(result.json?.error).toContain("Run pnpm --dir packages/database run db:generate");
          expect(readFileSync(receipt, "utf8")).toBe(previous);
        }
        expect(existsSync(missing)).toBe(false);
      } finally { source.finish(); }
    });

  it("ISS-16249 AC-2 names a changed generated file before replacing the receipt", () => {
    const value = setup();
    const generated = prismaInputFixture(value);
    generatedBiomeFixture(value);
    const capture = () => {
      const source = value.sourceTurn();
      try { return invokeSync(value, "inputs", source.context); } finally { source.finish(); }
    };
    const first = capture();
    expect(first.status, first.stdout).toBe(0);
    const receipt = join(value.metadata, "vibe-main-sync.json");
    const previous = readFileSync(receipt, "utf8");
    const output = join(value.worktree, generated.output);
    mutateOnSecondBiomeProbe(value, output, generated.body + "// changed during the final check");
    const second = capture();
    expect(second.json?.error).toContain(`Generated dependency bytes or complete output set changed: ${generated.output}.`);
    expect(readFileSync(receipt, "utf8")).toBe(previous);
  });

  it("ISS-16249 AC-8 respects tsx type erasure and an existing TSX target for a JS specifier", () => {
    const value = setup();
    prismaInputFixture(value);
    const manifest = JSON.parse(readFileSync(join(value.worktree, "package.json"), "utf8"));
    manifest.scripts.vibe = "node --import tsx/esm scripts/typed-check.ts";
    value.write("package.json", JSON.stringify(manifest));
    value.write("scripts/typed-check.ts", `import { Missing } from "../packages/database/generated/types";
import "../packages/database/generated/view.js";
export const marker: Missing | undefined = undefined;
`);
    value.write("scripts/plain-check.mjs", 'import "../packages/database/generated/absent.js";\n');
    value.write("packages/database/generated/view.tsx", "export {};\n");
    value.git(["add", "package.json", "scripts/typed-check.ts", "scripts/plain-check.mjs"]);
    value.git(["commit", "-m", "Add direct check entries"]);
    expect(() => verifySelectedGeneratedInputs(value.worktree, [{ argv: ["pnpm", "vibe"] }])).not.toThrow();
    expect(() => verifySelectedGeneratedInputs(value.worktree, [{ argv: ["node", "scripts/plain-check.mjs"] }]))
      .toThrow(/missing generated input packages\/database\/generated\/absent\.js from shared-prisma/);
  });

  it.each(["selected missing", "selected present", "unselected missing"] as const)(
    "ISS-16249 AC-8 Turbo producer planning handles %s in one dry run", (scenario) => {
      const value = setup();
      prismaInputFixture(value); // An unrelated retained producer already activates the recovery planning pass.
      value.write("apps/api/package.json", JSON.stringify({ name: "api", scripts: { typecheck: "next typegen && tsc --noEmit" } }));
      value.git(["add", "apps/api/package.json"]);
      value.git(["commit", "-m", "Declare the API typecheck's generator"]);
      const roots = ["apps/api/next-env.d.ts", "apps/api/.next/types"];
      if (scenario === "selected present") {
        value.write(roots[0]!, "export {};\n");
        value.write(roots[1]! + "/routes.d.ts", "export {};\n");
      }
      const name = scenario === "unselected missing" ? "unrelated" : "api";
      const pnpm = readFileSync(join(value.bin, "pnpm"), "utf8");
      value.write("../bin/pnpm", pnpm.replace(
        "{ taskId: 'app#' + (args[1] || args[0]), package: 'app' }",
        JSON.stringify({ taskId: `${name}#typecheck`, package: name, cache: { status: "HIT" } })));
      const path = process.env.PATH;
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      process.env.PATH = `${value.bin}:${path}`;
      try {
        const recipe = selectedRecoveryReserve(value.worktree, [{ argv: ["pnpm", "turbo", "typecheck"] }]);
        expect(recipe.owners).toEqual(scenario === "selected present" ? ["next-api"] : []);
        const warnings = stderr.mock.calls.map(([line]) => String(line)).join("");
        if (scenario === "selected missing") {
          for (const root of roots) {
            expect(warnings).toContain(`Warning: Selected check pnpm turbo typecheck needs missing generated input ${root} from next-api.`);
          }
          expect(warnings).toContain("Run pnpm --dir apps/api exec next typegen");
        } else expect(warnings).toBe("");
        const calls = value.calls().trim().split("\n").map(line => JSON.parse(line));
        expect(calls).toEqual([["turbo", "typecheck", "--dry=json"]]);
      } finally {
        stderr.mockRestore();
        process.env.PATH = path;
      }
    });

  it.each(["reorder", "reference", "other", "deleted", "selection"] as const)("ISS-16249 Fumadocs proof handles %s", (change) => {
    const value = setup();
    const { paths } = fumadocsInputFixture(value);
    const manifest = JSON.parse(readFileSync(join(value.worktree, "apps/web/package.json"), "utf8"));
    manifest.scripts = { typecheck: "fumadocs-mdx && tsc --noEmit" };
    value.write("apps/web/package.json", JSON.stringify(manifest));
    value.git(["add", "apps/web/package.json"]);
    value.git(["commit", "-m", "Select the declared generated-output writer"]);
    const browser = (keys: string[]) => docsIndexes(keys).browser;
    const server = (keys: string[]) => docsIndexes(keys).server;
    const originals = ["one.mdx", "two.mdx"];
    value.write(paths[0]!, browser(originals));
    value.write(paths[2]!, server(originals));
    const { producer, witness, captured } = leadInputs(value);
    const commands = bindCheckBudgets([{ argv: ["pnpm", "turbo", "typecheck"] }]);
    const request = { witness, mainSha: value.baseCommit, e2eLimitations: [], commands, expectedInputs: expectedInputs(captured, { paths: true }) };
    let checks = 0;
    const validate = () => exactTreeReport(request, {
      dir: value.worktree,
      verify: () => {},
      select: () => {
        if (change === "selection") value.write(paths[1]!, "export const selected = 1;\n");
        return { tasks: [{ taskId: "web#typecheck", package: "web" }] };
      },
      run: () => {
        checks += 1;
        const keys = ["two.mdx", "one.mdx"];
        const browserOutput = browser(keys);
        value.write(paths[0]!, change === "reference"
          ? browserOutput.replace("../content/docs/one.mdx", "../content/docs/three.mdx") : browserOutput);
        value.write(paths[2]!, server(keys));
        if (change === "other") value.write(paths[1]!, "export const changed = 1;\n");
        if (change === "deleted") rmSync(join(value.worktree, paths[0]!));
        return { exitCode: 0, logText: "synthetic typecheck" };
      },
    });
    if (change === "reorder") {
      expect(validate().validation.inputSha256).toBe(witness.inputSha256);
      expect(readFileSync(join(value.worktree, paths[0]!), "utf8")).toBe(browser(originals));
      expect(readFileSync(join(value.worktree, paths[2]!), "utf8")).toBe(server(originals));
    } else {
      let refusal = "";
      try { validate(); } catch (error) { refusal = String(error); }
      expect(refusal).toMatch(/does not reproduce the witness/);
      const named = { reference: `changed ${paths[0]}`, other: `changed ${paths[1]}`, deleted: `missing ${paths[0]}`, selection: `changed ${paths[1]}` };
      expect(refusal).toContain(`Changed producer ${producer.id} (apps/web/.source): ${named[change]}.`);
      expect(refusal).toContain(`Found ${change === "selection" ? "before" : "after"} pnpm turbo typecheck ran:`);
      if (change === "selection") {
        expect(checks).toBe(0);
      }
    }
  });

  it("ISS-16249 AC-1 leaves out a producer whose output root holds no file and keeps one that holds a link", () => {
    const value = setup();
    const generated = prismaInputFixture(value);
    const root = dirname(join(value.worktree, generated.output));
    rmSync(root, { recursive: true });
    mkdirSync(join(root, "nested"), { recursive: true });
    expect(presentProducers(value.worktree)).toEqual([]);
    const source = value.sourceTurn();
    try {
      const result = invokeSync(value, "inputs", source.context);
      expect(result.status, result.stdout).toBe(0);
      expect(result.json?.mainSync).toMatchObject({ generatedFiles: 0 });
      expect(() => committedInputs(value.worktree)).not.toThrow();
      symlinkSync("absent", join(root, "nested", "link"));
      expect(presentProducers(value.worktree).map(producer => producer.id)).toEqual(["shared-prisma"]);
      expect(() => committedInputs(value.worktree)).toThrow(/Unknown generated directory must be preserved/);
    } finally { source.finish(); }
  });

  it("ISS-16249 AC-2 AC-3 AC-4 keeps a docs index that a fresh generation only reorders and refuses other entries", () => {
    const value = setup();
    const { paths } = fumadocsInputFixture(value);
    const kept = docsIndexes(["one.mdx", "two.mdx"]);
    const fresh = docsIndexes(["two.mdx", "one.mdx"]);
    generateDocs(value, paths, fresh);
    const place = (index: typeof kept) => { value.write(paths[0]!, index.browser); value.write(paths[2]!, index.server); };
    place(kept);
    const source = value.sourceTurn();
    try {
      const result = invokeSync(value, "inputs", source.context);
      expect(result.status, result.stdout).toBe(0);
      expect(readFileSync(join(value.worktree, paths[0]!), "utf8")).toBe(kept.browser);
      expect(readFileSync(join(value.worktree, paths[2]!), "utf8")).toBe(kept.server);
      const captured = committedInputs(value.worktree);
      place(fresh);
      expect(committedInputs(value.worktree)).toEqual(captured);
      for (const keys of [["one.mdx"], ["one.mdx", "two.mdx", "three.mdx"]]) {
        place({ ...kept, browser: docsIndexes(keys).browser });
        expect(() => committedInputs(value.worktree)).toThrow(`output set changed: ${paths[0]}.`);
      }
      place({ ...kept, server: kept.server.replace("../content/docs/two.mdx", "../content/docs/three.mdx") });
      expect(() => committedInputs(value.worktree)).toThrow(`output set changed: ${paths[2]}.`);
    } finally { source.finish(); }
  });

  it.each(["reordered", "changed"] as const)("ISS-16249 AC-2 AC-4 cloud preparation regenerates a %s docs index", (change) => {
    const value = setup();
    const { paths } = fumadocsInputFixture(value);
    const generated = docsIndexes(["two.mdx", "one.mdx"]);
    generateDocs(value, paths, generated);
    const lead = docsIndexes(["one.mdx", change === "reordered" ? "two.mdx" : "three.mdx"]);
    value.write(paths[0]!, lead.browser);
    value.write(paths[2]!, lead.server);
    const { producer, witness, captured } = leadInputs(value);
    const recipe = { commands: bindCheckBudgets([{ argv: ["pnpm", "vibe"] }]), e2eLimitations: [] };
    const request = { ...recipe, mainSha: value.baseCommit, witness: { ...witness, recipeSha256: recipeIdentity(recipe) },
      recipeReserves: {}, pristineProducers: [producer.id], expectedInputs: expectedInputs(captured) };
    // A cloud checkout starts without generated outputs.
    rmSync(join(value.worktree, "apps/web/.source"), { recursive: true });
    vi.stubEnv("PATH", `${value.bin}:${process.env.PATH}`);
    try { prepareExactTreeCloudInputs(request, value.worktree); } finally { vi.unstubAllEnvs(); }
    expect(readFileSync(join(value.worktree, paths[0]!), "utf8")).toBe(generated.browser);
    const run = vi.fn(() => ({ exitCode: 0, logText: "checked" }));
    const report = () => exactTreeReport(request, { dir: value.worktree, verify: () => {}, run });
    if (change === "reordered") {
      expect(report().validation.inputSha256).toBe(witness.inputSha256);
      expect(run).toHaveBeenCalledTimes(1);
    } else {
      expect(report).toThrow(`Found before any check ran: Changed producer ${producer.id} (apps/web/.source): outputs differ, 4 files here and 4 expected.`);
      expect(run).not.toHaveBeenCalled();
    }
  });

  it("ISS-16226 AC-110 AC-111 cloud preparation runs the app's own Desktop client script, and a refusal names a missing file", () => {
    const value = setup();
    const generated = desktopPrismaInputFixture(value);
    const { producer, witness, captured } = leadInputs(value);
    expect(captured.files.map(file => file.path)).toContain(generated.fingerprint);
    const recipe = { commands: bindCheckBudgets([{ argv: ["pnpm", "vibe"] }]), e2eLimitations: [] };
    const request = { ...recipe, mainSha: value.baseCommit, witness: { ...witness, recipeSha256: recipeIdentity(recipe) },
      recipeReserves: {}, pristineProducers: [producer.id], expectedInputs: expectedInputs(captured, { paths: true }) };
    // A cloud checkout starts without generated outputs.
    rmSync(join(value.worktree, producer.roots[0]!), { recursive: true });
    vi.stubEnv("PATH", `${value.bin}:${process.env.PATH}`);
    try { prepareExactTreeCloudInputs(request, value.worktree); } finally { vi.unstubAllEnvs(); }
    const run = vi.fn(() => ({ exitCode: 0, logText: "checked" }));
    const report = () => exactTreeReport(request, { dir: value.worktree, verify: () => {}, run });
    expect(report().validation.inputSha256).toBe(witness.inputSha256);
    expect(run).toHaveBeenCalledTimes(1);
    rmSync(join(value.worktree, generated.fingerprint));
    expect(report).toThrow(`Changed producer ${producer.id} (${producer.roots[0]}): missing ${generated.fingerprint}.`);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("verifies canonical generated dependencies against a pristine committed producer before capture", () => {
    const value = setup();
    const generated = prismaInputFixture(value);
    const source = value.sourceTurn();
    try {
      const result = invokeSync(value, "inputs", source.context);
      expect(result.status, result.stdout).toBe(0);
      expect(result.json?.mainSync).toMatchObject({ status: "DONE", generatedFiles: 1 });
      expect(readFileSync(join(value.worktree, generated.output), "utf8")).toBe(generated.body);
      expect(existsSync(join(value.metadata, "FETCH_HEAD"))).toBe(false);
    } finally { source.finish(); }
  }, 30000);

  it("reuses a stored origin for unchanged committed inputs and regenerates once its generated bytes change", () => {
    // ISS-12305: every readiness rerun rebuilt the pristine checkout even when HEAD, tree and inputs were unchanged.
    const value = setup();
    const generated = prismaInputFixture(value);
    const origins = () => readdirSync(value.metadata).filter((name) => /^vibe-input-origin-.*\.json$/.test(name));
    const ready = () => {
      const source = value.sourceTurn();
      try { return invokeSync(value, "inputs", source.context); } finally { source.finish(); }
    };
    const first = ready();
    expect(first.status, first.stdout).toBe(0);
    expect(origins()).toHaveLength(1);
    const second = ready();
    expect(second.status, second.stdout).toBe(0);
    expect(origins()).toHaveLength(1);
    expect(second.json?.mainSync).toMatchObject({ inputSha256: (first.json?.mainSync as { inputSha256: string }).inputSha256 });
    value.write(generated.output, "export const canonicalGeneratedValue = 2;\n");
    const changed = ready();
    expect(changed.status, changed.stdout).toBe(1);
    expect(String(changed.json?.error)).toMatch(/Generated input differs from canonical committed production: shared-prisma/);
    expect(origins()).toHaveLength(2);
  }, 60000);

  it("matches a pristine install at another checkout path when only the package's own launcher shims embed that path", () => {
    const value = setup();
    const installed = producerShimInputFixture(value);
    expect(readFileSync(join(value.worktree, installed.shim), "utf8")).toContain(value.worktree);
    const source = value.sourceTurn();
    try {
      const result = invokeSync(value, "inputs", source.context);
      expect(result.status, result.stdout).toBe(0);
      const state = JSON.parse(readFileSync(join(value.metadata, "vibe-main-sync.json"), "utf8"));
      const names = JSON.parse(gunzipSync(Buffer.from(state.inputs.packages[0].names, "base64")).toString("utf8"));
      expect(names).toEqual(["build/index.js", "index.js", "package.json"]);
    } finally { source.finish(); }
    const publisher = value.start("redeploy");
    try {
      const prepared = invokeSync(value, "prepare", publisher.context);
      expect(prepared.status, prepared.stdout).toBe(0);
    } finally { publisher.finish(); }
  }, 30000);

  it.each(["content", "nested-module"] as const)("still refuses a selected producer whose real %s differs from the pristine install", (failure) => {
    const value = setup();
    const installed = producerShimInputFixture(value);
    if (failure === "content") value.write(installed.content, "module.exports = { poisoned: true };\n");
    else value.write("node_modules/prisma/node_modules/unexpected/index.js", "module.exports = {};\n");
    const source = value.sourceTurn();
    try {
      const result = invokeSync(value, "inputs", source.context);
      expect(result.status, result.stdout).toBe(1);
      expect(String(result.json?.error)).toMatch(failure === "content" ? /differs from the pristine locked owner: shared-prisma/ : /unknown directory/);
      expect(existsSync(join(value.metadata, "vibe-main-sync.json"))).toBe(false);
    } finally { source.finish(); }
  }, 30000);

  it("captures a large remote inventory with Next types within the unchanged receipt and log bounds", () => {
    const value = setup();
    const prisma = largeProducerInputFixture(value);
    const bootstrap = ".closedloop-ai/loops-setup.sh";
    const prismaBootstrap = readFileSync(join(value.worktree, bootstrap), "utf8");
    const next = nextInputFixture(value);
    value.write(bootstrap, prismaBootstrap + readFileSync(join(value.worktree, bootstrap), "utf8"));
    value.git(["add", "-f", bootstrap]);
    value.git(["commit", "-m", "Bootstrap both fixture producers"]);
    const publisher = value.start("redeploy", "handoff");
    try {
      const prepared = invokeSync(value, "prepare", publisher.context);
      expect(prepared.status, prepared.stdout).toBe(0);
    } finally { publisher.finish(); }

    const proof = join(value.base, "remote-next");
    value.git(["worktree", "add", "--detach", proof, "HEAD"]);
    const proofMetadata = value.git(["-C", proof, "rev-parse", "--absolute-git-dir"]);
    writeFileSync(join(proofMetadata, "vibe-session.json"), JSON.stringify({ ...value.record, worktree: proof, branch: "HEAD" }));
    const source = value.sourceTurn("handoff");
    const path = process.env.PATH;
    process.env.PATH = `${value.bin}:${path ?? ""}`;
    try {
      const producers = inspectInputInventory(value.worktree).producers;
      let report: ReturnType<typeof pristineInputReport> | undefined;
      expect(() => prepareMainSyncInputs({ context: source.context }, request => {
        report = pristineInputReport(proof, request);
        const altered = structuredClone(report);
        altered.rows[0]!.owner[0]!.sha256 = "0".repeat(64);
        return altered;
      })).toThrow(/differs from the pristine locked owner/);
      if (!report) throw new Error("Missing remote Next measurement");
      expect(Buffer.byteLength(JSON.stringify(report))).toBeGreaterThan(1024 * 1024);
      const { timing, ...measurement } = boundPristineReport(report, report.source, producers);
      const ready = prepareMainSyncInputs({ context: source.context }, () => report);
      expect(ready.validationWitness).toBeDefined();
      expect(ready.generatedFiles).toBe(next.files.length + 1);
      const receipt = readFileSync(join(value.metadata, "vibe-main-sync.json"));
      expect(receipt.byteLength).toBeLessThanOrEqual(1024 * 1024);
      const state = JSON.parse(receipt.toString("utf8"));
      expect(state.inputs.packages).toEqual(expect.arrayContaining([expect.objectContaining({ name: "prisma", files: 8533 })]));
      expect(state.inputs.files.map((file: { path: string }) => file.path).sort()).toEqual([...next.files, prisma.output].sort());
      const log = join(value.metadata, state.inputs.producers[0].log);
      const body = readFileSync(log);
      expect(body.byteLength).toBeLessThanOrEqual(1024 * 1024);
      expect(JSON.parse(body.toString("utf8")).remoteMeasurement).toEqual({
        sha256: digest(JSON.stringify(measurement)), source: measurement.source, producers: measurement.producers,
      });
      expect(JSON.parse(body.toString("utf8")).timing).toEqual(timing);
      expect(timing).toEqual({ worktree: expect.any(Number), bootstrap: expect.any(Number),
        producers: producers.map(producer => ({ id: producer.id, seconds: expect.any(Number) })) });
      expect(committedInputs(value.worktree).inputSha256).toBe(ready.inputSha256);
      writeFileSync(log, Buffer.concat([body, Buffer.from("\n")]));
      expect(() => committedInputs(value.worktree)).toThrow("Actual generated-origin execution evidence changed");
      writeFileSync(log, Buffer.alloc(1024 * 1024 + 1));
      expect(() => committedInputs(value.worktree)).toThrow(
        "Generated-origin execution log size 1048577 bytes exceeds the limit of 1048576 bytes");
    } finally {
      if (path === undefined) delete process.env.PATH;
      else process.env.PATH = path;
      source.finish();
      value.git(["worktree", "remove", proof]);
    }
  }, 60000);

  it("deduplicates the resolved canonical Next package while independently binding both app refs and complete output sets", () => {
    const value = setup();
    const next = nextInputFixture(value);
    const source = value.sourceTurn();
    try {
      const result = invokeSync(value, "inputs", source.context);
      expect(result.status, result.stdout).toBe(0);
      const state = JSON.parse(readFileSync(join(value.metadata, "vibe-main-sync.json"), "utf8"));
      expect(state.inputs.packages).toHaveLength(1);
      expect(state.inputs.producers).toHaveLength(2);
      expect(state.inputs.producers.map((producer: { ownerPath: string }) => producer.ownerPath)).toEqual(["node_modules/next", "node_modules/next"]);
      expect(state.inputs.files.map((file: { path: string }) => file.path).sort()).toEqual(next.files.sort());
    } finally { source.finish(); }
    const publisher = value.start("redeploy");
    try { expect(invokeSync(value, "prepare", publisher.context).status).toBe(0); } finally { publisher.finish(); }
  }, 30000);

  it.each([{ source: "pnpm catalog", catalog: true }, { source: "installed package", catalog: false }])(
    "resolves a changed Next version from the target repository $source", ({ catalog }) => {
      const value = setup();
      nextInputFixture(value, { version: "16.4.1", catalog });
      const source = value.sourceTurn();
      try {
        const result = invokeSync(value, "inputs", source.context);
        expect(result.status, result.stdout).toBe(0);
        const state = JSON.parse(readFileSync(join(value.metadata, "vibe-main-sync.json"), "utf8"));
        expect(state.inputs.packages).toHaveLength(1);
        expect(state.inputs.packages[0].version).toBe("16.4.1");
      } finally { source.finish(); }
    }, 30000);

  it("refuses an oversized fresh capture before atomic save and retains the exact prior receipt and feature tree", () => {
    const value = setup();
    finalMerge(value);
    const first = value.start("redeploy");
    try { expect(invokeSync(value, "prepare", first.context).status).toBe(0); } finally { first.finish(); }
    const file = join(value.metadata, "vibe-main-sync.json");
    const before = readFileSync(file);
    const head = value.git(["rev-parse", "HEAD"]);
    value.git(["checkout", "main"]);
    const prefix = `upstream/${"a".repeat(120)}/${"b".repeat(120)}`;
    for (let index = 0; index < 4500; index++) value.write(`${prefix}/imported-${String(index).padStart(5, "0")}.ts`, "export {};\n");
    value.git(["add", "upstream"]); value.git(["commit", "-qm", "Synthetic oversized captured import inventory"]);
    value.git(["push", "origin", "main"]); value.git(["checkout", "vibe/test"]);
    const publisher = value.start("redeploy");
    try {
      const result = invokeSync(value, "prepare", publisher.context);
      expect(result.status, result.stdout).toBe(1);
      expect(String(result.json?.error)).toMatch(/private byte bound/);
      expect(readFileSync(file)).toEqual(before);
      expect(value.git(["rev-parse", "HEAD"])).toBe(head);
      expect(existsSync(join(value.metadata, "MERGE_HEAD"))).toBe(false);
      expect(existsSync(join(value.metadata, "request.json"))).toBe(false);
    } finally { publisher.finish(); }
  }, 60000);

  it.each(["duplicate-ref", "missing-ref", "wrong-directory", "digest", "base64", "bomb", "path", "duplicate-name", "count", "extra", "mode", "link"] as const)(
    "blocks compact owner %s tamper at the production consumer before fetch", (failure) => {
    const value = setup();
    prismaInputFixture(value);
    const source = value.sourceTurn();
    try { expect(invokeSync(value, "inputs", source.context).status).toBe(0); } finally { source.finish(); }
    const file = join(value.metadata, "vibe-main-sync.json");
    const state = JSON.parse(readFileSync(file, "utf8"));
    const owner = state.inputs.packages[0];
    if (failure === "duplicate-ref") state.inputs.packages.push({ ...owner });
    if (failure === "missing-ref") state.inputs.packages = [];
    if (failure === "wrong-directory") { owner.path = "node_modules/different"; state.inputs.producers[0].ownerPath = owner.path; }
    if (failure === "digest") owner.sha256 = "0".repeat(64);
    if (failure === "base64") owner.names = "not canonical base64";
    if (failure === "bomb") owner.names = gzipSync(Buffer.alloc(2 * 1024 * 1024 + 1, 32)).toString("base64");
    if (failure === "path") owner.names = gzipSync(Buffer.from('["../auth-state.json"]')).toString("base64");
    if (failure === "duplicate-name") {
      const names = JSON.parse(gunzipSync(Buffer.from(owner.names, "base64")).toString("utf8"));
      names.push(names[0]); owner.names = gzipSync(Buffer.from(JSON.stringify(names))).toString("base64"); owner.files = names.length;
    }
    if (failure === "count") owner.files += 1;
    if (failure === "extra") value.write("node_modules/prisma/unknown-auth-state.json", "never open an unknown extra body\n");
    if (failure === "mode") chmodSync(join(value.worktree, "node_modules/prisma/index.js"), 0o755);
    if (failure === "link") { rmSync(join(value.worktree, "node_modules/prisma/index.js")); symlinkSync(value.worktree, join(value.worktree, "node_modules/prisma/index.js")); }
    if (!["base64", "bomb", "path", "duplicate-name", "count"].includes(failure)) {
      state.inputs.inputSha256 = originIdentity(state.inputs.trackedInputSha256, state.inputs.files, state.inputs.packages);
    }
    writeFileSync(file, JSON.stringify(state));
    const before = readFileSync(file);
    // Only a branch behind main is scanned at preparation (ISS-14689 AC1).
    advanceMain(value);
    const publisher = value.start("redeploy");
    try {
      const result = invokeSync(value, "prepare", publisher.context);
      expect(result.status, result.stdout).toBe(1);
      expect(existsSync(join(value.metadata, "FETCH_HEAD"))).toBe(false);
      expect(readFileSync(file)).toEqual(before);
      expect(existsSync(join(value.metadata, "request.json"))).toBe(false);
    } finally { publisher.finish(); }
  }, 30000);

  it.each(["edited", "extra", "untracked-input", "symlink"] as const)(
    "rejects %s generated input before validation and preserves the retained feature artifacts", (failure) => {
    const value = setup();
    const generated = prismaInputFixture(value);
    if (failure === "edited") value.write(generated.output, "throw new Error('poisoned cached output');\n");
    if (failure === "extra") value.write("packages/database/generated/unknown.ts", "export const poison = true;\n");
    if (failure === "untracked-input") value.write("packages/database/prisma/uncommitted.prisma", "// uncommitted collector input\n");
    if (failure === "symlink") symlinkSync(value.worktree, join(value.worktree, "packages/database/generated/alias"));
    const before = readFileSync(join(value.worktree, generated.output));
    const source = value.sourceTurn();
    try {
      const result = invokeSync(value, "inputs", source.context);
      expect(result.status, result.stdout).toBe(1);
      expect(result.json?.status).toBe("NEEDS_CHANGE");
      expect(readFileSync(join(value.worktree, generated.output))).toEqual(before);
      expect(existsSync(join(value.metadata, "vibe-main-sync.json"))).toBe(false);
      expect(existsSync(join(value.metadata, "FETCH_HEAD"))).toBe(false);
    } finally { source.finish(); }
  }, 30000);

  it("consumes verified complete origin through prepare, source validation and exact publication", () => {
    const value = setup();
    prismaInputFixture(value);
    const source = value.sourceTurn();
    try { expect(invokeSync(value, "inputs", source.context).status).toBe(0); } finally { source.finish(); }
    expect(validateFixture(value).status).toBe(0);
    const publish = value.start("redeploy");
    try {
      const pushed = invokeSync(value, "push", publish.context);
      expect(pushed.status, pushed.stdout).toBe(0);
      expect(invokeSync(value, "request", publish.context).status).toBe(0);
      expect(existsSync(join(value.metadata, "request.json"))).toBe(true);
    } finally { publish.finish(); }
  }, 30000);

  it.each(["generated-byte", "extra-output", "untracked-collector", "producer-version", "producer-module", "source-owner", "execution-log"] as const)(
    "rejects %s origin drift at the actual prepare consumer before fetch or request", (failure) => {
    const value = setup();
    const generated = prismaInputFixture(value);
    const source = value.sourceTurn();
    try { expect(invokeSync(value, "inputs", source.context).status).toBe(0); } finally { source.finish(); }
    const stateFile = join(value.metadata, "vibe-main-sync.json");
    const state = JSON.parse(readFileSync(stateFile, "utf8"));
    if (failure === "generated-byte") value.write(generated.output, "throw new Error('after-origin poison');\n");
    if (failure === "extra-output") value.write("packages/database/generated/later.ts", "export const extra = 1;\n");
    if (failure === "untracked-collector") value.write("packages/database/prisma/later.prisma", "// later collector input\n");
    if (failure === "producer-version") value.write("node_modules/prisma/package.json", JSON.stringify({ name: "prisma", version: "7.11.0" }));
    if (failure === "producer-module") value.write("node_modules/prisma/index.js", "throw new Error('changed installed owner');\n");
    if (failure === "source-owner") {
      state.inputs.source.workerId = "different-source";
      writeFileSync(stateFile, JSON.stringify(state));
    }
    if (failure === "execution-log") writeFileSync(resolve(value.metadata, state.inputs.producers[0].log), "unverified execution\n");
    const retained = readFileSync(join(value.worktree, generated.output));
    // Only a branch behind main is scanned at preparation (ISS-14689 AC1).
    advanceMain(value);
    const prepare = value.start("redeploy");
    try {
      const result = invokeSync(value, "prepare", prepare.context);
      expect(result.status, result.stdout).toBe(1);
      expect(result.json?.status).toBe("NEEDS_CHANGE");
      expect(existsSync(join(value.metadata, "FETCH_HEAD"))).toBe(false);
      expect(existsSync(join(value.metadata, "request.json"))).toBe(false);
      expect(readFileSync(join(value.worktree, generated.output))).toEqual(retained);
    } finally { prepare.finish(); }
  }, 30000);

  it("uses the trusted complete Fumadocs write before admitting warm noncanonical output bodies", () => {
    const value = setup();
    const generated = fumadocsInputFixture(value);
    value.write(generated.paths[0]!, "throw new Error('warm output must be replaced before consumption');\n");
    const source = value.sourceTurn();
    try {
      const result = invokeSync(value, "inputs", source.context);
      expect(result.status, result.stdout).toBe(0);
      expect(result.json?.mainSync).toMatchObject({ generatedFiles: 4 });
      for (const path of generated.paths) expect(readFileSync(join(value.worktree, path), "utf8")).toBe(generated.body);
    } finally { source.finish(); }
  }, 30000);

  it("rejects an unknown later producer output before any feature full-write owner runs", () => {
    const value = setup();
    const generated = fumadocsInputFixture(value);
    value.write(".gitignore", `${readFileSync(join(value.worktree, ".gitignore"), "utf8")}\napps/desktop/src/shared/build-info.ts/\n`);
    const owner = buildInfoInputFixture(value);
    value.write(".closedloop-ai/loops-setup.sh", "#!/bin/sh\nset -eu\npnpm --dir apps/web exec fumadocs-mdx\n");
    value.git(["add", "."]); value.git(["commit", "-m", "Synthetic second canonical producer"]);
    rmSync(join(value.worktree, owner.output));
    value.write(`${owner.output}/unknown.ts`, "throw new Error('unknown output');\n");
    const warm = "throw new Error('must be preserved until every output set is known');\n";
    value.write(generated.paths[0]!, warm);
    const source = value.sourceTurn();
    try {
      const result = invokeSync(value, "inputs", source.context);
      expect(result.status, result.stdout).toBe(1);
      expect(String(result.json?.error)).toMatch(/unknown generated/i);
      expect(readFileSync(join(value.worktree, generated.paths[0]!), "utf8")).toBe(warm);
      expect(existsSync(join(value.metadata, "vibe-main-sync.json"))).toBe(false);
    } finally { source.finish(); }
  }, 30000);

  it("reuses the actual import-safe current-context build-info renderer without requiring a generated scratch body", () => {
    const value = setup();
    const generated = buildInfoInputFixture(value);
    const source = value.sourceTurn();
    try {
      const result = invokeSync(value, "inputs", source.context);
      expect(result.status, result.stdout).toBe(0);
      expect(result.json?.mainSync).toMatchObject({ generatedFiles: 1 });
      expect(readFileSync(join(value.worktree, generated.output), "utf8")).toBe(generated.body);
      // ISS-13321: a build-info left from an earlier merge is rewritten with the repository's own renderer, not refused.
      const stale = generated.body.replace(value.git(["rev-parse", "HEAD"]), "0".repeat(40));
      expect(stale).not.toBe(generated.body);
      value.write(generated.output, stale);
      const rewritten = invokeSync(value, "inputs", source.context);
      expect(rewritten.status, rewritten.stdout).toBe(0);
      expect(readFileSync(join(value.worktree, generated.output), "utf8")).toBe(generated.derive());
    } finally { source.finish(); }
  }, 30000);

  it.each(["migrations", "auth"] as const)("executes the actual import-safe %s pure API and binds its complete body", (kind) => {
    const value = setup();
    const generated = pureInputFixture(value, kind);
    const source = value.sourceTurn();
    try {
      const result = invokeSync(value, "inputs", source.context);
      expect(result.status, result.stdout).toBe(0);
      expect(readFileSync(join(value.worktree, generated.output), "utf8")).toBe(generated.body);
      expect(existsSync(join(value.metadata, "FETCH_HEAD"))).toBe(false);
    } finally { source.finish(); }
  }, 30000);

  it("runs the actual docs producer against committed content without a Fumadocs prerequisite", () => {
    const value = setup();
    const generated = docsInputFixture(value);
    const source = value.sourceTurn();
    try {
      const result = invokeSync(value, "inputs", source.context);
      expect(result.status, result.stdout).toBe(0);
      expect(readFileSync(join(value.worktree, generated.output), "utf8")).toBe(generated.body);
      expect(existsSync(join(value.worktree, "apps/web/.source"))).toBe(false);
      // ISS-13321: a docs bundle manifest left from an earlier merge is rewritten by the repository's own producer.
      value.write(generated.output, "export const stale = true;\n");
      const rewritten = invokeSync(value, "inputs", source.context);
      expect(rewritten.status, rewritten.stdout).toBe(0);
      expect(readFileSync(join(value.worktree, generated.output), "utf8")).toBe(generated.body);
    } finally { source.finish(); }
  }, 30000);

  it("verifies locked support through its literal without importing the throwing installer", () => {
    const value = setup();
    const generated = huskyInputFixture(value);
    const source = value.sourceTurn();
    try {
      const result = invokeSync(value, "inputs", source.context);
      expect(result.status, result.stdout).toBe(0);
      expect(readFileSync(join(value.worktree, generated.output), "utf8")).toBe(generated.body);
    } finally { source.finish(); }
  }, 30000);

  it.each([false, true])("compares Desktop client bytes separately from its current fingerprint (poison=%s)", (poison) => {
    const value = setup();
    const generated = desktopPrismaInputFixture(value);
    if (poison) value.write(generated.output, "throw new Error('poisoned client with current marker');\n");
    const before = readFileSync(join(value.worktree, generated.output));
    const source = value.sourceTurn();
    try {
      const result = invokeSync(value, "inputs", source.context);
      expect(result.status, result.stdout).toBe(poison ? 1 : 0);
      expect(readFileSync(join(value.worktree, generated.output))).toEqual(before);
      expect(readFileSync(join(value.worktree, generated.fingerprint), "utf8")).toBe("current input fingerprint");
      if (poison) expect(existsSync(join(value.metadata, "vibe-main-sync.json"))).toBe(false);
    } finally { source.finish(); }
  }, 30000);

  it("rejects tracked Next config rewriting in pristine generation before consuming any feature output", () => {
    const value = setup();
    nextInputFixture(value);
    const before = readFileSync(join(value.worktree, "apps/api/next-env.d.ts"));
    const pnpm = readFileSync(join(value.bin, "pnpm"), "utf8");
    value.write("../bin/pnpm", pnpm.replace("const run=require('node:child_process').spawnSync(process.execPath,['scripts/fixture-next.cjs'", "fs.writeFileSync(path.join(process.cwd(),'apps/api/tsconfig.json'),'{}\\n');const run=require('node:child_process').spawnSync(process.execPath,['scripts/fixture-next.cjs'"));
    const source = value.sourceTurn();
    try {
      const result = invokeSync(value, "inputs", source.context);
      expect(result.status, result.stdout).toBe(1);
      expect(String(result.json?.error)).toMatch(/tracked|committed validation inputs/i);
      expect(readFileSync(join(value.worktree, "apps/api/next-env.d.ts"))).toEqual(before);
      expect(existsSync(join(value.metadata, "vibe-main-sync.json"))).toBe(false);
      expect(readFileSync(join(value.worktree, "apps/api/tsconfig.json"), "utf8")).toContain("include");
    } finally { source.finish(); }
  }, 30000);

  it.each(["direct", "affected"] as const)("re-verifies %s selected full-write output and restarts checks before certifying the new immutable input", (kind) => {
    const value = setup();
    const generated = fumadocsInputFixture(value);
    value.write("apps/web/package.json", JSON.stringify({ name: "web", dependencies: { "fumadocs-mdx": "14.3.1" },
      scripts: { typecheck: "fumadocs-mdx && tsc --noEmit" } }));
    value.git(["add", "apps/web/package.json"]); value.git(["commit", "-m", "Synthetic selected full-write typecheck"]);
    const pnpm = readFileSync(join(value.bin, "pnpm"), "utf8").replace("package: 'app'", "package: 'web'");
    value.write("../bin/pnpm", pnpm.replace("const command = args[0];", `
if(${kind === "direct" ? "args[0]==='turbo'&&args[1]==='typecheck'" : "args[0]==='typecheck:affected'"}&&!args.includes('--dry=json')&&!fs.existsSync(path.join(process.cwd(),'.git','fixture-generated-once'))) {
  fs.writeFileSync(path.join(process.cwd(),'.git','fixture-generated-once'),'one canonical selected change');
  fs.writeFileSync(${JSON.stringify(generated.paths[0])},'export const checkProducedDocs = true;\\n');
}
const command = args[0];`));
    const source = value.sourceTurn();
    try { expect(invokeSync(value, "inputs", source.context).status).toBe(0); } finally { source.finish(); }
    // The pinned Turbo matrix and source gates run only at handoff since build deploys run the commit-hook checks alone.
    const result = validateFixture(value, "handoff");
    expect(result.status, result.stdout).toBe(0);
    for (const path of generated.paths) expect(readFileSync(join(value.worktree, path), "utf8")).toBe(generated.body);
    const calls = value.calls().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
    expect(calls.filter((args) => args[0] === "check:source-gates")).toHaveLength(2);
  }, 60000);
  it.each(["selected", "unselected", "second-drift"] as const)("handles %s Next recovery without invoking an unselected Fuma feature writer", (kind) => {
    const value = setup();
    const docs = fumadocsInputFixture(value);
    nextInputFixture(value);
    if (kind === "second-drift") value.write("apps/web/package.json", JSON.stringify({ name: "web", dependencies: { "fumadocs-mdx": "14.3.1" }, scripts: { typecheck: "fumadocs-mdx && tsc --noEmit" } }));
    value.write("apps/api/package.json", JSON.stringify({ name: "api", dependencies: { next: "16.3.6" }, scripts: { typecheck: "next typegen && tsc --noEmit" } }));
    value.write(".closedloop-ai/loops-setup.sh", "#!/bin/sh\nset -eu\nnode scripts/fixture-next.cjs setup\npnpm --dir apps/web exec fumadocs-mdx\n");
    value.git(["add", "apps/api/package.json", "apps/web/package.json"]); value.git(["add", "-f", ".closedloop-ai/loops-setup.sh"]);
    value.git(["commit", "-m", "Synthetic two-owner recovery"]);
    let pnpm = readFileSync(join(value.bin, "pnpm"), "utf8").replace("package: 'app'", `package: '${kind === "unselected" ? "web" : "api"}'`);
    if (kind === "second-drift") pnpm = pnpm.replace("if (args.includes('--dry=json')) {", "if(args.includes('--dry=json')) {process.stdout.write(JSON.stringify({tasks:[{taskId:'api#typecheck',package:'api'},{taskId:'web#typecheck',package:'web'}]}));process.exit(0);}\nif (args.includes('--dry=json')) {");
    const marker = join(value.bin, "next-variant");
    value.write("../bin/pnpm", pnpm.replace("['scripts/fixture-next.cjs',args[1].split('/')[1]],{cwd:process.cwd(),encoding:'utf8'});",
      `['scripts/fixture-next.cjs',args[1].split('/')[1]],{cwd:process.cwd(),encoding:'utf8'});if(args[1]==='apps/api'&&fs.existsSync(${JSON.stringify(marker)}))fs.writeFileSync('apps/api/next-env.d.ts','export const selectedVariant = true;\\n');`)
      .replace("const command = args[0];", `
if(args[0]==='typecheck:affected'&&!fs.existsSync(${JSON.stringify(marker)})) {
 fs.writeFileSync(${JSON.stringify(marker)},'new canonical variant');fs.writeFileSync('apps/api/next-env.d.ts','export const selectedVariant = true;\\n');
}
${kind === "second-drift" ? `else if(args[0]==='typecheck:affected')fs.writeFileSync(${JSON.stringify(docs.paths[0])},'export const distinctSecondDrift = true;\\n');` : ""}
const command = args[0];`));
    const source = value.sourceTurn();
    try { expect(invokeSync(value, "inputs", source.context).status).toBe(0); } finally { source.finish(); }
    const stateFile = join(value.metadata, "vibe-main-sync.json");
    const state = JSON.parse(readFileSync(stateFile, "utf8"));
    const before = state.inputs;
    if (kind === "selected") {
      const owner = before.packages.find((item: { name: string }) => item.name === "next");
      const alternative = gzipSync(gunzipSync(Buffer.from(owner.names, "base64")), { level: 0 }).toString("base64");
      expect(alternative).not.toBe(owner.names);
      owner.names = alternative;
      writeFileSync(stateFile, JSON.stringify(state));
    }
    const baseline = value.calls().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
    const publisher = value.start("redeploy");
    try { expect(invokeSync(value, "prepare", publisher.context).status).toBe(0); } finally { publisher.finish(); }
    const validation = value.sourceTurn();
    try {
      const result = invokeSync(value, "validate", validation.context);
      expect(result.status, result.stdout).toBe(kind === "selected" ? 0 : 1);
      if (kind !== "selected") expect(result.json?.status).toBe("NEEDS_CHANGE");
    } finally { validation.finish(); }
    const after = JSON.parse(readFileSync(join(value.metadata, "vibe-main-sync.json"), "utf8")).inputs;
    const receipt = JSON.parse(readFileSync(join(value.metadata, "vibe-main-sync.json"), "utf8"));
    if (kind !== "selected") expect(receipt.validation).toBeUndefined();
    expect(receipt.pushedHead).toBeUndefined();
    expect(after.producers.find((item: { id: string }) => item.id === "fumadocs")).toEqual(before.producers.find((item: { id: string }) => item.id === "fumadocs"));
    const calls = value.calls().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
    const fuma = (args: string[]) => args.join(" ") === "--dir apps/web exec fumadocs-mdx";
    expect(calls.filter(fuma)).toHaveLength(baseline.filter(fuma).length);
    for (const path of docs.paths) expect(readFileSync(join(value.worktree, path), "utf8")).toBe(kind === "second-drift" && path === docs.paths[0]
      ? "export const distinctSecondDrift = true;\n" : docs.body);
  }, 60000);

  it("stores the selected one-recovery lifecycle reserve in the canonical post-merge recipe", () => {
    const value = setup();
    fumadocsInputFixture(value);
    value.write("apps/web/package.json", JSON.stringify({ name: "web", dependencies: { "fumadocs-mdx": "14.3.1" }, scripts: { typecheck: "fumadocs-mdx && tsc --noEmit" } }));
    value.git(["add", "apps/web/package.json"]); value.git(["commit", "-m", "Synthetic recovery budget owner"]);
    value.write("../bin/pnpm", readFileSync(join(value.bin, "pnpm"), "utf8").replace("package: 'app'", "package: 'web'"));
    let source = value.sourceTurn();
    try { expect(invokeSync(value, "inputs", source.context).status).toBe(0); } finally { source.finish(); }
    const publisher = value.start("redeploy");
    try { expect(invokeSync(value, "prepare", publisher.context).status).toBe(0); } finally { publisher.finish(); }
    source = value.sourceTurn();
    try {
      const result = invokeSync(value, "inputs", source.context);
      expect(result.status, result.stdout).toBe(0);
      const state = JSON.parse(readFileSync(join(value.metadata, "vibe-main-sync.json"), "utf8"));
      expect(state.previous.recipe.recovery).toEqual({ owners: ["fumadocs"], timeoutMs: 5 * 15 * 60 * 1000 });
    } finally { source.finish(); }
  }, 60000);
});
