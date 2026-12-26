// @vibe-test-reads plugins/vibe/lib/vibe/scripts/cloud-worker.mjs
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { captureMain, invokeSync, remoteSlotReport, syncFixture } from "./main-sync-test-fixtures.js";
import { bundleDirectory } from "./test-fixtures.js";
import { checkRecipe } from "./main-sync-checks.js";
import { requireSyncReceipt, syncContext } from "./main-sync-state.js";
import { recipeIdentity } from "./main-sync-validation-recipe.js";
import { admitMainSyncRequest, prepareMainSyncInputs, pushMainSync, readFleetMainSyncReport, recordRemoteMainSync, remotePreviewEvidence, runCloudMainSync, runFleetMainSync, validateMainSync } from "./main-sync.js";
import { prismaInputFixture } from "./main-sync-input-test-fixtures.js";
import { verifyRemoteReport } from "./main-sync-remote-report.js";
import { REPORT_PREFIX } from "./main-sync-exact-tree.js";
import type { ValidationWitness } from "./main-sync-validation-contracts.js";

const scratch: string[] = [];
afterAll(() => { for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); });
// A flat fleet work dir whose config.env holds `config`; FLEET_HOME pointing here keeps the ambient chat's program out.
function fleetHome(config: string) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "fleet-home-")));
  scratch.push(dir);
  writeFileSync(join(dir, "config.env"), config);
  return dir;
}
/**
 * Runs the real cloud reader on a request file. The cloud answers with a log of the given lane lines and, when given, the
 * result line. With `saved`, the receipt gets those fields and the same request is read again.
 */
const CLOUD_READER = String.raw`
import { execFileSync, execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { NO_EXECUTOR } from "./plugins/vibe/lib/vibe/scripts/cloud-routines.mjs";
import { validateCommit } from "./plugins/vibe/lib/vibe/scripts/cloud-worker.mjs";
const { file, home, published, records, summary, saved, commands, session } = JSON.parse(readFileSync(0, "utf8"));
const line = (kind, marker, value) => "[2026-11-19T21:30:00Z] " + kind + ": " + marker + " " + JSON.stringify(value);
const log = () => [...commands.map(command => "[2026-11-19T21:29:00Z] tool_use Bash: " + JSON.stringify({ command })), ...["tool_result", "assistant"].flatMap(kind => records.map(record => line(kind, "VIBE_VALIDATION_LANE", record))),
  summary ? line("assistant", "VIBE_VALIDATION_RESULT", summary) : "[2026-11-19T21:30:00Z] assistant: The report is pushed."].join("\n");
const request = JSON.parse(readFileSync(file, "utf8"));
let runs = 0, brief;
/** With session, a cloud checkout runs the publication command of the brief that this launch really sent. */
const publish = () => {
  if (!session) return execFileSync("git", ["push", "--quiet", "origin", published + ":refs/heads/" + request.resultArtifact.branch], { cwd: request.worktree });
  const command = brief.split("\n").find(text => text.startsWith("node ") && text.includes(" --report "));
  summary.artifact = JSON.parse(execSync(command, { cwd: session, encoding: "utf8", env: { ...process.env, CLAUDE_CODE_REMOTE: "true" } }));
};
const remote = (action, payload) => (brief = payload?.body?.job_config?.ccr.events[0].data.message.content ?? brief, action === "run" && ++runs && published && publish(), { create: { trigger: { id: "standing", mcp_connections: [] } }, update: { trigger: { id: "standing", mcp_connections: [] } },
  run: { run_id: "run-1", session_id: "session-1" }, list_runs: { data: [{ id: "run-1", status: summary ? "active" : "completed", worker_status: "idle", session_id: "session-1" }] },
  get_run_log: { session_id: "session-1", log: action === "get_run_log" ? log() : "" } })[action];
const validate = () => validateCommit(request, { remote, home, executor: NO_EXECUTOR, sleep: async () => {} });
let result = await validate();
if (saved) {
  const receipt = JSON.parse(readFileSync(result.receipt, "utf8"));
  writeFileSync(result.receipt, JSON.stringify({ ...receipt, ...saved }));
  result = await validate();
}
console.log(JSON.stringify({ ...result, runs }));
`;
const LONG_LOG = "x".repeat(200 * 1024);
const fileReport = { host: "fleet-remote", validation: { headSha: "a".repeat(40), treeSha: "b".repeat(40), inputSha256: "c".repeat(64),
  checkedAt: "2026-11-30T20:00:00.000Z", e2eLimitations: [], commands: [{ argv: ["pnpm", "check"], exitCode: 0, log: "remote-0.log",
    sha256: createHash("sha256").update(LONG_LOG).digest("hex"), logText: LONG_LOG }] } };

describe("the remote report file", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  function place() {
    const worktree = mkdtempSync(join(tmpdir(), "remote-report-"));
    dirs.push(worktree);
    return worktree;
  }
  const line = (report: unknown) => `EXACT-TREE-REPORT ${JSON.stringify(report)}\n`;
  it("AC-1: the owned fleet output carries a report larger than the private stdin cap", () => {
    const file = join(place(), "report");
    writeFileSync(file, "Fleet startup notice\n" + line(fileReport));
    expect(readFleetMainSyncReport(file).validation.commands[0]!.logText).toBe(LONG_LOG);
  });
  it("AC-2: refuses missing, duplicate, linked or non-regular fleet output", () => {
    const worktree = place();
    const file = join(worktree, "report");
    writeFileSync(file, line(fileReport).repeat(2));
    symlinkSync(file, join(worktree, "linked"));
    mkdirSync(join(worktree, "folder"));
    for (const name of ["missing", "linked", "folder"]) {
      expect(() => readFleetMainSyncReport(join(worktree, name))).toThrow(/regular file/);
    }
    expect(() => readFleetMainSyncReport(file)).toThrow(/no unique exact-tree report/);
    writeFileSync(file, "No report from this call\n");
    expect(() => readFleetMainSyncReport(file)).toThrow(/no unique exact-tree report/);
  });
});

describe("ISS-15803 cloud main-sync import", () => {
  let value: ReturnType<typeof syncFixture>;
  let witness: ValidationWitness;
  type Report = ReturnType<typeof remoteSlotReport> & { witness: ValidationWitness };
  /** The report the cloud publishes for this witness, every check passing. */
  let report: Report;
  beforeAll(() => {
    value = syncFixture();
    value.git(["push", "origin", "HEAD:refs/heads/vibe/test"]);
    captureMain(value, "build");
    const readiness = value.sourceTurn("build");
    try {
      const measured = prepareMainSyncInputs({ context: readiness.context }).validationWitness;
      if (!measured) throw new Error("fixture produced no validation witness");
      witness = measured;
    } finally { readiness.finish(); }
    const turn = value.sourceTurn("build", undefined, { validation: witness });
    try {
      const { host, validation } = remoteSlotReport(value, turn.context);
      report = { host, witness, validation: { ...validation, headSha: witness.headSha,
        commands: validation.commands.map((command, index) => ({ ...command, logText: `remote log ${index}` })) } };
    } finally { turn.finish(); }
  });
  afterAll(() => value?.cleanup());

  // A second attempt of the same request publishes to its own branch.
  it.each([[false, "proof/cloud-main-sync"], [true, "proof/cloud-main-sync"], [true, "proof/second-attempt"]])("imports only a Claude validate result bound to the current witness (match=%s, branch=%s)", (matches, branch) => {
    const turn = value.sourceTurn("build", undefined, { validation: witness });
    try {
      const result = { ...report, witness: matches ? witness : { ...witness, recipeSha256: "0".repeat(64) } };
      const opts = { branch: "vibe/test", model: "fixture-model", resultBranch: "proof/cloud-main-sync",
        tool: { commit: "a".repeat(40), ref: "refs/heads/main" } };
      const worker = ((_: string, argv: string[]) => {
        expect(argv[1]).toBe("validate");
        const request = JSON.parse(readFileSync(argv[3]!, "utf8"));
        expect(request.mainSync.witness).toEqual(witness);
        expect(request.commit).toBe(witness.headSha);
        const planned = spawnSync(process.execPath, ["--input-type=module", "-e",
          "import { readFileSync } from 'node:fs'; import { validationLanes } from './plugins/vibe/lib/vibe/scripts/cloud-worker.mjs'; console.log(JSON.stringify(validationLanes(JSON.parse(readFileSync(process.argv[1], 'utf8')))));",
          argv[3]!], { cwd: join(bundleDirectory, "../../../../../../"), encoding: "utf8", timeout: 10_000 });
        expect(planned.status, planned.stderr).toBe(0);
        const plan = JSON.parse(planned.stdout).lanes[0].mainSync;
        expect(JSON.parse(Buffer.from(plan.request, "base64").toString()).witness).toEqual(witness);
        return { status: 0, stdout: JSON.stringify({ provider: "claude", commit: witness.headSha, sessionId: "fixture", passed: true,
          lanes: [{ name: "main-sync", ranOn: "claude-cloud", exitCode: 0 }],
          artifact: { ...request.resultArtifact, branch, result } }) };
      }) as unknown as typeof spawnSync;
      const validate = () => runCloudMainSync({ context: turn.context }, opts, worker);
      if (!matches) expect(validate).toThrow(/another validation witness/);
      else {
        expect(validate().publicationReady).toBe(true);
        const saved = JSON.parse(readFileSync(join(value.metadata, "vibe-main-sync.json"), "utf8"));
        expect(saved.validation.commands[0].remote.host).toBe("claude-cloud");
      }
    } finally { turn.finish(); }
  });

  type Change = { records?: object[]; summary?: object; artifact?: object; body?: (report: Report) => string | null; line?: boolean; pushed?: boolean; saved?: object; trailer?: string; commands?: string[]; session?: string };
  /**
   * The real cloud reader on this witness's request. As in a run that finished with every check passing, the log holds a
   * complete result line and no lane line; `change` alters the log or the published file (null publishes none).
   */
  function readCloudRun(branch: string, change: Change = {}) {
    const file = join(fleetHome(""), "request.json");
    writeFileSync(file, JSON.stringify({ provider: "claude", worktree: value.worktree, commit: witness.headSha, branch: "vibe/test", model: "fixture-model",
      lanes: [{ name: "main-sync" }], mainSync: { witness, tool: { commit: "a".repeat(40), ref: "refs/heads/main" } },
      resultArtifact: { path: "vibe-main-sync-report.json", branch }, repository: "closedloop-ai/symphony-alpha", claudeEnvironment: "env_01Fixture", pollMs: 1000 }));
    const body = change.body ? change.body(report) : JSON.stringify(report);
    const git = (args: string[], input: string) => execFileSync("git", args, { cwd: value.worktree, encoding: "utf8", input }).trim();
    const added = body === null ? "" : `\n100644 blob ${git(["hash-object", "-w", "--stdin"], body)}\tvibe-main-sync-report.json`;
    const tree = git(["mktree"], `${value.git(["ls-tree", "HEAD"])}${added}\n`);
    const published = git(["commit-tree", tree, "-p", witness.headSha, "-m",
      `chore(vibe): record cloud eval result\n\nVibe-Publication: ${createHash("sha256").update(readFileSync(file, "utf8")).digest("hex")}${change.trailer ?? ""}`], "");
    const summary = { commit: witness.headSha, provenance: { host: "vm", remote: "true", origin: "https://github.com/closedloop-ai/symphony-alpha",
      commit: witness.headSha, gitTree: witness.treeSha }, laneCount: 1, status: [], ...change.summary,
      artifact: { path: "vibe-main-sync-report.json", branch, commit: published, sha256: createHash("sha256").update(body ?? "").digest("hex"), ...change.artifact } };
    return spawnSync(process.execPath, ["--input-type=module", "-e", CLOUD_READER], { encoding: "utf8", timeout: 20_000,
      cwd: join(bundleDirectory, "../../../../../../"), input: JSON.stringify({ file, home: fleetHome(""), published: change.pushed === false ? null : published, records: change.records ?? [], commands: change.commands ?? [], session: change.session, saved: change.saved, ...(change.line === false ? {} : { summary }) }) });
  }
  const withCommands = (change: (commands: Report["validation"]["commands"]) => object[]) => (report: Report) =>
    JSON.stringify({ ...report, validation: { ...report.validation, commands: change(report.validation.commands) } });
  const lastCheck = (change: (command: Report["validation"]["commands"][number]) => object) => withCommands((commands) =>
    commands.map((command, index) => index === commands.length - 1 ? { ...command, ...change(command) } : command));
  const ended = (exitCode: number, logText: string) => lastCheck(() => ({ exitCode, logText, sha256: createHash("sha256").update(logText).digest("hex") }));

  it("ISS-16226 AC-127: a finished run whose checks all passed is accepted without a lane message", () => {
    const run = readCloudRun("proof/no-lane-message");
    expect(run.status, run.stderr).toBe(0);
    // The fields the import above requires of a passed run.
    const result = JSON.parse(run.stdout);
    expect(result).toMatchObject({ provider: "claude", commit: witness.headSha, sessionId: "session-1", passed: true,
      lanes: [{ name: "main-sync", ranOn: "claude-cloud", exitCode: 0, passed: true }],
      artifact: { path: "vibe-main-sync-report.json", branch: "proof/no-lane-message", result: report } });
    expect(result.verification).toBeUndefined();
    expect(run.stderr).not.toContain("CLOUD_VALIDATION_UNVERIFIED");
  });

  it.each([true, false])("ISS-16226 AC-130: a report committed without hooks or with an AI co-author line is accepted with one warning for each (result line=%s)", (line) => {
    const run = readCloudRun(`proof/unhooked-${line}`, { line, trailer: "\nCo-Authored-By: Claude <noreply@anthropic.com>",
      commands: ["git commit --no-verify -m 'chore(vibe): record cloud eval result'"] });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout).passed).toBe(true);
    const warnings = run.stderr.split("\n").filter((text) => text.startsWith("Warning [CLOUD_RESULT_COMMIT]"));
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/skipped the repository's hooks: git commit --no-verify/);
    expect(warnings[1]).toMatch(/result commit [0-9a-f]{12} credits an AI tool: Co-Authored-By: /);
  });
  it("ISS-16226 AC-130: a sync whose checks fail delivers its report from a checkout whose hooks refuse every commit", () => {
    const branch = "proof/refusing-hooks";
    const session = join(fleetHome(""), "checkout");
    value.git(["clone", "--quiet", "--no-checkout", value.git(["remote", "get-url", "origin"]), session]);
    const at = (...args: string[]) => execFileSync("git", args, { cwd: session, encoding: "utf8" });
    at("checkout", "--quiet", "--detach", witness.headSha);
    for (const name of ["pre-commit", "pre-push"]) writeFileSync(join(session, ".git", "hooks", name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    // The brief fetches this pinned tool checkout.
    symlinkSync(join(bundleDirectory, "../../../../../.."), join(session, `.git/vibe-main-sync-tool-${"a".repeat(12)}`));
    const failed = ended(1, "two stories differ")(report);
    writeFileSync(join(session, "vibe-main-sync-report.json"), failed);
    const run = readCloudRun(branch, { session });
    expect(run.stdout, run.stderr).not.toBe("");
    const result = JSON.parse(run.stdout);
    expect(result.lanes[0], run.stderr).toMatchObject({ exitCode: 1, passed: false, stdoutTail: "two stories differ" });
    expect(run.stderr).not.toContain("CLOUD_RESULT_COMMIT");
    const pushed = value.git(["ls-remote", "origin", `refs/heads/${branch}`]).split(/\s/)[0]!;
    at("fetch", "--quiet", "origin", branch);
    expect(at("show", `${pushed}:vibe-main-sync-report.json`)).toBe(failed);
    expect(at("show", "-s", "--format=%B", pushed)).not.toMatch(/co-authored-by/i);
    expect(at("status", "--porcelain")).toBe("");
  });
  it("ISS-16226 AC-130: a report committed with the brief's commands gets no warning", () => {
    expect(readCloudRun("proof/hooked", { commands: ["git add -- vibe-main-sync-report.json && git commit -m result"] }).stderr).not.toContain("CLOUD_RESULT_COMMIT");
  });

  const lane = (exitCode: number) => ({ commit: "b".repeat(40), index: 0, part: 0, parts: 1,
    data: Buffer.from(JSON.stringify({ name: "main-sync-artifact", exitCode })).toString("base64") });
  it.each<[string, Change, boolean]>([
    ["a failed lane", { records: [lane(1)], summary: { laneCount: 4 } }, true],
    ["a passed lane", { records: [lane(0)], body: ended(1, "two stories differ") }, false],
  ])("ISS-16226 AC-127: a worker's message about %s decides nothing", (name, change, passed) => {
    const run = readCloudRun(`proof/says-${name.replaceAll(" ", "-")}`, change);
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout).passed).toBe(passed);
  });

  it("ISS-16226 AC-127: the pushed report also stands in for a missing result line", () => {
    const run = readCloudRun("proof/no-result-line", { line: false });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ passed: true, recoveredPublication: true, lanes: [{ name: "main-sync", exitCode: 0, passed: true }] });
  });
  it("ISS-16226 AC-127: a failed check without a result line does not pass", () => {
    const run = readCloudRun("proof/no-result-line-failed", { line: false, body: ended(3, "two stories differ") });
    expect(JSON.parse(run.stdout)).toMatchObject({ passed: false, lanes: [{ exitCode: 3, passed: false, firstError: expect.stringMatching(/failing check: .+ \(exit 3\)$/) }] });
  });
  it("ISS-16226 AC-127: a report for another witness without a result line is refused", () => {
    const run = readCloudRun("proof/no-result-line-foreign", { line: false,
      body: (published) => JSON.stringify({ ...published, witness: { ...witness, recipeSha256: "0".repeat(64) } }) });
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/another validation witness/);
  });

  // What earlier versions saved for a run whose lane message was missing.
  const refused = { passed: false, verification: "unverified", lanes: [{ name: "main-sync", exitCode: null, passed: false, verification: "unverified", notRun: "lane outcome is missing" }] };
  it.each<[string, object, boolean]>([
    ["once", { validationReport: refused }, true],
    ["twice", { validationReport: { ...refused, retryIncomplete: true }, previousValidationReport: refused }, true],
    ["without a result line", { validationReport: { ...refused, recoveredPublication: true, partial: true } }, false],
  ])("ISS-16226 AC-127: a saved run that was refused %s is read again and starts no run", (name, saved, line) => {
    const run = readCloudRun(`proof/saved-${name.replaceAll(" ", "-")}`, { saved, line });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ passed: true, runs: 1, lanes: [{ name: "main-sync", exitCode: 0, passed: true }] });
  });

  it("ISS-16226 AC-127: a report with a check that did not finish is refused", () => {
    const [command] = report.validation.commands;
    const expected = { witness, commands: [command!, { argv: ["pnpm", "second-check"] }], e2eLimitations: report.validation.e2eLimitations };
    expect(() => verifyRemoteReport(report, expected)).toThrow(/ran another matrix/);
    expect(() => verifyRemoteReport(report, { ...expected, commands: [command!] })).not.toThrow();
  });

  it.each<[string, Change, RegExp]>([
    ["a report that was never pushed", { pushed: false }, /result branch proof\/a-report-that-was-never-pushed is missing[\s\S]+Retry with/],
    ["a missing report file", { body: () => null }, /changes files outside the requested artifact/],
    ["a report that is cut off", { body: (report) => JSON.stringify(report).slice(0, -40) }, /artifact is not JSON/],
    ["a report with a damaged field", { body: lastCheck(() => ({ exitCode: null })) }, /Remote check report is damaged: validation\.commands\.\d+\.exitCode/],
    ["a check log that was changed", { body: lastCheck(() => ({ logText: "edited" })) }, /log does not match its digest/],
    ["a report for another commit", { body: (report) => JSON.stringify({ ...report, validation: { ...report.validation, headSha: "b".repeat(40) } }) }, /ran another commit/],
    ["a report for another tree", { body: (report) => JSON.stringify({ ...report, validation: { ...report.validation, treeSha: "b".repeat(40) } }) }, /names another tree/],
    ["a report for other inputs", { body: (report) => JSON.stringify({ ...report, validation: { ...report.validation, inputSha256: "0".repeat(64) } }) }, /other committed inputs/],
    ["a report for another witness", { body: (report) => JSON.stringify({ ...report, witness: { ...witness, transactionId: "22222222-2222-4222-8222-222222222222" } }) }, /another validation witness/],
    ["a report with no finished check", { body: withCommands((commands) => commands.slice(0, -1)) }, /is damaged: validation\.commands/],
    ["a result for another commit", { summary: { commit: "b".repeat(40) } }, /ran commit b{40}, not the requested/],
    ["a report file from another commit", { artifact: { commit: "b".repeat(40) } }, /not the requested commit's direct child/],
    ["a report file with another hash", { artifact: { sha256: "c".repeat(64) } }, /artifact SHA-256 differs/],
  ])("ISS-16226 AC-127: %s is refused", (name, change, refusal) => {
    const run = readCloudRun(`proof/${name.replaceAll(" ", "-")}`, change);
    expect(run.status, run.stdout).toBe(1);
    expect(run.stderr).toMatch(refusal);
    expect(run.stderr).toContain("session-1");
  });

  it.each<[string, number, string]>([
    ["failed", 3, "story one\n2 stories differ"],
    ["was killed", 1, "story one\nspawnSync pnpm ETIMEDOUT"],
  ])("ISS-16226 AC-127: a report with a check that %s does not pass, and names that check", (name, exitCode, logText) => {
    const run = readCloudRun(`proof/check-${name.replaceAll(" ", "-")}`, { body: ended(exitCode, logText) });
    expect(run.status, run.stderr).toBe(0);
    const command = report.validation.commands.at(-1)!.argv.join(" ");
    const result = JSON.parse(run.stdout);
    expect(result).toMatchObject({ passed: false, lanes: [{ name: "main-sync", exitCode, passed: false,
      firstError: `Remote check report has a failing check: ${command} (exit ${exitCode})`, stdoutTail: logText }] });
    expect(result.verification).toBeUndefined();
  });

  it("ISS-16226 AC-127: the brief asks for the report file and no lane message", () => {
    const run = spawnSync(process.execPath, ["--input-type=module", "-e",
      "import { readFileSync } from 'node:fs'; import { validationBrief } from './plugins/vibe/lib/vibe/scripts/cloud-worker.mjs'; console.log(JSON.stringify(validationBrief(JSON.parse(readFileSync(0, 'utf8')))));"],
    { cwd: join(bundleDirectory, "../../../../../../"), encoding: "utf8", timeout: 60_000, input: JSON.stringify({ provider: "claude", worktree: value.worktree,
      repository: "closedloop-ai/symphony-alpha", commit: witness.headSha, branch: "vibe/test", model: "fixture-model", claudeEnvironment: "env_01Fixture",
      lanes: [{ name: "main-sync" }], mainSync: { witness, tool: { commit: "a".repeat(40), ref: "refs/heads/main" } },
      resultArtifact: { path: "vibe-main-sync-report.json", branch: "proof/brief" } }) });
    expect(run.status, run.stderr).toBe(0);
    const brief = JSON.parse(run.stdout);
    expect(brief).not.toMatch(/VIBE_VALIDATION_LANE|lane object|laneCount/);
    for (const kept of ["VIBE_VALIDATION_RESULT", '"provenance"', '"status"', '"artifact" ({"path":"vibe-main-sync-report.json","branch":"proof/brief"']) expect(brief).toContain(kept);
  });

  it("a failed cloud check reaches the caller with its run, command and last output", () => {
    const turn = value.sourceTurn("build", undefined, { validation: witness });
    const opts = { branch: "vibe/test", model: "fixture-model", resultBranch: "proof/cloud-main-sync",
      tool: { commit: "a".repeat(40), ref: "refs/heads/main" } };
    const answer = (stdout: string) => (() => ({ status: 1, stdout })) as unknown as typeof spawnSync;
    try {
      const run = (stdout: string) => () => runCloudMainSync({ context: turn.context }, opts, answer(stdout));
      expect(run(JSON.stringify({ passed: false, sessionId: "cse_fixture", lanes: [{ name: "main-sync", passed: false, exitCode: 1,
        firstError: "main-sync check failed with exit 1: pnpm vibe storybook-diff", stderrTail: "story one\n2 stories differ" }] })))
        .toThrow(/\(session cse_fixture\): main-sync check failed with exit 1: pnpm vibe storybook-diff\nLast output:\nstory one\n2 stories differ$/);
      expect(run("")).toThrow(/report; its own error is printed above$/);
      const stopped = (() => ({ status: null, stdout: "", error: new Error("spawnSync node ETIMEDOUT") })) as unknown as typeof spawnSync;
      expect(() => runCloudMainSync({ context: turn.context }, opts, stopped)).toThrow(/report: spawnSync node ETIMEDOUT$/);
    } finally { turn.finish(); }
  });
});

// The remote-slot report cases, moved whole from main-sync.test.ts (ISS-14882: that file stays under its line count).
describe("production main-sync publication CLIs", () => {
  // One captured, pushed session serves every case: no refusal writes, the tamper case restores what it recorded, the
  // unbarred admission case runs before the barred-host cases, and the barred acceptance, which records the proof, runs last.
  describe("a captured session with a remote-slot report", () => {
    let shared: { value: ReturnType<typeof syncFixture>; report: ReturnType<typeof remoteSlotReport> };
    const ambientFleetHome = process.env.FLEET_HOME;
    beforeAll(() => {
      process.env.FLEET_HOME = fleetHome("");
      const value = syncFixture();
      value.git(["push", "origin", "HEAD:refs/heads/vibe/test"]);
      captureMain(value);
      const source = value.sourceTurn();
      try { shared = { value, report: remoteSlotReport(value, source.context) }; } finally { source.finish(); }
    });
    afterAll(() => {
      if (ambientFleetHome === undefined) delete process.env.FLEET_HOME; else process.env.FLEET_HOME = ambientFleetHome;
      shared?.value.cleanup();
    });
    const receiptFile = () => join(shared.value.metadata, "vibe-main-sync.json");
    type Context = ReturnType<typeof shared.value.sourceTurn>["context"];
    const refusesAll = (cases: [((context: Context) => Context) | undefined, unknown, RegExp, Record<string, unknown>?][]) => {
      const source = shared.value.sourceTurn();
      try {
        for (const [change, report, refusal, extra] of cases) {
          expect(() => recordRemoteMainSync({ context: change ? change(source.context) : source.context, report, ...extra })).toThrow(refusal);
        }
      } finally { source.finish(); }
      expect(JSON.parse(readFileSync(receiptFile(), "utf8")).validation).toBeUndefined();
    };
    it("refuses another tree, other inputs, a failing check, no host or a blank host", () => {
      const { report } = shared;
      const [first, ...rest] = report.validation.commands;
      refusesAll([
        [undefined, { ...report, validation: { ...report.validation, treeSha: shared.value.baseCommit } }, /another tree/],
        [undefined, { ...report, validation: { ...report.validation, inputSha256: "0".repeat(64) } }, /other committed inputs/],
        [undefined, { ...report, validation: { ...report.validation, commands: [{ ...first!, exitCode: 1 }, ...rest] } }, /failing check/],
        [undefined, { ...report, host: "" }, /too_small|at least/i],
        [undefined, { ...report, host: "   " }, /too_small|at least/i],
      ]);
    });
    it("refuses a partial or extra check set, another argv or another E2E limitation list", () => {
      const { report } = shared;
      const [first, ...rest] = report.validation.commands;
      refusesAll([
        [undefined, { ...report, validation: { ...report.validation, commands: rest } }, /another matrix|too_small/],
        [undefined, { ...report, validation: { ...report.validation, commands: [...report.validation.commands, first!] } }, /another matrix/],
        [undefined, { ...report, validation: { ...report.validation, commands: [{ ...first!, argv: ["pnpm", "other"] }, ...rest] } }, /another matrix/],
        [undefined, { ...report, validation: { ...report.validation, e2eLimitations: [{ argv: ["pnpm", "e2e"], reason: "remote" }] } }, /another matrix/],
      ]);
    });
    it("refuses a context or input naming another transaction", () => {
      refusesAll([
        [(context) => ({ ...context, mainSyncTransactionId: "22222222-2222-4222-8222-222222222222" }), shared.report, /differs: mainSyncTransactionId/],
        [undefined, shared.report, /transaction context changed/, { transactionId: "11111111-1111-4111-8111-111111111111" }],
      ]);
      const publisher = shared.value.start("create");
      try { expect(() => admitMainSyncRequest({ context: publisher.context })).toThrow(/validation proof is missing or stale/); }
      finally { publisher.finish(); }
    });
    it("refuses a well-shaped remote report without authenticated command artifacts", () => {
      const source = shared.value.sourceTurn();
      try {
        expect(() => recordRemoteMainSync({ context: source.context, report: shared.report })).toThrow(/no authenticated command artifacts/);
      }
      finally { source.finish(); }
      const proof = JSON.parse(readFileSync(receiptFile(), "utf8"));
      expect(proof.validation).toBeUndefined();
      const publisher = shared.value.start("create");
      try {
        expect(() => admitMainSyncRequest({ context: publisher.context })).toThrow(/validation proof is missing or stale/);
      } finally { publisher.finish(); }
    });
    it("refuses a legacy stored remote receipt until canonical local validation replaces it", () => {
      const receipt = JSON.parse(readFileSync(receiptFile(), "utf8"));
      const reportFile = join(shared.value.metadata, `vibe-main-sync-${receipt.transactionId}-remote.json`);
      const bytes = JSON.stringify(shared.report);
      writeFileSync(reportFile, bytes);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      receipt.validation = { headSha: shared.value.git(["rev-parse", "HEAD"]), treeSha: shared.report.validation.treeSha,
        inputSha256: shared.report.validation.inputSha256, checkedAt: shared.report.validation.checkedAt,
        e2eLimitations: shared.report.validation.e2eLimitations,
        commands: shared.report.validation.commands.map((command) => ({ ...command, log: reportFile, sha256,
          remote: { host: shared.report.host, commit: shared.report.validation.headSha, logSha256: command.sha256 } })) };
      writeFileSync(receiptFile(), JSON.stringify(receipt));
      const publisher = shared.value.start("create");
      try { expect(() => admitMainSyncRequest({ context: publisher.context })).toThrow(/validation proof is missing or stale/); }
      finally { publisher.finish(); }
    });
    // A barred host ran the recipe through the fleet's heavy slot on a proof ref of this exact commit (AC-1).
    const barredReport = (context: Context) => {
      const sync = syncContext({ context }, "validate");
      const receipt = requireSyncReceipt(sync);
      const head = shared.value.git(["rev-parse", "HEAD"]);
      const remote = shared.report.validation;
      return { ...shared.report, witness: { operation: "main-sync-validate", transactionId: receipt.transactionId, headSha: head,
        treeSha: remote.treeSha, inputSha256: remote.inputSha256, recipeSha256: recipeIdentity(checkRecipe(sync, receipt)) },
        validation: { ...remote, headSha: head, commands: remote.commands.map((command, index) => ({ ...command, logText: `remote log ${index}` })) } };
    };
    const barred = <T>(work: () => T) => {
      process.env.LOCAL_HEAVY_BARRED = "1";
      try { return work(); } finally { delete process.env.LOCAL_HEAVY_BARRED; }
    };
    it.each([0, 3])("AC-2: on a barred host malformed reports are refused (cases starting at %s)", (firstCase) => {
      const before = readFileSync(receiptFile(), "utf8");
      const source = shared.value.sourceTurn();
      try {
        const report = barredReport(source.context);
        const [first, ...rest] = report.validation.commands;
        const cases: [unknown, RegExp][] = [
          [{ ...report, validation: { ...report.validation, headSha: shared.report.validation.headSha } }, /another commit than committed HEAD/],
          [{ ...report, validation: { ...report.validation, treeSha: shared.value.baseCommit } }, /another tree/],
          [{ ...report, witness: { ...report.witness, recipeSha256: "0".repeat(64) } }, /another validation witness/],
          [{ ...report, witness: { ...report.witness, transactionId: "11111111-1111-4111-8111-111111111111" } }, /another validation witness/],
          [{ ...report, witness: undefined }, /another validation witness/],
          [{ ...report, validation: { ...report.validation, commands: [{ ...first!, logText: "edited" }, ...rest] } }, /log does not match its digest/],
        ];
        barred(() => { for (const [bad, refusal] of cases.slice(firstCase, firstCase + 3)) expect(() => recordRemoteMainSync({ context: source.context, report: bad })).toThrow(refusal); });
      } finally { source.finish(); }
      expect(readFileSync(receiptFile(), "utf8"), "a refused report leaves the receipt as it was").toBe(before);
    });
    it("AC-2: a fleet config that does not bar this host decides before LOCAL_HEAVY_BARRED=1 in the environment", () => {
      const before = readFileSync(receiptFile(), "utf8");
      const home = process.env.FLEET_HOME;
      process.env.FLEET_HOME = fleetHome("LOCAL_HEAVY_BARRED=0\n");
      const source = shared.value.sourceTurn();
      try {
        const report = barredReport(source.context);
        barred(() => expect(() => recordRemoteMainSync({ context: source.context, report })).toThrow(/no authenticated command artifacts/));
      } finally { source.finish(); process.env.FLEET_HOME = home; }
      expect(readFileSync(receiptFile(), "utf8")).toBe(before);
    });
    it.each([false, true])("AC-1: an unbound chat uses the program that registers its worktree (registered=%s)", (registered) => {
      const before = readFileSync(receiptFile(), "utf8");
      const home = process.env.FLEET_HOME;
      const bindings = join(process.env.HOME!, ".vibe-hook-scope", "fleet-binding");
      const fleet = fleetHome("LOCAL_HEAVY_BARRED=1\n");
      mkdirSync(join(fleet, "programs", "p"), { recursive: true });
      mkdirSync(bindings, { recursive: true });
      writeFileSync(join(bindings, "orchestrator.json"), JSON.stringify({ chat: "orchestrator", home: fleet, program: "p" }));
      const register = (worktree: string) => writeFileSync(join(fleet, "programs", "p", "board.json"), JSON.stringify({ writers: { w: { worktree } } }));
      delete process.env.FLEET_HOME;
      const source = shared.value.sourceTurn();
      try {
        const report = barredReport(source.context);
        const otherHead = { ...report, validation: { ...report.validation, headSha: shared.report.validation.headSha } };
        const remote = { fleetDir: fleet, owner: "w", proofWorktree: join(fleet, "proof") };
        register(registered ? shared.value.worktree : join(fleet, "elsewhere"));
        expect(() => recordRemoteMainSync({ context: source.context, report: otherHead })).toThrow(
          registered ? /another commit than committed HEAD/ : /no authenticated command artifacts/);
        if (registered) expect(() => runFleetMainSync({ context: source.context }, remote)).toThrow(/Fleet main-sync validation did not finish/);
      } finally {
        source.finish();
        process.env.FLEET_HOME = home;
        rmSync(join(bindings, "orchestrator.json"));
      }
      expect(readFileSync(receiptFile(), "utf8")).toBe(before);
    });
    it("AC-1: the fleet output reader accepts long logs and the public CLI refuses detached reports", () => {
      const before = readFileSync(receiptFile(), "utf8");
      const source = shared.value.sourceTurn();
      try {
        const report = barredReport(source.context);
        const big = { ...report, validation: { ...report.validation, commands: report.validation.commands.map((command, index) =>
          (index === 0 ? { ...command, logText: LONG_LOG, sha256: createHash("sha256").update(LONG_LOG).digest("hex") } : command)) } };
        const file = join(fleetHome(""), "report.json");
        writeFileSync(file, REPORT_PREFIX + " " + JSON.stringify(big) + "\n");
        expect(readFleetMainSyncReport(file).validation.commands[0]?.logText).toBe(LONG_LOG);
        const result = spawnSync(process.execPath, [join(bundleDirectory, "../vibe-sessions.mjs"), "main-sync-record-remote",
          "--worktree", shared.value.worktree, "--report", file], { input: JSON.stringify({ context: source.context }),
          cwd: shared.value.worktree, encoding: "utf8", timeout: 20000,
          env: { ...process.env, PATH: `${shared.value.bin}:${process.env.PATH}`, LOCAL_HEAVY_BARRED: "0" } });
        expect(result.status, result.stdout).toBe(1);
        expect(String(JSON.parse(result.stdout).error)).toMatch(/standalone report cannot establish fleet transport provenance/i);
      } finally { source.finish(); }
      expect(readFileSync(receiptFile(), "utf8")).toBe(before);
    });
    it("AC-1 AC-2: on a barred host a report bound to the witness, the exact HEAD and its logs is accepted and admits publication; unbarred it is still refused", () => {
      const source = shared.value.sourceTurn();
      try {
        const report = barredReport(source.context);
        expect(() => recordRemoteMainSync({ context: source.context, report })).toThrow(/no authenticated command artifacts/);
        expect(JSON.parse(readFileSync(receiptFile(), "utf8")).validation?.commands?.[0]?.log ?? "").not.toMatch(/-remote-0\.log$/);
        const accepted = barred(() => recordRemoteMainSync({ context: source.context, report }));
        expect(accepted).toBeTruthy();
      } finally { source.finish(); }
      const proof = JSON.parse(readFileSync(receiptFile(), "utf8"));
      expect(proof.validation.headSha).toBe(shared.value.git(["rev-parse", "HEAD"]));
      expect(proof.validation.commands[0].remote).toEqual({ host: "fleet-remote", commit: proof.validation.headSha,
        logSha256: createHash("sha256").update("remote log 0").digest("hex") });
      expect(readFileSync(proof.validation.commands[0].log, "utf8")).toBe("remote log 0");
      // The authenticated remote receipt passes validation. The normal push records publication for dispatch-inputs.
      const publisher = shared.value.start("create");
      try {
        expect(() => admitMainSyncRequest({ context: publisher.context })).toThrow(/validated result is not published/);
        const pushed = invokeSync(shared.value, "push", publisher.context);
        expect(pushed.status, pushed.stderr).toBe(0);
        const request = invokeSync(shared.value, "request", publisher.context);
        expect(request.status, request.stderr).toBe(0);
        expect(request.json).toMatchObject({ requestId: expect.any(String), workflow: expect.any(String) });
      }
      finally { publisher.finish(); }
    });
  });
});

describe("ISS-14225 preview creation with no local transaction", () => {
  let value: ReturnType<typeof syncFixture>;
  let exported: ReturnType<typeof remotePreviewEvidence>;

  beforeAll(() => {
    value = syncFixture();
    captureMain(value, "build");
    const source = value.sourceTurn("build");
    try { expect(invokeSync(value, "validate", source.context).status).toBe(0); }
    finally { source.finish(); }
    exported = remotePreviewEvidence(value.worktree);
    rmSync(join(value.metadata, "vibe-main-sync.json"));
  });
  afterAll(() => value?.cleanup());

  it("admits an exact pushed result from fleet validation and rejects mismatched identities", () => {
    const oldHome = process.env.FLEET_HOME;
    const home = fleetHome("");
    const program = join(home, "programs", "preview");
    mkdirSync(program, { recursive: true });
    const board = join(program, "board.json");
    const proofWorktree = join(program, "registered-proof");
    process.env.FLEET_HOME = home;
    const publisher = value.start("create");
    try {
      const request = { context: publisher.context, remoteProofWorktree: value.worktree };
      expect(() => admitMainSyncRequest(request, () => exported)).toThrow(/published branch head/);
      // The fixture's bare origin already has this commit from its main ref; set the published ref locally.
      value.git(["--git-dir", value.origin, "update-ref", "refs/heads/vibe/test", exported.headSha]);
      for (const key of ["headSha", "treeSha", "inputSha256", "owner", "branch"] as const) {
        expect.soft(() => admitMainSyncRequest(request, () => ({ ...exported, [key]: "0".repeat(exported[key].length) })), key)
          .toThrow(/another session or committed result/);
      }
      expect(admitMainSyncRequest(request, (_value, checkout, head) => {
        expect(checkout).toBe(value.worktree);
        expect(head).toBe(exported.headSha);
        return exported;
      })).toMatchObject({ headSha: exported.headSha, transactionId: exported.transactionId, alreadyPublished: false });
      expect(() => admitMainSyncRequest({ context: publisher.context }, () => exported)).toThrow(/--proof-worktree/);
      writeFileSync(board, JSON.stringify({ writers: {
        owner: { worktree: value.worktree, branch: "vibe/test" },
        verifier: { worktree: proofWorktree, branch: "vibe/test", where: "remote" },
      } }));
      const automatic = admitMainSyncRequest({ context: publisher.context }, (_value, checkout, head) => {
        expect(checkout).toBe(proofWorktree);
        expect(head).toBe(exported.headSha);
        return exported;
      });
      expect(automatic.headSha).toBe(exported.headSha);
      const override = admitMainSyncRequest(request, (_value, checkout) => {
        expect(checkout).toBe(value.worktree);
        return exported;
      });
      expect(override.headSha).toBe(exported.headSha);
      expect(() => readFileSync(join(value.metadata, "vibe-main-sync.json"))).toThrow(/ENOENT/);
      expect(() => pushMainSync({ context: publisher.context })).toThrow(/no fresh main-sync transaction/);
    } finally {
      publisher.finish();
      if (oldHome === undefined) delete process.env.FLEET_HOME;
      else process.env.FLEET_HOME = oldHome;
    }
  });
});

describe("main-sync route advice", () => {
  it.each(["validate", "inputs", "automatic-remote", "capture-remote", "remote-on-unbarred", "unregistered"] as const)("uses the supported continuation for %s", (action) => {
    const value = syncFixture();
    const oldHome = process.env.FLEET_HOME;
    const oldPath = process.env.PATH;
    const home = fleetHome("");
    const fleetDir = join(home, "programs", "feature");
    mkdirSync(fleetDir, { recursive: true });
    writeFileSync(join(fleetDir, "board.json"), JSON.stringify({ writers: { writer: {
      worktree: action === "unregistered" ? join(home, "earlier-ticket") : value.worktree } } }));
    writeFileSync(join(fleetDir, "config.env"), `LOCAL_HEAVY_BARRED=${action === "remote-on-unbarred" ? "0" : "1"}\n`);
    process.env.FLEET_HOME = home;
    writeFileSync(join(home, "current"), "feature\n");
    try {
      if (action === "capture-remote") prismaInputFixture(value);
      captureMain(value);
      process.env.PATH = `${value.bin}:${oldPath}`;
      const turn = value.sourceTurn();
      try {
        const context = { context: turn.context };
        if (action === "inputs") expect(prepareMainSyncInputs(context).validationWitness).toBeTruthy();
        else if (action === "validate") expect(validateMainSync(context).publicationReady).toBe(true);
        else if (action === "unregistered") {
          const proofWorktree = join(fleetDir, "proof");
          for (const run of [() => validateMainSync(context, { proofWorktree }), () => prepareMainSyncInputs(context, undefined, { proofWorktree })]) {
            expect(run).toThrow(/no fleet program registers this worktree, so --fleet-dir and --fleet-owner could not be found/);
          }
          return;
        } else if (action !== "remote-on-unbarred") {
          const argvFile = join(home, "remote-argv");
          const proofWorktree = join(fleetDir, "proof");
          writeFileSync(join(value.bin, "bash"), `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2))); process.exit(19);\n`,
            { mode: 0o700 });
          const capture = action === "capture-remote";
          if (capture) {
            expect(() => prepareMainSyncInputs(context, undefined, { proofWorktree })).toThrow("Fleet pristine input measurement did not finish (19)");
            expect(JSON.parse(readFileSync(argvFile, "utf8")).slice(1, 7)).toEqual([fleetDir, "remote", "slot", "medium", "writer", proofWorktree]);
          } else {
            expect(() => validateMainSync(context, { proofWorktree })).toThrow("Fleet main-sync validation did not finish (19)");
            expect(JSON.parse(readFileSync(argvFile, "utf8")).slice(1, 7)).toEqual([fleetDir, "remote", "slot", "heavy", "writer", proofWorktree]);
          }
        }
        else {
          // The fake child answers like the proof checkout, so the report must be recorded without a barred host.
          writeFileSync(join(value.bin, "bash"), `#!${process.execPath}\nconst r = JSON.parse(Buffer.from(process.argv.at(-1), "base64").toString());
const digest = require("node:crypto").createHash("sha256").update("remote log").digest("hex");
const { headSha, treeSha, inputSha256 } = r.witness;
console.log(${JSON.stringify(REPORT_PREFIX)} + " " + JSON.stringify({ host: "fleet-remote", witness: r.witness, validation: { headSha, treeSha, inputSha256,
  checkedAt: new Date().toISOString(), e2eLimitations: r.e2eLimitations,
  commands: r.commands.map((c, i) => ({ ...c, exitCode: 0, log: "remote-" + i + ".log", sha256: digest, logText: "remote log" })) } }));\n`, { mode: 0o700 });
          expect(runFleetMainSync(context, { fleetDir, owner: "writer", proofWorktree: join(fleetDir, "proof") }).publicationReady).toBe(true);
          expect(JSON.parse(readFileSync(join(value.metadata, "vibe-main-sync.json"), "utf8")).validation.commands[0].remote.host).toBe("fleet-remote");
          return;
        }
      } finally { turn.finish(); }
      const saved = readFileSync(join(value.metadata, "vibe-policy-advisories.jsonl"), "utf8");
      const operation = action === "inputs" || action === "capture-remote" ? "main-sync-inputs" : "main-sync-record-remote";
      const proof = action === "automatic-remote" || action === "capture-remote" ? join(fleetDir, "proof") : "<proof-worktree>";
      expect(saved).toContain("MAIN_SYNC_REMOTE_ROUTE");
      expect(saved).toContain(`vibe-sessions.mjs ${operation} --worktree '${value.worktree}' --fleet-dir '${fleetDir}' --fleet-owner 'writer' --proof-worktree '${proof}'`);
    } finally {
      if (oldHome === undefined) delete process.env.FLEET_HOME; else process.env.FLEET_HOME = oldHome;
      process.env.PATH = oldPath;
      value.cleanup();
    }
  });
});

it("routes full main-sync through medium only for an entirely targeted recipe", () => {
  const value = syncFixture();
  const fleetDir = fleetHome("LOCAL_HEAVY_BARRED=1\n");
  const savedHome = process.env.FLEET_HOME;
  const savedPath = process.env.PATH;
  process.env.FLEET_HOME = fleetDir;
  try {
    writeFileSync(join(value.metadata, "vibe-session.json"), JSON.stringify({ ...value.record, provider: { state: "none" } }));
    const testFile = "fixture.test.ts";
    value.write("AGENTS.md", `Run tests with \`pnpm exec vitest run ${testFile}\`.\n`);
    value.write(testFile, "export {};\n");
    value.git(["add", "AGENTS.md", testFile]);
    value.git(["commit", "-m", "Select a targeted handoff check"]);
    captureMain(value, "handoff");
    const turn = value.sourceTurn("handoff", undefined, { capabilities: [] });
    try {
      const argvFile = join(fleetDir, "argv.json");
      const proofWorktree = join(fleetDir, "proof");
      process.env.PATH = `${value.bin}:${savedPath}`;
      writeFileSync(join(value.bin, "bash"), `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2))); process.exit(19);\n`,
        { mode: 0o700 });
      expect(() => runFleetMainSync({ context: turn.context }, { fleetDir, owner: "writer", proofWorktree }))
        .toThrow("Fleet main-sync validation did not finish (19)");
      expect(JSON.parse(readFileSync(argvFile, "utf8")).slice(1, 7)).toEqual([fleetDir, "remote", "slot", "medium", "writer", proofWorktree]);
    } finally { turn.finish(); }
  } finally {
    if (savedHome === undefined) delete process.env.FLEET_HOME; else process.env.FLEET_HOME = savedHome;
    process.env.PATH = savedPath;
    value.cleanup();
  }
});
