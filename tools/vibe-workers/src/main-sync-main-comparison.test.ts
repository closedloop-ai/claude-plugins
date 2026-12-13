import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { invokeSync, syncFixture } from "./main-sync-test-fixtures.js";
import { commandReceiptSchema } from "./main-sync-contracts.js";
import { capturedMainArgv, classifyAgainstMain, MAIN_TIMED_OUT, mainComparisonMatches } from "./main-sync-main-comparison.js";
import { digest } from "./main-sync-state.js";
import { comparisonBudgetMs, MAIN_BOOTSTRAP_MS, storedRecipe, validationEnvelopeMs } from "./main-sync-validation-recipe.js";
import { pushMainSync } from "./main-sync.js";

const fixtures: ReturnType<typeof syncFixture>[] = [];
afterEach(() => { for (const value of fixtures.splice(0)) value.cleanup(); });

const FAILED = /Required validation command failed/;
const BOOTSTRAP = "#!/usr/bin/env bash\necho bootstrapped\n";
const TYPE_ERROR = "error TS2322: Type 'string' is not assignable to type 'number'.\n";

/** Puts the failure modes and the canonical bootstrap on the captured main, so main and the session share them. */
function setup(failures: Record<string, "always" | "session" | "once">, bootstrap = BOOTSTRAP) {
  const value = syncFixture();
  fixtures.push(value);
  value.write("fixture-failures.json", JSON.stringify(failures));
  value.write(".closedloop-ai/loops-setup.sh", bootstrap);
  value.git(["add", "-f", "fixture-failures.json", ".closedloop-ai/loops-setup.sh"]);
  value.git(["commit", "-m", "Main carries the failure modes and its bootstrap"]);
  value.git(["push", "origin", "HEAD:main"]);
  return value;
}

function prepare(value: ReturnType<typeof syncFixture>, purpose: "build" | "handoff") {
  const turn = value.start("redeploy", purpose);
  try { expect(invokeSync(value, "prepare", turn.context).status).toBe(0); } finally { turn.finish(); }
}

function validateCapturedMain(value: ReturnType<typeof syncFixture>, purpose: "build" | "handoff") {
  const source = value.sourceTurn(purpose);
  try { return invokeSync(value, "validate", source.context); } finally { source.finish(); }
}

function validate(value: ReturnType<typeof syncFixture>, purpose: "build" | "handoff") {
  prepare(value, purpose);
  return validateCapturedMain(value, purpose);
}

function readLegacyComparison(branch: string, capturedMain: string) {
  const dir = mkdtempSync(join(tmpdir(), "main-comparison-logs-"));
  try {
    const branchLog = join(dir, "branch.log");
    const mainLog = join(dir, "main.log");
    writeFileSync(branchLog, branch);
    writeFileSync(mainLog, capturedMain);
    const failed = { exitCode: 1, log: branchLog, sha256: digest(branch) };
    const argv = ["pnpm", "check:source-gates"];
    const receipt = commandReceiptSchema.parse({ argv, ...failed, comparison: {
      classification: "main-preexisting", mainSha: "a".repeat(40), sessionRuns: [failed],
      main: { outcome: "failed", argv, exitCode: 1, log: mainLog, sha256: digest(capturedMain) },
    } });
    return mainComparisonMatches(receipt.comparison!);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const calls = (file: string) => existsSync(file)
  ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]) : [];
const executed = (list: string[][]) => list.filter((call) => !call.includes("--dry=json") && call[1] !== "node");
const receipt = (value: ReturnType<typeof syncFixture>) => JSON.parse(readFileSync(join(value.metadata, "vibe-main-sync.json"), "utf8"));
const worktrees = (value: ReturnType<typeof syncFixture>) => value.git(["worktree", "list", "--porcelain"]).split("\n")
  .filter((line) => line.startsWith("worktree ")).length;

describe("handoff failures compared against the captured main (operator ruling, 2026-10-16)", () => {
  it("keeps opaque failures on both trees unverified, records the advisory and publishes", () => {
    const value = setup({ "check:source-gates": "always", "typecheck:affected": "always", "turbo typecheck": "always" });
    const result = validate(value, "handoff");
    expect(result.status, result.stdout).toBe(0);
    const mainSha = value.git(["rev-parse", "origin/main"]);
    expect(result.json?.mainSync).toMatchObject({ status: "DONE", publicationReady: true, mainSha });
    const failures = (result.json?.mainSync as { unverifiedMainComparisons: { check: string; mainLog: string; reason: string }[] }).unverifiedMainComparisons;
    expect(failures.map((item) => item.check)).toEqual(["pnpm check:source-gates", "pnpm typecheck:affected",
      expect.stringMatching(/^pnpm turbo typecheck --filter=\.\.\.\[[a-f0-9]{40}\] --concurrency=1$/)]);
    // A diff-relative selector runs the same task over the packages the session selected, never main's own diff.
    expect(failures[1]!.reason).toMatch(/both runs/);
    const stored = receipt(value).validation.commands.filter((command: { comparison?: unknown }) => command.comparison);
    expect(stored).toHaveLength(3);
    for (const command of stored) {
      expect(command.exitCode).toBe(1);
      expect(command.comparison).toMatchObject({ classification: "unverified", mainSha, main: { outcome: "failed", exitCode: 1,
        argv: expect.any(Array) } });
      expect(command.comparison.sessionRuns).toHaveLength(1);
      expect(readFileSync(command.comparison.sessionRuns[0].log, "utf8")).toContain("fixture failure");
      expect(readFileSync(command.comparison.main.log, "utf8")).toContain("fixture failure");
    }
    expect(readFileSync(join(value.metadata, "vibe-policy-advisories.jsonl"), "utf8")).toContain("MAIN_COMPARISON_UNVERIFIED");
    // Only the failing checks ran on main, once each, after one bootstrap; the checkout is gone.
    expect(executed(calls(join(value.metadata, "main-checkout-calls.jsonl")))).toEqual([["check:source-gates"],
      ["turbo", "typecheck", "--filter=app", "--concurrency=1"], ["turbo", "typecheck", "--filter=app", "--concurrency=1"]]);
    expect(worktrees(value)).toBe(1);
    const publish = value.start("redeploy", "handoff");
    try {
      const pushed = invokeSync(value, "push", publish.context);
      expect(pushed.status, pushed.stdout).toBe(0);
      expect(value.git(["ls-remote", "origin", "refs/heads/vibe/test"]).split("\t")[0]).toBe(value.git(["rev-parse", "HEAD"]));
    } finally { publish.finish(); }
  }, 20000);

  describe("prepared handoff with readable failures", () => {
    let diagnostic: ReturnType<typeof syncFixture>;
    let matching: ReturnType<typeof validateCapturedMain>;
    let mixed: ReturnType<typeof syncFixture>;

    beforeAll(() => {
      const filesOnMain = (mode: "diagnostic" | "mixed") => ({
        "fixture-failures.json": JSON.stringify({ "check:source-gates": mode }),
        ".closedloop-ai/loops-setup.sh": BOOTSTRAP,
      });
      diagnostic = syncFixture("committed-good", filesOnMain("diagnostic"));
      prepare(diagnostic, "handoff");
      matching = validateCapturedMain(diagnostic, "handoff");
      mixed = syncFixture("committed-good", filesOnMain("mixed"));
      prepare(mixed, "handoff");
    });
    afterAll(() => { diagnostic?.cleanup(); mixed?.cleanup(); });

    it("admits matching handoff diagnostics across checkout roots and line movement", () => {
      expect(matching.status, matching.stdout).toBe(0);
      expect(matching.json?.mainSync).toMatchObject({ status: "DONE", publicationReady: true });
      const stored = receipt(diagnostic);
      const command = commandReceiptSchema.parse(stored.validation.commands.find((row: { comparison?: unknown }) => row.comparison));
      expect(command.comparison).toMatchObject({ classification: "main-preexisting", mainSha: diagnostic.baseCommit,
        failures: [{ id: "apps/app/probe.ts > TS2322", assertion: "Type 'string' is not assignable to type 'number'." }] });
      expect(mainComparisonMatches(command.comparison!)).toBe(true);

      const publication = diagnostic.start("redeploy", "handoff");
      vi.stubEnv("PATH", `${diagnostic.bin}:${process.env.PATH}`);
      try {
        const publish = () => pushMainSync({ context: publication.context });
        expect(publish()).toMatchObject({ status: "DONE", pushed: true, headSha: stored.validation.headSha });

        const published = receipt(diagnostic);
        const compared = published.validation.commands.find((row: { comparison?: unknown }) => row.comparison).comparison;
        const receiptFile = join(diagnostic.metadata, "vibe-main-sync.json");
        // Only the recorded assertion changes. The authentic command evidence must still be compared during admission.
        compared.failures[0].assertion = "a different diagnostic";
        writeFileSync(receiptFile, JSON.stringify(published));
        expect(publish).toThrow(/exact committed validation proof is missing or stale/);

        delete compared.failures;
        delete compared.sourceRoots;
        writeFileSync(receiptFile, JSON.stringify(published));
        expect(publish()).toMatchObject({ status: "DONE", headSha: stored.validation.headSha });
      } finally {
        vi.unstubAllEnvs();
        publication.finish();
      }
    });

    it("keeps a branch-only failure beside an identical main failure", () => {
      const result = validateCapturedMain(mixed, "handoff");
      expect(result.status).toBe(1);
      expect(String(result.json?.error)).toMatch(/branch-only case does not fail on main/);
      expect(receipt(mixed).failedChecks[0].comparison).toMatchObject({
        classification: "session-caused", mainSha: mixed.baseCommit, main: { outcome: "failed" },
      });
    });
  });

  it("blocks a check that passes on the captured main and fails again on the session commit", () => {
    const value = setup({ "check:source-gates": "session" });
    const result = validate(value, "handoff");
    expect(result.status).toBe(1);
    expect(String(result.json?.error)).toMatch(FAILED);
    expect(String(result.json?.error)).toMatch(/passes on captured main [a-f0-9]{40} and failed again on a rerun.*session-caused/);
    const stored = receipt(value);
    expect(stored.validation).toBeUndefined();
    expect(stored.failedChecks).toHaveLength(1);
    expect(stored.failedChecks[0].comparison).toMatchObject({ classification: "session-caused", main: { outcome: "passed", exitCode: 0 } });
    expect(stored.failedChecks[0].comparison.sessionRuns.map((run: { exitCode: number }) => run.exitCode)).toEqual([1, 1]);
    expect(executed(calls(join(value.metadata, "validation-calls.jsonl"))).filter((call) => call[0] === "check:source-gates")).toHaveLength(2);
    expect(worktrees(value)).toBe(1);
  }, 15000);

  it("passes a flaky check that passes on main and on its one session rerun, keeping both session runs", () => {
    const value = setup({ "check:source-gates": "once" });
    const result = validate(value, "handoff");
    expect(result.status, result.stdout).toBe(0);
    expect(result.json?.mainSync).not.toHaveProperty("mainPreexistingFailures");
    expect((result.json?.mainSync as { flakyChecks: unknown[] }).flakyChecks).toHaveLength(1);
    const command = receipt(value).validation.commands.find((item: { argv: string[] }) => item.argv.join(" ") === "pnpm check:source-gates");
    expect(command).toMatchObject({ exitCode: 0, comparison: { classification: "flaky", main: { outcome: "passed" } } });
    expect(command.comparison.sessionRuns.map((run: { exitCode: number }) => run.exitCode)).toEqual([1, 0]);
    expect(command.log).toBe(command.comparison.sessionRuns[1].log);
    const before = executed(calls(join(value.metadata, "validation-calls.jsonl")))
      .filter((call) => call[0] === "check:source-gates").length;
    const source = value.sourceTurn("handoff");
    try { expect(invokeSync(value, "validate", source.context).status).toBe(0); }
    finally { source.finish(); }
    expect(executed(calls(join(value.metadata, "validation-calls.jsonl")))
      .filter((call) => call[0] === "check:source-gates").length).toBeGreaterThan(before);
  }, 20000);

  it("treats a check that cannot run on the captured main as session-caused without a rerun", () => {
    const value = setup({ "check:source-gates": "always" }, "#!/usr/bin/env bash\necho install failed >&2\nexit 3\n");
    const result = validate(value, "handoff");
    expect(result.status).toBe(1);
    expect(String(result.json?.error)).toMatch(/could not run on captured main [a-f0-9]{40} \(the captured main bootstrap exited 3\), so it is treated as session-caused/);
    const comparison = receipt(value).failedChecks[0].comparison;
    expect(comparison).toMatchObject({ classification: "session-caused", main: { outcome: "unrunnable" } });
    expect(comparison.sessionRuns).toHaveLength(1);
    expect(executed(calls(join(value.metadata, "main-checkout-calls.jsonl")))).toEqual([]);
    expect(worktrees(value)).toBe(1);
  }, 10000);

  it("keeps a build-loop failure blocking without a main comparison", () => {
    const value = setup({ "typecheck:affected": "always" });
    const result = validate(value, "build");
    expect(result.status).toBe(1);
    expect(String(result.json?.error)).toMatch(/^Required validation command failed: pnpm typecheck:affected; private log /);
    expect(existsSync(join(value.metadata, "main-checkout-calls.jsonl"))).toBe(false);
    expect(receipt(value).failedChecks).toBeUndefined();
  }, 10000);
});

describe("legacy main comparison receipts", () => {
  it("admits an authenticated comparison that predates failures and source roots", () => {
    expect(readLegacyComparison(`/branch/apps/app/probe.ts(15,7): ${TYPE_ERROR}`,
      `/main/apps/app/probe.ts(4,3): ${TYPE_ERROR}`)).toBe(true);
  });

  it("rejects a different occurrence count in a legacy comparison", () => {
    const diagnostic = `src/a.ts(11,7): ${TYPE_ERROR}`;
    expect(readLegacyComparison(diagnostic + diagnostic, diagnostic)).toBe(false);
  });
});

describe("captured-main command and budget", () => {
  it("pins every diff-relative selector to the session's selected packages and refuses a missing file", () => {
    const tasks = { tasks: [{ taskId: "api#typecheck", package: "api" }, { taskId: "app#typecheck", package: "app" }, { taskId: "db#build", package: "db" }] };
    const sha = "a".repeat(40);
    expect(capturedMainArgv("/unused", sha, { argv: ["pnpm", "typecheck:affected"] }, tasks))
      .toEqual({ argv: ["pnpm", "turbo", "typecheck", "--filter=api", "--filter=app", "--concurrency=1"] });
    expect(capturedMainArgv("/unused", sha, { argv: ["pnpm", "turbo", "typecheck", `--filter=...[${sha}]`, "--concurrency=1"] }, tasks))
      .toEqual({ argv: ["pnpm", "turbo", "typecheck", "--filter=api", "--filter=app", "--concurrency=1"] });
    expect(capturedMainArgv("/unused", sha, { argv: ["pnpm", "typecheck:affected"] }, undefined))
      .toHaveProperty("reason");
    expect(capturedMainArgv("/unused", sha, { argv: ["pnpm", "check:source-gates"] }, undefined))
      .toEqual({ argv: ["pnpm", "check:source-gates"] });
    const value = syncFixture();
    fixtures.push(value);
    const head = value.git(["rev-parse", "HEAD"]);
    expect(capturedMainArgv(value.worktree, head, { argv: ["pnpm", "exec", "biome", "check", "apps/app/probe.ts"] }, undefined))
      .toEqual({ argv: ["pnpm", "exec", "biome", "check", "apps/app/probe.ts"] });
    expect(capturedMainArgv(value.worktree, head, { argv: ["pnpm", "exec", "biome", "check", "apps/app/new.ts"] }, undefined))
      .toEqual({ reason: "the checked file apps/app/new.ts does not exist on captured main" });
  });

  it("reserves one bootstrap plus a main run and a rerun per check in the Claude envelope, bound to the recipe", () => {
    const identity = { headSha: "b".repeat(40), treeSha: "c".repeat(40), inputSha256: "d".repeat(64) };
    const commands = [{ argv: ["pnpm", "check:source-gates"], timeoutMs: 1000 }, { argv: ["pnpm", "test"], timeoutMs: 4000 }];
    expect(comparisonBudgetMs(commands)).toBe(MAIN_BOOTSTRAP_MS + 10000);
    const plain = storedRecipe(identity, { commands, e2eLimitations: [] });
    const compared = storedRecipe(identity, { commands, e2eLimitations: [], comparison: { timeoutMs: comparisonBudgetMs(commands) } });
    expect(compared.recipeSha256).not.toBe(plain.recipeSha256);
    expect(validationEnvelopeMs(compared) - validationEnvelopeMs(plain)).toBe(MAIN_BOOTSTRAP_MS + 10000);
    expect(() => validationEnvelopeMs({ ...compared, comparison: { timeoutMs: 1 } })).toThrow(/comparison reserve/);
  });
});

describe("a check that runs out of time on the session commit and on captured main alike (ISS-13321)", () => {
  const mainSha = "a".repeat(40);
  const failed = { exitCode: 1, log: "/private/session.log", sha256: "b".repeat(64) };
  const timedOut = { outcome: "unrunnable" as const, argv: ["pnpm", "turbo", "typecheck"], exitCode: 124, log: "/private/main.log", sha256: "c".repeat(64), reason: MAIN_TIMED_OUT };
  const noRerun = () => { throw new Error("a timeout on both sides needs no rerun"); };

  it("is this machine's limit, recorded for engineering, not a failure the session caused", () => {
    const comparison = classifyAgainstMain(mainSha, failed, timedOut, true, noRerun);
    expect(comparison.classification).toBe("machine-limited");
    expect(commandReceiptSchema.safeParse({ argv: ["pnpm", "turbo", "typecheck"], exitCode: 1, log: failed.log, sha256: failed.sha256, comparison }).success).toBe(true);
  });

  it("stays session-caused when only main timed out, or main could not run for another reason", () => {
    expect(classifyAgainstMain(mainSha, failed, timedOut, false, noRerun).classification).toBe("session-caused");
    expect(classifyAgainstMain(mainSha, failed, { ...timedOut, reason: "it could not be started on captured main" }, true, noRerun).classification).toBe("session-caused");
    const passedOnMain = { outcome: "passed" as const, argv: ["pnpm", "turbo", "typecheck"], exitCode: 0, log: "/private/main.log", sha256: "c".repeat(64) };
    expect(classifyAgainstMain(mainSha, failed, passedOnMain, true, () => failed).classification).toBe("session-caused");
  });
});
