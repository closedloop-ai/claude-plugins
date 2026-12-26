import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { MainSyncError } from "./main-sync-contracts.js";
import { exactTreeReport, exactTreeRequest, REPORT_PREFIX, reportLine, requestArgument } from "./main-sync-exact-tree.js";
import { storedRecipe } from "./main-sync-validation-recipe.js";
import type { CheckCommand } from "./main-sync-lanes.js";

// Moved from plugins/vibe/skills/fleet-orchestrator/scripts/exact-tree-check.test.mjs with the logic it covers (r7).
const HEAD = "a".repeat(40);
const TREE = "b".repeat(40);
const MAIN = "9".repeat(40);
const PROOF = "/heavy/proof-a-1";
const WITNESS = { operation: "main-sync-validate" as const, transactionId: "11111111-2222-4333-8444-555555555555", headSha: HEAD,
  treeSha: TREE, inputSha256: "c".repeat(64), recipeSha256: "d".repeat(64) };

function request(commands: (CheckCommand & { timeoutMs: number })[] = [
  { argv: ["pnpm", "test"], cwd: "tools/vibe-workers", timeoutMs: 1000 },
  { argv: ["pytest", "plugins/"], bindings: { CI: "1" }, timeoutMs: 1000 },
]) {
  return { mainSha: MAIN, witness: { ...WITNESS }, commands, e2eLimitations: [] };
}

// `trees` is what the proof worktree reads before the commands and after them, in order.
function host(trees: string[][], statuses: string[][] = []) {
  const reads = [...trees];
  const ran: { argv: string[]; cwd: string; env: NodeJS.ProcessEnv }[] = [];
  const checked: unknown[][] = [];
  return {
    ran, checked,
    measure: () => ({ headSha: HEAD, treeSha: TREE, inputSha256: WITNESS.inputSha256 }),
    git: (dir: string, args: string[]) => {
      expect(dir).toBe(PROOF);
      if (args[0] === "status") {
        expect(args).toEqual(["status", "--porcelain", "--untracked-files=normal"]);
        return statuses.shift() ?? [];
      }
      expect(args).toEqual(["rev-parse", "HEAD", "HEAD^{tree}"]);
      return reads.shift()!;
    },
    run: (command: CheckCommand, cwd: string, env: NodeJS.ProcessEnv) => {
      ran.push({ argv: command.argv, cwd, env });
      return { exitCode: 0, logText: `ran ${command.argv.join(" ")}\n` };
    },
    verify: (...args: unknown[]) => { checked.push(args); },
  };
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

describe("heavy-host main-sync at the exact tree", () => {
  it("ISS-16226 AC-127: a check stopped at its time limit is a failed check, also when it exits 0", () => {
    const fake = host([[HEAD, TREE], [HEAD, TREE]]);
    const stopped = { argv: ["/bin/sh", "-c", "trap 'exit 0' TERM; while :; do sleep 0.1; done"], timeoutMs: 1000 };
    const report = exactTreeReport(request([stopped]), { dir: tmpdir(), git: (_dir, args) => fake.git(PROOF, args), measure: fake.measure, verify: fake.verify });
    expect(report.validation.commands[0]).toMatchObject({ exitCode: 1, logText: expect.stringContaining("ETIMEDOUT") });
  });
  it("AC-1 AC-2: runs the recipe only at the exact head and tree and reports head, tree and log digests", () => {
    const fake = host([[HEAD, TREE], [HEAD, TREE]]);
    const report = exactTreeReport(request(), { dir: PROOF, git: fake.git, measure: fake.measure, run: fake.run, verify: fake.verify, env: {},
      host: "heavy-1", now: () => "2026-11-30T20:00:00.000Z" });
    expect(fake.ran.map((item) => item.cwd)).toEqual([`${PROOF}/tools/vibe-workers`, PROOF]);
    expect(report.host).toBe("heavy-1");
    expect(report.witness).toEqual(WITNESS);
    expect(report.validation).toMatchObject({ headSha: HEAD, treeSha: TREE, inputSha256: "c".repeat(64), checkedAt: "2026-11-30T20:00:00.000Z" });
    // The reported commands keep the recipe's identity (argv, bindings, cwd) so the local recorder can compare them.
    expect(report.validation.commands.map(({ argv, bindings, cwd }) => ({ argv, bindings, cwd }))).toEqual([
      { argv: ["pnpm", "test"], bindings: undefined, cwd: "tools/vibe-workers" },
      { argv: ["pytest", "plugins/"], bindings: { CI: "1" }, cwd: undefined },
    ]);
    report.validation.commands.forEach((command, index) => {
      expect(command.exitCode).toBe(0);
      expect(command.log).toBe(`remote-${index}.log`);
      expect(command.sha256).toBe(sha256(command.logText));
    });
    const line = reportLine(report);
    expect(line.startsWith(`${REPORT_PREFIX} `)).toBe(true);
    expect(JSON.parse(line.slice(REPORT_PREFIX.length + 1))).toEqual(report);
  });

  it("AC-1 AC-2: a matching commit with dirty inputs cannot produce a validation report", () => {
    const dirty = host([[HEAD, TREE]], [[" M source.ts"]]);
    expect(() => exactTreeReport(request(), { dir: PROOF, ...dirty })).toThrow(/changes outside the witness/);
    expect(dirty.ran).toEqual([]);
    const modifiedDuringChecks = host([[HEAD, TREE], [HEAD, TREE]], [[], [], ["?? generated.ts"]]);
    expect(() => exactTreeReport(request(), { dir: PROOF, ...modifiedDuringChecks })).toThrow(/changes outside the witness/);
    expect(modifiedDuringChecks.ran).toHaveLength(2);
  });

  it("AC-2: a proof worktree at another head or tree, a tree that moves, or a malformed request runs nothing", () => {
    const other = "e".repeat(40);
    for (const trees of [[[other, TREE]], [[HEAD, other]]]) {
      const fake = host(trees);
      expect(() => exactTreeReport(request(), { dir: PROOF, git: fake.git, measure: fake.measure, run: fake.run, verify: fake.verify })).toThrow(/another (head|tree)/);
      expect(fake.ran).toEqual([]);
    }
    const moved = host([[HEAD, TREE], [HEAD, other]]);
    expect(() => exactTreeReport(request(), { dir: PROOF, git: moved.git, measure: moved.measure, run: moved.run, verify: moved.verify })).toThrow(/moved/);
    const malformed: ((value: ReturnType<typeof request>) => void)[] = [
      (value) => { Reflect.set(value.witness, "operation", "other"); },
      (value) => { value.witness.headSha = "short"; },
      (value) => { value.commands = []; },
      (value) => { value.commands[0]!.argv = []; },
      (value) => { value.mainSha = "short"; },
    ];
    for (const mutate of malformed) {
      const value = request();
      mutate(value);
      const fake = host([[HEAD, TREE], [HEAD, TREE]]);
      expect(() => exactTreeReport(value, { dir: PROOF, git: fake.git, measure: fake.measure, run: fake.run, verify: fake.verify })).toThrow(ZodError);
      expect(fake.ran).toEqual([]);
    }
  });

  it("AC-1 AC-2: each command runs with TURBO_CONCURRENCY=2, without ambient AFFECTED_SCRIPT_SUITES, then its own bindings", () => {
    const fake = host([[HEAD, TREE], [HEAD, TREE]]);
    exactTreeReport(request(), { dir: PROOF, git: fake.git, measure: fake.measure, run: fake.run, verify: fake.verify,
      env: { AFFECTED_SCRIPT_SUITES: "narrow", TURBO_CONCURRENCY: "8", PATH: "/bin" } });
    for (const { env } of fake.ran) {
      expect(env.AFFECTED_SCRIPT_SUITES).toBeUndefined();
      expect(env.TURBO_CONCURRENCY).toBe("2");
      expect(env.PATH).toBe("/bin");
    }
    expect(fake.ran[1]!.env.CI).toBe("1");
  });

  it("AC-2: a Turbo step that selects no tasks for changed inputs is refused before anything runs; unchanged inputs run", () => {
    const turbo = request([{ argv: ["pnpm", "turbo", "typecheck", `--filter=...[${MAIN}]`], timeoutMs: 1000 }]);
    const selected: unknown[][] = [];
    const select = (...args: unknown[]) => { selected.push(args); return { tasks: [] }; };
    const refused = host([[HEAD, TREE], [HEAD, TREE]]);
    expect(() => exactTreeReport(turbo, { dir: PROOF, git: refused.git, measure: refused.measure, run: refused.run, verify: refused.verify, select,
      changed: (root, mainSha) => root === PROOF && mainSha === MAIN })).toThrow(/selected no tasks for changed inputs; no executed coverage/);
    expect(refused.ran).toEqual([]);
    expect(selected[0]!.slice(0, 2)).toEqual([PROOF, turbo.commands[0]]);
    const unchanged = host([[HEAD, TREE], [HEAD, TREE]]);
    exactTreeReport(turbo, { dir: PROOF, git: unchanged.git, measure: unchanged.measure, run: unchanged.run, verify: unchanged.verify, select, changed: () => false });
    expect(unchanged.ran.map((item) => item.argv[1])).toEqual(["turbo"]);
  });

  it("AC-2: the report execution check runs before each command with its Turbo selection, and its refusal stops the run", () => {
    const turbo = request([{ argv: ["pnpm", "turbo", "typecheck"], timeoutMs: 1000 }, { argv: ["pnpm", "lint"], timeoutMs: 1000 }]);
    const selection = { tasks: [{ taskId: "web#typecheck", package: "web" }] };
    const fake = host([[HEAD, TREE], [HEAD, TREE]]);
    exactTreeReport(turbo, { dir: PROOF, git: fake.git, measure: fake.measure, run: fake.run, verify: fake.verify, select: () => selection, changed: () => true });
    expect(fake.checked).toEqual([[PROOF, turbo.commands[0], selection], [PROOF, turbo.commands[1], undefined]]);
    const refused = host([[HEAD, TREE], [HEAD, TREE]]);
    const verify = () => { throw new MainSyncError("Selected report execution source changed during assessment", "NEEDS_CHANGE"); };
    expect(() => exactTreeReport(turbo, { dir: PROOF, git: refused.git, measure: refused.measure, run: refused.run, verify, select: () => selection }))
      .toThrow(/Selected report execution source changed during assessment/);
    expect(refused.ran).toEqual([]);
  });

  it("AC-1: a failing command is reported with its exit code, never dropped", () => {
    const fake = host([[HEAD, TREE], [HEAD, TREE]]);
    const run = (command: CheckCommand, cwd: string, env: NodeJS.ProcessEnv) =>
      (command.argv[0] === "pytest" ? { exitCode: 3, logText: "failed\n" } : fake.run(command, cwd, env));
    const report = exactTreeReport(request(), { dir: PROOF, git: fake.git, measure: fake.measure, run, verify: fake.verify });
    expect(report.validation.commands.map((command) => command.exitCode)).toEqual([0, 3]);
  });
});

describe("the lead host's heavy-host request", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  // The captured receipt main-sync leaves in the git dir, holding the stored recipe.
  function storedReceipt(change: (recipe: ReturnType<typeof storedRecipe>) => void = () => {}) {
    const dir = mkdtempSync(join(tmpdir(), "exact-tree-request-"));
    dirs.push(dir);
    const { commands, e2eLimitations } = request();
    const recipe = storedRecipe({ headSha: HEAD, treeSha: TREE, inputSha256: WITNESS.inputSha256 }, { commands, e2eLimitations });
    const receipt = { version: 1, transactionId: WITNESS.transactionId, worktree: "/work/session", branch: "vibe/x",
      operator: { id: "op", email: "op@example.com" }, purpose: "handoff", mainSha: MAIN, startingHead: HEAD, originalBase: MAIN,
      validationSince: MAIN, fetchedAt: "2026-11-30T20:00:00.000Z", importedFiles: [], recipe };
    change(recipe);
    writeFileSync(join(dir, "vibe-main-sync.json"), JSON.stringify(receipt));
    return { dir, witness: { ...WITNESS, recipeSha256: recipe.recipeSha256 } };
  }

  it("AC-1: is built from the recipe stored for this witness and drives the heavy-host report unchanged", () => {
    const { dir, witness } = storedReceipt();
    const built = exactTreeRequest(dir, witness);
    expect(built).toEqual({ mainSha: MAIN, witness, commands: request().commands, e2eLimitations: [] });
    expect(JSON.parse(Buffer.from(requestArgument(built), "base64").toString("utf8"))).toEqual(built);
    const fake = host([[HEAD, TREE], [HEAD, TREE]]);
    const report = exactTreeReport(built, { dir: PROOF, git: fake.git, measure: fake.measure, run: fake.run, verify: fake.verify });
    expect(report.validation.commands.map(({ argv, bindings, cwd, timeoutMs }) => ({ argv, bindings, cwd, timeoutMs })))
      .toEqual(request().commands.map(({ argv, bindings, cwd, timeoutMs }) => ({ argv, bindings, cwd, timeoutMs })));
  });

  it("AC-2: is refused for another transaction, recipe, head, tree or inputs, a tampered recipe, or a missing or linked receipt", () => {
    const { dir, witness } = storedReceipt();
    for (const other of [{ transactionId: "99999999-2222-4333-8444-555555555555" }, { recipeSha256: "0".repeat(64) },
      { treeSha: "e".repeat(40) }, { headSha: "e".repeat(40) }, { inputSha256: "0".repeat(64) }]) {
      expect(() => exactTreeRequest(dir, { ...witness, ...other })).toThrow(/Canonical validation recipe\/witness identity changed/);
    }
    const tampered = storedReceipt((recipe) => { recipe.commands[0]!.argv = ["true"]; });
    expect(() => exactTreeRequest(tampered.dir, tampered.witness)).toThrow(/Canonical validation recipe\/witness identity changed/);
    const empty = mkdtempSync(join(tmpdir(), "exact-tree-request-"));
    dirs.push(empty);
    expect(() => exactTreeRequest(empty, witness)).toThrow(/ENOENT/);
    symlinkSync(join(dir, "vibe-main-sync.json"), join(empty, "vibe-main-sync.json"));
    expect(() => exactTreeRequest(empty, witness)).toThrow(/bounded regular file/);
  });
});
