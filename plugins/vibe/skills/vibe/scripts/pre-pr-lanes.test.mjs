import { fleetSlotFor } from "../../../lib/vibe/scripts/fleet-slot-classifier.mjs";
import { fleetSlotRefusal, hasAdmittedFleetSlot, readSlotProcessStart } from "../../../lib/vibe/scripts/owned-state.mjs";
import { compareLaneFailures, laneFailures, matchesRecordedMainFailures } from "./pre-pr-lanes-failures.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { bindProvider, PROVIDER_BINDING } from "./test-fixtures.mjs";
import { fleetLaneInvocation, lanePreflightProblem, NOT_RUN_NO_DESKTOP_HARNESS, NOT_RUN_NO_IDENTITY, stagingIdentity, hasStagingE2eIdentity, hasDisplaylessElectronHarness, isDesktopE2eLane, isWebE2eLane, missingLanes, notRunLanes, reportLanes, sharedMainFailures, targetedE2eCoverage, targetedRecord, verifiedMainFailureEvidence } from "./pre-pr-lanes.mjs";
import { desktopHarnessFixture, git, makeHome, passingPnpmPath, targetedWitnessFixture, witnessArgs } from "./test-fixtures.mjs";
import { graphSelectionFromItem } from "./lane-graph.mjs";
import { execFile, spawn, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import "../../../lib/vibe/scripts/test-slot-isolation.mjs";

const { sourceIdentity } = await vibeCore("lib/vibe/scripts/tested-head.mjs");
// A suite run from a launched reviewer or verifier must not hand that role to the scripts it spawns.
delete process.env.VIBE_LAUNCHED_AGENT;

// The ClosedLoop provider's staging identity key, as a session it is bound to reads it.
const STAGING_IDENTITY_KEY = stagingIdentity(PROVIDER_BINDING).key;

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "pre-pr-lanes.mjs");
const REPORT = [
  "IN THE TURBO GRAPH: 1 packages, dependents included:",
  "    pnpm --filter @repo/app test",
  "",
  "OUTSIDE THE TURBO GRAPH: 2 lane(s).",
  "    pnpm test:desktop-renderer      (3 changed path(s) under apps/desktop/src/renderer)",
  "    DESKTOP_E2E_SPECS='e2e/branches-grid.spec.ts e2e/it'\\''s.spec.ts' DESKTOP_E2E_PROJECTS='desktop' pnpm --filter desktop test:e2e (1 changed path(s) in e2e-test.yml's desktop_e2e filter)",
  "      CI runs it whole, the selector widened.",
  "",
].join("\n");
const DESKTOP_E2E = "DESKTOP_E2E_SPECS='e2e/branches-grid.spec.ts e2e/it'\\''s.spec.ts' DESKTOP_E2E_PROJECTS='desktop' pnpm --filter desktop test:e2e";
// The Desktop lane is required only where the displayless Linux harness exists (ISS-13321).
const HARNESS = hasDisplaylessElectronHarness();

test("every lane the report names is required, e2e lanes and lanes with the step's variables included (#9116 merged with Desktop E2E reds)", () => {
  assert.deepEqual(reportLanes(REPORT), ["pnpm --filter @repo/app test", "pnpm test:desktop-renderer", DESKTOP_E2E]);
  assert.deepEqual(reportLanes("No paths changed against origin/main; there is nothing to cover.\n"), []);
  assert.equal(reportLanes("something went wrong\n"), null, "an unreadable report is never read as no lanes");
});

test("a selected lane needs a passing record at the source it exercises", () => {
  const lanes = ["pnpm test:desktop-renderer"];
  assert.deepEqual(missingLanes(lanes, [], { laneKey: "scope1" }), lanes);
  assert.deepEqual(missingLanes(lanes, [{ command: lanes[0], head: "h0", laneKey: "scope1", result: "pass" }], { laneKey: "scope1" }), [], "a later head preserves the same changed-file scope");
  assert.deepEqual(missingLanes(lanes, [{ command: lanes[0], head: "h1", laneKey: "scope0", result: "pass" }], { laneKey: "scope1" }), lanes, "a different changed-file scope");
  assert.deepEqual(missingLanes(lanes, [{ command: lanes[0], head: "h1", laneKey: "scope1", result: "fail" }], { laneKey: "scope1" }), lanes, "a failing run");
});

test("the PR-open check refuses a diff naming desktop-renderer with no recorded run (pre-PR Vitest lanes ruling)", (t) => {
  const { root, home, cleanup } = makeHome("vibe-pre-pr-lanes-");
  t.after(cleanup);
  const worktree = path.join(root, "wt");
  git(root, ["init", "--quiet", "--initial-branch=main", worktree], home);
  writeFileSync(path.join(worktree, "README.md"), "base docs\n");
  git(worktree, ["add", "README.md"], home);
  git(worktree, ["commit", "--quiet", "-m", "base"], home);
  const report = path.join(root, "lanes.txt");
  writeFileSync(report, REPORT);
  const env = { ...process.env, HOME: home, PATH: passingPnpmPath(root) };
  const harnessEnv = desktopHarnessFixture(root, env);
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: ["witness", "run"].includes(args[0]) ? harnessEnv : env });
  const refused = run("check", "--worktree", worktree, "--report", report);
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /^MISSING-LANE pnpm test:desktop-renderer:/m);
  assert.match(refused.stdout, HARNESS ? /^MISSING-LANE DESKTOP_E2E_SPECS=.* pnpm --filter desktop test:e2e:/m : /^NOT-RUN-LANE DESKTOP_E2E_SPECS=.* pnpm --filter desktop test:e2e \(no displayless Linux Electron harness/m);
  const unruledSkip = run("check", "--worktree", worktree, "--report", report, "--skip", "test:e2e");
  assert.notEqual(unruledSkip.status, 2, "a skip with no ruling warns and the check runs");
  assert.match(unruledSkip.stderr, /^Warning \[LANE_SKIP_UNRULED\]: --skip test:e2e waives lanes with no --skip-ruling\. Suggested route: /m);
  assert.match(unruledSkip.stderr, /^VIBE_POLICY_ADVISORY \{.*"code":"LANE_SKIP_UNRULED".*"recorded":true/m);
  assert.match(unruledSkip.stdout, /^SKIPPED-LANE DESKTOP_E2E_SPECS=.* \(no operator ruling recorded\)$/m);
  const skipAdvisories = path.join(worktree, ".git", "vibe-policy-advisories.jsonl");
  assert.deepEqual(readFileSync(skipAdvisories, "utf8").trim().split("\n").map((line) => JSON.parse(line).code), ["LANE_SKIP_UNRULED"]);
  const waived = run("check", "--worktree", worktree, "--report", report, "--skip", "test:e2e", "--skip-ruling", "deadline mode, operator, 2026-10-22, rulings.md");
  assert.match(waived.stdout, /^SKIPPED-LANE DESKTOP_E2E_SPECS=.* \(deadline mode, operator, 2026-10-22, rulings.md\)$/m);
  const rulings = path.join(root, "rulings.md");
  writeFileSync(rulings, "## R-TARGETED-TESTS (operator, 2026-10-23)\n- Run the diff-targeted tests and carry other test lanes to CI.\n");
  writeFileSync(path.join(worktree, ".git", "vibe-session.json"), JSON.stringify({ branch: "main" }));
  const targeted = run("check", "--worktree", worktree, "--report", report, "--targeted", "@repo/app",
    "--targeted-ruling-id", "R-TARGETED-TESTS", "--targeted-ruling-source", "rulings", "--rulings", rulings);
  assert.equal(targeted.status, 1);
  assert.match(targeted.stdout, /^MISSING-LANE pnpm --filter @repo\/app test:/m);
  assert.match(targeted.stdout, /^RULED-LANE pnpm test:desktop-renderer \(R-TARGETED-TESTS, rulings:/m);
  assert.doesNotMatch(targeted.stdout, /^MISSING-LANE pnpm test:desktop-renderer:/m);
  const ruledRecords = JSON.parse(readFileSync(path.join(worktree, ".git", "vibe-lane-results.json"), "utf8"));
  assert.ok(ruledRecords.some((row) => row.command === "pnpm test:desktop-renderer" && row.result === "not-run"
    && row.ruling === "R-TARGETED-TESTS" && row.rulingSource === "rulings"));
  git(worktree, ["commit", "--allow-empty", "--quiet", "-m", "sync to a new head"], home);
  const carried = run("check", "--worktree", worktree, "--report", report);
  assert.match(carried.stdout, /^RULED-LANE pnpm test:desktop-renderer .*left to CI/m);
  assert.doesNotMatch(carried.stdout, /^MISSING-LANE pnpm test:desktop-renderer:/m);
  writeFileSync(rulings, "## R-TARGETED-TESTS (operator, 2026-10-23)\nWithdrawn.\n");
  assert.match(run("check", "--worktree", worktree, "--report", report).stdout, /^MISSING-LANE pnpm test:desktop-renderer:/m);
  writeFileSync(rulings, "## R-TARGETED-TESTS (orchestrator, 2026-10-23)\n- Run targeted tests.\n");
  const unruled = run("check", "--worktree", worktree, "--report", report, "--targeted", "@repo/app",
    "--targeted-ruling-id", "R-TARGETED-TESTS", "--targeted-ruling-source", "rulings", "--rulings", rulings);
  assert.equal(unruled.status, 1);
  assert.match(unruled.stderr, /Warning \[LANE_TARGETED_RULING_UNVERIFIED\]/);
  assert.match(unruled.stdout, /^MISSING-LANE pnpm test:desktop-renderer:/m);
  assert.match(readFileSync(skipAdvisories, "utf8"), /"code":"LANE_TARGETED_RULING_UNVERIFIED"/);
  assert.match(unruled.stderr, /orchestrator direction, not an operator ruling/);
  writeFileSync(rulings, "## R-TARGETED-TESTS (operator, 2026-10-23)\nSkip the frozen story check.\n");
  const frozenOnly = run("check", "--worktree", worktree, "--report", report, "--targeted", "@repo/app",
    "--targeted-ruling-id", "R-TARGETED-TESTS", "--targeted-ruling-source", "rulings", "--rulings", rulings);
  assert.doesNotMatch(frozenOnly.stdout, /^RULED-LANE/m);
  assert.match(frozenOnly.stdout, /^MISSING-LANE pnpm test:desktop-renderer:/m);

  const head = git(worktree, ["rev-parse", "HEAD"], home).trim();
  for (const args of [
    [],
    ["--targeted-ruling-id", "R-TARGETED-TESTS", "--targeted-ruling-source", "rulings", "--rulings", rulings],
  ]) {
    writeFileSync(rulings, "## R-TARGETED-TESTS (operator, 2026-10-23)\n- Run targeted tests.\n");
    const fallback = run("check", "--worktree", worktree, "--report", report, "--targeted", "no-such-lane", ...args);
    assert.equal(fallback.status, 1);
    assert.match(fallback.stderr, /VIBE_POLICY_ADVISORY .*"recorded":true/);
    assert.match(fallback.stdout, /^MISSING-LANE pnpm test:desktop-renderer:/m);
  }
  const unverified = run("record", "--worktree", worktree, "--head", head, "--report", report,
    "--command", "pnpm test:desktop-renderer", "--result", "pass", "--targeted-specs", '["e2e/example.spec.ts"]');
  assert.equal(unverified.status, 0, unverified.stdout + unverified.stderr);
  assert.match(unverified.stderr, /VIBE_POLICY_ADVISORY .*LANE_TARGETED_UNVERIFIED.*"recorded":true/);
  const rows = JSON.parse(readFileSync(path.join(worktree, ".git", "vibe-lane-results.json"), "utf8"));
  assert.ok(rows.some(row => row.command === "pnpm test:desktop-renderer" && row.result === "unverified" && row.reason.includes("graph proof")));
  for (const lane of reportLanes(REPORT)) assert.equal(run("record", "--worktree", worktree, "--head", head, "--command", lane, "--result", "pass", "--report", report, ...witnessArgs(run, worktree, head, lane)).status, 0);
  assert.equal(run("check", "--worktree", worktree, "--report", report).status, 0);
  writeFileSync(path.join(worktree, "README.md"), "docs\n");
  git(worktree, ["add", "README.md"], home);
  git(worktree, ["commit", "--quiet", "-m", "docs"], home);
  const none = path.join(root, "impact-none.json");
  writeFileSync(none, JSON.stringify({ lastQa: { boundary: head }, evidence: { screens: [] }, graphImporters: { importers: {} },
    featureMap: { entries: [] }, laneSelections: { files: { "unchanged.test.ts": ["pnpm test:desktop-renderer"] } }, config: { docs: [] } }));
  assert.equal(run("check", "--worktree", worktree, "--impact", none).status, 0, "an unrelated commit selects no local lane");
  writeFileSync(none, JSON.stringify({ lastQa: { boundary: git(worktree, ["rev-parse", "HEAD"], home) }, evidence: { screens: [] },
    graphImporters: { importers: {} }, featureMap: { entries: [] }, laneSelections: { files: { "unchanged.test.ts": ["pnpm test"] } }, config: { docs: [] } }));
  assert.equal(run("check", "--worktree", worktree, "--impact", none).status, 2, "HEAD is not a recorded prior-QA boundary");
  const testFile = "changed.test.ts";
  writeFileSync(path.join(worktree, testFile), "export const changed = true;\n");
  git(worktree, ["add", testFile], home);
  git(worktree, ["commit", "--quiet", "-m", "test"], home);
  const selected = path.join(root, "impact-lanes.json");
  writeFileSync(selected, JSON.stringify({ outcome: "None", lanes: [], lastQa: { boundary: head }, evidence: { screens: [] }, graphImporters: { importers: {} },
    featureMap: { entries: [] }, laneSelections: { files: { [testFile]: ["pnpm test:desktop-renderer"] } }, config: { docs: [] } }));
  assert.equal(run("check", "--worktree", worktree, "--impact", selected).status, 1, "caller outcome is ignored and the selected lane still needs evidence");
  const later = git(worktree, ["rev-parse", "HEAD"], home).trim();
  assert.equal(run("record", "--worktree", worktree, "--head", later, "--command", "pnpm test:desktop-renderer", "--result", "pass", "--impact", selected,
    ...witnessArgs(run, worktree, later, "pnpm test:desktop-renderer")).status, 0);
  git(worktree, ["commit", "--quiet", "--allow-empty", "-m", "docs only"], home);
  assert.equal(run("check", "--worktree", worktree, "--impact", selected).status, 0, "lane evidence follows changed-file scope, not a later head");
  writeFileSync(selected, JSON.stringify({ lastQa: { boundary: head }, evidence: { screens: [] }, graphImporters: { importers: {} },
    featureMap: { entries: [] }, laneSelections: { files: {} }, config: { docs: [] } }));
  assert.equal(run("check", "--worktree", worktree, "--impact", selected).status, 2, "empty lane selections are refused");
  writeFileSync(selected, JSON.stringify({ lastQa: { boundary: head }, evidence: { screens: [] }, graphImporters: { importers: {} },
    featureMap: { entries: [] }, laneSelections: { files: { "unchanged.test.ts": ["pnpm test"] } }, config: { docs: [] } }));
  assert.equal(run("check", "--worktree", worktree, "--impact", selected).status, 2, "a lane for only an unchanged file is refused");
  writeFileSync(selected, JSON.stringify({ lastQa: { boundary: head }, evidence: { screens: [] }, graphImporters: { importers: {} },
    featureMap: { entries: [] }, laneSelections: { files: { [testFile]: [] } }, config: { docs: [] } }));
  assert.equal(run("check", "--worktree", worktree, "--impact", selected).status, 2, "an empty lane list for the changed file is refused");
});

test("ISS-16230 shares a medium tier for targeted handoff checks and pristine input capture", t => {
  const { root: worktree, cleanup } = makeHome("vibe-fleet-tier-");
  t.after(cleanup);
  writeFileSync(path.join(worktree, "package.json"), JSON.stringify({ name: "next-forge" }));
  const launch = command => fleetLaneInvocation({ worktree, command, "fleet-where": "local",
    "fleet-orch": "/program", "fleet-owner": "fixture" }, { head: "a".repeat(40) });
  const medium = [
    "pnpm exec vitest run src/item.test.ts",
    "pnpm -C packages/app typecheck",
    "pnpm --filter app typecheck",
    "pnpm exec biome check 'src/item.ts'",
    "node --test tools/item.test.mjs",
  ];
  const heavy = [
    "pnpm exec vitest run",
    "pnpm -r typecheck",
    "pnpm --filter next-forge typecheck",
    "pnpm --filter . typecheck",
    "pnpm --filter e2e typecheck",
    "pnpm exec vitest run .test.ts",
    "pnpm exec biome check .",
    "pnpm exec vitest run e2e/item.spec.ts",
    "pnpm exec vitest run src/item.test.ts && pnpm build",
    "pnpm test:affected",
  ];
  for (const command of medium) assert.equal(launch(command).args[4], "medium", command);
  for (const command of heavy) assert.equal(launch(command).args[4], "heavy", command);
  assert.equal(fleetSlotFor({ worktree, commands: medium }), "medium");
  assert.equal(fleetSlotFor({ worktree, commands: [...medium, heavy[0]] }), "heavy");
  assert.equal(fleetSlotFor({ commands: ["pnpm --filter app typecheck"] }), "heavy");
  assert.equal(fleetSlotFor({ pristineInputs: true }), "medium");
  const leg = { surface: "package", packages: ["app"], script: "test", selection: { mode: "targeted", specs: ["part.test.ts"] } };
  assert.equal(fleetSlotFor({ nativeLegs: [leg] }), "medium");
  assert.equal(fleetSlotFor({ nativeLegs: [leg, { ...leg, surface: "web" }] }), "heavy");
});

test("ISS-16230 overlapping medium handoff lanes keep their own head, tree, witness and log", async t => {
  const { root, home, cleanup } = makeHome("vibe-medium-handoff-");
  t.after(cleanup);
  const slot = fileURLToPath(new URL("../../fleet-orchestrator/scripts/slot-lock.sh", import.meta.url));
  const worker = path.join(path.dirname(SCRIPT), "lane-run-witness.mjs");
  const command = "node --test fixture.test.mjs";
  const execute = promisify(execFile);
  const checkouts = ["one", "two"].map((name, index, names) => {
    const worktree = path.join(root, name);
    git(root, ["init", "--quiet", "--initial-branch=main", worktree], home);
    const marker = path.join(root, name + "-started");
    const peer = path.join(root, names[1 - index] + "-started");
    writeFileSync(path.join(worktree, "fixture.test.mjs"), `
      import { existsSync, writeFileSync } from "node:fs";
      import { setTimeout as sleep } from "node:timers/promises";
      writeFileSync(${JSON.stringify(marker)}, "");
      const deadline = Date.now() + 4000;
      while (!existsSync(${JSON.stringify(peer)})) {
        if (Date.now() >= deadline) throw Error("The other publication did not reach its check");
        await sleep(15);
      }
      console.log(${JSON.stringify(name + " checked")});
    `);
    git(worktree, ["add", "fixture.test.mjs"], home);
    git(worktree, ["commit", "--quiet", "-m", "Proof " + name], home);
    const source = sourceIdentity(worktree);
    const tree = git(worktree, ["rev-parse", "HEAD^{tree}"], home).trim();
    const call = fleetLaneInvocation({ worktree, command, "fleet-where": "local",
      "fleet-orch": root, "fleet-owner": name }, source);
    assert.equal(call.args[4], "medium");
    assert.ok(call.witnessNonce);
    return { name, worktree, source, tree, payload: call.args.slice(call.args.indexOf("--installed-plugin-script") + 2) };
  });
  const { NODE_TEST_CONTEXT: _parentTest, ...standalone } = process.env;
  const env = { ...standalone, HOME: home, SLOT_LOCK_DIR: path.join(root, "locks") };
  const settled = await Promise.allSettled(checkouts.map(async ({ name, worktree, source, tree, payload }) => {
    const { stdout, stderr } = await execute("bash", [slot, "--slots", "2", "--wait-seconds", "0",
      "medium", name, process.execPath, worker, ...payload], {
      cwd: worktree, env, timeout: 8000,
    });
    assert.doesNotMatch(stderr, /FLEET_LANE_UNADMITTED/);
    const witnesses = path.join(worktree, ".git", "vibe-lane-witnesses");
    const [run] = readdirSync(witnesses);
    const saved = JSON.parse(readFileSync(path.join(witnesses, run, "lane.json"), "utf8"));
    assert.equal(saved.head, source.head);
    assert.equal(saved.gitTree, tree);
    assert.equal(saved.source.treeSha256, source.treeSha256);
    const log = readFileSync(saved.log.path);
    assert.equal(saved.log.sha256, createHash("sha256").update(log).digest("hex"));
    assert.match(stdout, new RegExp(name + " checked"));
  }));
  for (const result of settled) if (result.status === "rejected") throw result.reason;
});

function linuxSlotFixture(t) {
  const { root, cleanup } = makeHome("vibe-linux-slot-birth-");
  t.after(cleanup);
  const pid = 4321;
  const slot = path.join(root, "medium-1.lock");
  mkdirSync(slot);
  writeFileSync(path.join(slot, "pid"), `${pid}\n`);
  writeFileSync(path.join(slot, "cwd"), `${root}\n`);
  return {
    record: value => writeFileSync(path.join(slot, "process-start"), `${value}\n`),
    admitted: (displayTime, ticks) => hasAdmittedFleetSlot(root, "medium", {
      slotRoot: root,
      ancestorRecords: () => [{ pid, command: "bash /fixture/slot-lock.sh medium writer node" }],
      startOf: (holder, identity) => readSlotProcessStart(holder, identity, {
        readStart: () => displayTime,
        readStat: () => `${pid} (bash ) worker) S ${"0 ".repeat(18)}${ticks} 0`,
      }),
    }),
  };
}

test("ISS-16230 Linux slot identity survives a one-second change in ps output", t => {
  const { record, admitted } = linuxSlotFixture(t);
  const before = "Mon Dec 21 19:00:00 2026";
  const after = "Mon Dec 21 19:00:01 2026";
  record(before);
  assert.equal(admitted(before, 123450), true);
  assert.equal(admitted(after, 123450), false, "the legacy record depends on wall time");
  record("linux-ticks:123450");
  assert.equal(admitted(before, 123450), true);
  assert.equal(admitted(after, 123450), true);
});

test("ISS-16230 Linux slot identity rejects a reused PID in the same displayed second", t => {
  const { record, admitted } = linuxSlotFixture(t);
  record("linux-ticks:123450");
  assert.equal(admitted("Mon Dec 21 19:00:00 2026", 123451), false);
});

test("a refused slot admission names the part of the check that failed", t => {
  const { root, cleanup } = makeHome("vibe-slot-refusal-");
  t.after(cleanup);
  const locks = path.join(root, "locks");
  const slot = path.join(locks, "medium-1.lock");
  const holder = { pid: 4321, command: "/usr/bin/bash /fixture/slot-lock.sh medium writer node --token private" };
  const birth = "linux-ticks:123450";
  const refusal = ({ records = [holder], stopped, started = birth, tiers = ["medium", "heavy"] } = {}) => fleetSlotRefusal(root, tiers, {
    slotRoot: locks, startOf: () => started,
    ancestorRecords: (_pid, options) => { if (stopped) options.stopped(stopped); return records; },
  });
  assert.equal(refusal(), "the slot records are unreadable (ENOENT)");
  mkdirSync(slot, { recursive: true });
  assert.match(refusal(), /^slot-lock\.sh ancestors: 4321 of 1 read \(4321 bash\); medium-1\.lock: its pid is unreadable \(ENOENT\)$/);
  writeFileSync(path.join(slot, "pid"), `${holder.pid}\n`);
  assert.match(refusal(), /its process-start is unreadable \(ENOENT\)$/);
  writeFileSync(path.join(slot, "process-start"), `${birth}\n`);
  assert.match(refusal(), /its cwd is unreadable \(ENOENT\)$/);
  writeFileSync(path.join(slot, "cwd"), `${root}\n`);
  assert.equal(refusal(), null);
  assert.equal(refusal({ records: [], stopped: "ps failed for process 4321 (ETIMEDOUT)" }),
    "slot-lock.sh ancestors: none of 0 read (no process); ps failed for process 4321 (ETIMEDOUT); medium-1.lock: its holder 4321 is not one of them");
  assert.match(refusal({ records: [{ pid: 4321, command: "[bash]" }] }), /^slot-lock\.sh ancestors: none of 1 read \(4321 \[bash\]\); /);
  assert.match(refusal({ started: "linux-ticks:9" }), /its holder 4321 started at linux-ticks:9, not the recorded linux-ticks:123450$/);
  assert.match(refusal({ started: null }), /its holder 4321 started at an unreadable time, /);
  assert.match(refusal({ tiers: ["heavy"] }), /; no heavy slot is held$/);
  mkdirSync(path.join(root, "other", ".git"), { recursive: true });
  writeFileSync(path.join(slot, "cwd"), `${path.join(root, "other")}\n`);
  assert.match(refusal(), /its cwd is another checkout$/);
  assert.doesNotMatch(refusal(), /private/, "a command line's arguments stay out of the warning");
});

test("ISS-14172 a lane can run through a fleet heavy slot and remote fleet binds exact HEAD", (t) => {
  const { root, home, cleanup } = makeHome("vibe-pre-pr-fleet-");
  t.after(cleanup);
  const worktree = path.join(root, "wt");
  git(root, ["init", "--quiet", "--initial-branch=main", worktree], home);
  git(worktree, ["commit", "--quiet", "--allow-empty", "-m", "base"], home);
  const head = git(worktree, ["rev-parse", "HEAD"], home).trim();
  const command = "pnpm test:affected";
  const orch = path.join(root, "orch");
  mkdirSync(orch);
  const source = { head, diffSha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" };
  const local = fleetLaneInvocation({ worktree, command, "fleet-where": "local", "fleet-orch": orch, "fleet-owner": "ISS-14172" }, source);
  assert.deepEqual(local.args.slice(1), [orch, "local", "slot", "heavy", "ISS-14172", worktree, "--expected-head", head, "sh", "-lc", command]);
  assert.equal(local.args.at(-1), command);
  const reuse = fleetLaneInvocation({ worktree, command: "bash e2e/run-containerized.sh --no-build", "fleet-where": "remote",
    "fleet-orch": orch, "fleet-owner": "writer" }, source);
  assert.ok(reuse.args.includes("--compose-e2e"));
  for (const lane of ["bash e2e/run-containerized.sh --no-build", "dagger call e-2-e"]) {
    for (const tree of [worktree, path.join(root, "captured-main")]) {
      const direct = fleetLaneInvocation({worktree, command:lane}, source, tree);
      assert.ok(direct?.args.some(value => value.endsWith("/e2e-lock.mjs")));
      assert.ok(direct.args.includes(source.head));
    }
  }
  const dagger = fleetLaneInvocation({worktree, command:"dagger call e-2-e", "fleet-where":"remote", "fleet-orch":orch, "fleet-owner":"writer"}, source);
  assert.ok(dagger.args.includes("--containerized-e2e-build"));
  assert.deepEqual(local.receipt, { where: "local", owner: "ISS-14172", head });
  const remote = fleetLaneInvocation({ worktree, command: "pnpm test", "fleet-where": "remote", "fleet-orch": orch, "fleet-owner": "ISS-14172" }, source);
  assert.equal(remote.args[2], "remote");
  assert.deepEqual(remote.args.slice(-5), ["--expected-head", head, "sh", "-lc", "pnpm test"]);
  assert.throws(() => fleetLaneInvocation({ worktree, command: "pnpm test", "fleet-where": "remote", "fleet-orch": orch, "fleet-owner": "ISS-14172" },
    { head, diffSha256: "1".repeat(64) }), /clean worktree/);
});

test("ISS-14193 containerized web lane preflight names the missing login-shell identity", () => {
  const recipe = { sandboxOrgIdentityKey: "SEED_SANDBOX_CLERK_ORG_ID" };
  assert.match(lanePreflightProblem("e2e/run-containerized.sh", {}, recipe) ?? "", /SEED_SANDBOX_CLERK_ORG_ID.*login shell/);
  assert.equal(lanePreflightProblem("e2e/run-containerized.sh", { SEED_SANDBOX_CLERK_ORG_ID: "org_1" }, recipe), null);
});

test("ISS-14307: a repository-authorized targeted E2E receipt is scope-bound and includes changed specs", async (t) => {
  const { root, home, cleanup } = makeHome("vibe-pre-pr-targeted-e2e-");
  t.after(cleanup);
  const worktree = path.join(root, "wt");
  git(root, ["init", "--quiet", "--initial-branch=main", worktree], home);
  mkdirSync(path.join(worktree, "e2e"));
  git(worktree, ["remote", "add", "origin", "git@github.com:example/product.git"], home);
  writeFileSync(path.join(worktree, "AGENTS.md"), [
    "An e2e lane (`e2e`, `desktop-e2e`) is the exception: locally it is satisfied by the specs closedloop-graph selects for the diff (`code_tests_for_changes`), plus every spec the PR adds or edits.",
    "The full lane runs after merge.",
  ].join("\n"));
  writeFileSync(path.join(worktree, "e2e/existing.spec.ts"), "export const existing = true;\n");
  writeFileSync(path.join(worktree, "e2e/direct.spec.ts"), "export const direct = true;\n");
  writeFileSync(path.join(worktree, "deleted.ts"), "export const removed = true;\n");
  git(worktree, ["add", "."], home);
  git(worktree, ["commit", "--quiet", "-m", "base"], home);
  const base = git(worktree, ["rev-parse", "HEAD"], home);
  git(worktree, ["update-ref", "refs/remotes/origin/main", base], home);
  writeFileSync(path.join(worktree, "e2e/added.spec.ts"), "export const added = true;\n");
  rmSync(path.join(worktree, "deleted.ts"));
  git(worktree, ["add", "."], home);
  git(worktree, ["commit", "--quiet", "-m", "change"], home);
  const head = git(worktree, ["rev-parse", "HEAD"], home);
  const lane = "E2E_CHANGED_SPECS='' pnpm test:e2e";
  const report = path.join(root, "lanes.txt");
  writeFileSync(report, `    ${lane}\n`);
  const graphItem = { type: "mcpToolCall", id: "graph-call-1", server: "graph", tool: "code_tests_for_changes", status: "completed",
    arguments: { repo: "product", files: [{ path: "e2e/added.spec.ts", status: "added" }, { path: "deleted.ts", status: "deleted" }] },
    result: { structuredContent: { repo: "product", desktop_e2e: { verdict: "RUN_ALL", start_here: { specs: ["e2e/existing.spec.ts"], specs_total: 1 } },
      tier2: { rows: [{ test: "e2e/direct.spec.ts" }], candidates_total: 1 }, unrelated: "e2e/unrelated.spec.ts" } } };
  const readTurn = async () => ({ items: [graphItem] });
  const baseValues = { worktree, base, graphSelector: "code_tests_for_changes", "graph-session": "thread-1", "graph-turn": "turn-1" };
  const graphQuery = JSON.stringify(graphItem.arguments);
  // AC-8, AC-9: the web lane takes no Desktop start-here spec; the Desktop lane takes them and no web spec the change adds.
  const specs = ["e2e/added.spec.ts", "e2e/direct.spec.ts"];
  const desktopSpecs = ["e2e/direct.spec.ts", "e2e/existing.spec.ts"];
  const record = (...specs) => targetedRecord({ ...baseValues, "targeted-specs": JSON.stringify(specs), "graph-query": graphQuery }, lane, readTurn);
  assert.deepEqual(graphSelectionFromItem(graphItem, "code_tests_for_changes")?.result,
    { mode: "RUN_ALL", web: ["e2e/direct.spec.ts"], desktop: ["e2e/direct.spec.ts", "e2e/existing.spec.ts"] });

  await assert.rejects(record("e2e/existing.spec.ts"), /differs from the graph-selected/);
  // Decision 17 (operator ruling, 2026-11-18): the recording syntax lives in the refusal, not in the worker's instructions.
  await assert.rejects(targetedRecord({ ...baseValues, "graph-session": undefined, "graph-turn": undefined, "graph-launcher-result": undefined,
    "targeted-specs": JSON.stringify(specs), "graph-query": graphQuery }, lane, readTurn),
  /--graph-session <native thread> --graph-turn <completed turn> in Codex, or --graph-launcher-result <owned Claude launcher result> in Claude/);
  await assert.rejects(targetedRecord({ ...baseValues, "targeted-specs": JSON.stringify(["e2e/existing.spec.ts", "e2e/added.spec.ts"]),
    "graph-query": "   " }, lane, readTurn), /non-empty query/);
  const recorded = await record(...specs);
  const checkArguments = (args) => () => ({ items: [{ ...graphItem, arguments: args }] });
  const alteredProof = (args) => targetedRecord({ ...baseValues, "targeted-specs": JSON.stringify(specs),
    "graph-query": JSON.stringify(args) }, lane, checkArguments(args));
  await assert.rejects(alteredProof({ ...graphItem.arguments, repo: "another-repo" }), /repository/);
  await assert.rejects(alteredProof({ ...graphItem.arguments, e2e: false }), /excluded E2E selection/);
  const narrowed = { ...graphItem.arguments, files: ["e2e/added.spec.ts"] };
  await assert.rejects(alteredProof(narrowed), /exact changed-file scope/);
  const incomplete = structuredClone(graphItem);
  incomplete.result.structuredContent.desktop_e2e.start_here.specs_total = 2;
  await assert.rejects(targetedRecord({ ...baseValues, "targeted-specs": JSON.stringify(desktopSpecs), "graph-query": graphQuery },
    "pnpm --filter desktop run test:e2e", () => ({ items: [incomplete] })), /read the remaining pages/);
  const runWitness = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8",
    env: { ...process.env, HOME: home, PATH: passingPnpmPath(root), CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" } });
  const witnessed = targetedWitnessFixture(runWitness, worktree, head, lane, specs);
  const selected = { laneKey: "scope-1", source: witnessed.source };
  const records = [{ ...witnessed, result: "pass", targeted: recorded, laneKey: selected.laneKey }];
  assert.deepEqual(await targetedE2eCoverage(baseValues, [lane], records, selected, readTurn),
    [{ lane, specs }]);
  const replay = structuredClone(records);
  replay[0].targeted.graphQuery = JSON.stringify(narrowed);
  replay[0].targeted.graph.query = JSON.stringify(narrowed);
  assert.deepEqual(await targetedE2eCoverage(baseValues, [lane], replay, selected, checkArguments(narrowed)), []);

  const desktopLane = "pnpm --filter desktop run test:e2e";
  const desktopProof = (args) => targetedRecord({ ...baseValues, "targeted-specs": JSON.stringify(desktopSpecs),
    "graph-query": JSON.stringify(args) }, desktopLane, checkArguments(args));
  assert.deepEqual((await desktopProof({ repo: "product", change: { base, head } })).specs, desktopSpecs);
  const baseBlob = git(worktree, ["rev-parse", `${base}:deleted.ts`], home);
  for (const hunks of [
    { "deleted.ts": { base_blob: baseBlob, hunks: [{ base_start: 1, base_count: 1, added: [] }] } },
    { "deleted.ts": { base_blob: "0".repeat(40), hunks: [{ base_start: 1, base_count: 1, added: [] }] } },
  ]) {
    const callerHunks = { ...graphItem.arguments, hunks };
    await assert.rejects(desktopProof(callerHunks), /caller-supplied hunks/);
    const stale = structuredClone(records);
    stale[0].command = desktopLane;
    stale[0].targeted.graphQuery = JSON.stringify(callerHunks);
    stale[0].targeted.graph.query = stale[0].targeted.graphQuery;
    assert.deepEqual(await targetedE2eCoverage(baseValues, [desktopLane], stale, selected, checkArguments(callerHunks)), []);
  }

  const trace = path.join(root, "claude-graph-trace.jsonl");
  const launcher = path.join(root, "claude-graph-result.json");
  writeFileSync(trace, `${JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "claude-graph-1",
    name: "mcp__graph__code_tests_for_changes", input: graphItem.arguments }] } })}\n${JSON.stringify({ type: "user", message: { content: [{
    type: "tool_result", tool_use_id: "claude-graph-1", content: JSON.stringify(graphItem.result.structuredContent) }] } })}\n`);
  writeFileSync(launcher, JSON.stringify({ runtime: "claude", status: "DONE", sessionId: "claude-session-1", tracePath: trace, source: sourceIdentity(worktree) }));
  const claudeValues = { worktree, base, graphSelector: "code_tests_for_changes", "graph-launcher-result": launcher,
    "graph-query": graphQuery, "targeted-specs": JSON.stringify(specs) };
  const claudeTargeted = await targetedRecord(claudeValues, lane);
  assert.equal(claudeTargeted.graph.runtime, "claude");
  const claudeRecords = [{ ...witnessed, result: "pass", targeted: claudeTargeted, laneKey: selected.laneKey }];
  assert.equal((await targetedE2eCoverage(claudeValues, [lane], claudeRecords, selected)).length, 1);
  writeFileSync(trace, `${readFileSync(trace, "utf8")}\n`);
  assert.deepEqual(await targetedE2eCoverage(claudeValues, [lane], claudeRecords, selected), []);

  const missingRuntime = structuredClone(records);
  delete missingRuntime[0].targeted.graph;
  assert.deepEqual(await targetedE2eCoverage(baseValues, [lane], missingRuntime, selected, readTurn), []);
  const changedRead = async () => ({ items: [{ ...graphItem, result: { structuredContent: { mode: "SELECTED", selected: ["e2e/other.spec.ts"] } } }] });
  assert.deepEqual(await targetedE2eCoverage(baseValues, [lane], records, selected, changedRead), []);

  writeFileSync(path.join(worktree, "README.md"), "scope moved\n");
  git(worktree, ["add", "."], home);
  git(worktree, ["commit", "--quiet", "-m", "moved"], home);
  assert.deepEqual(await targetedE2eCoverage(baseValues, [lane], records, selected, readTurn), []);

  writeFileSync(path.join(worktree, "AGENTS.md"), "Every lane runs in full locally.\n");
  git(worktree, ["add", "."], home);
  git(worktree, ["commit", "--quiet", "-m", "remove policy"], home);
  assert.deepEqual(await targetedE2eCoverage(baseValues, [lane], records, selected, readTurn), []);
});

/** A committed worktree whose report names one cheap lane, with the session's writer recorded in its git dir. */
function witnessFixture(t, prefix) {
  const { root, home, cleanup } = makeHome(prefix);
  t.after(cleanup);
  const worktree = path.join(root, "wt");
  git(root, ["init", "--quiet", "--initial-branch=main", worktree], home);
  git(worktree, ["commit", "--quiet", "--allow-empty", "-m", "base"], home);
  const head = git(worktree, ["rev-parse", "HEAD"], home);
  const gitDir = git(worktree, ["rev-parse", "--absolute-git-dir"], home);
  writeFileSync(path.join(gitDir, "vibe-writer.json"), JSON.stringify({ workerId: "writer-7" }));
  const lane = "node --version";
  const report = path.join(root, "lanes.txt");
  writeFileSync(report, `    ${lane}\n`);
  const harnessEnv = desktopHarnessFixture(root, { ...process.env, HOME: home });
  const run = (env, ...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...harnessEnv, ...env } });
  const records = path.join(gitDir, "vibe-lane-results.json");
  return { root, worktree, head, gitDir, lane, report, run, records };
}

test("AC-4 AC-6 a reviewer or verifier cannot run, witness or record a lane; the refusal names the session's writer as owner", (t) => {
  const { worktree, head, gitDir, lane, report, run, records } = witnessFixture(t, "vibe-pre-pr-role-");
  for (const agent of ["vibe-verify-worker", "vibe-guardrails-reviewer", "vibe-adversarial-reviewer"]) {
    const env = { VIBE_LAUNCHED_AGENT: agent };
    for (const args of [
      ["record", "--worktree", worktree, "--head", head, "--command", lane, "--result", "pass", "--report", report],
      ["run", "--worktree", worktree, "--head", head, "--command", lane, "--report", report],
      ["witness", "--worktree", worktree, "--head", head, "--command", lane],
    ]) {
      const refused = run(env, ...args);
      assert.equal(refused.status, 2, `${agent} ${args[0]}: ${refused.stdout}${refused.stderr}`);
      assert.match(refused.stderr, new RegExp(`${agent} cannot write lane records: they belong to the session's writer \\(writer-7\\)`), `AC-4: ${agent} ${args[0]}`);
    }
  }
  assert.equal(existsSync(records), false, "no lane record was written");
  assert.equal(existsSync(path.join(gitDir, "vibe-lane-witnesses")), false, "no witness was written");
  const checked = run({ VIBE_LAUNCHED_AGENT: "vibe-verify-worker" }, "check", "--worktree", worktree, "--report", report);
  assert.equal(checked.status, 1, "a verifier still reads the lane check");
  assert.match(checked.stdout, /^MISSING-LANE node --version:/m);
  assert.equal(existsSync(records), false, "the verifier's check writes no record either");
  assert.equal(run({ VIBE_LAUNCHED_AGENT: "vibe-change-worker" }, "witness", "--worktree", worktree, "--head", head, "--command", lane).status, 0,
    "the writer's own launch is not refused");
  chmodSync(gitDir, 0o555);
  try {
    const sandboxed = run({ VIBE_LAUNCHED_AGENT: "" }, "witness", "--worktree", worktree, "--head", head, "--command", lane);
    assert.equal(sandboxed.status, 2, "a read-only sandbox (a Codex reviewer thread) gets the same owner refusal");
    assert.match(sandboxed.stderr, /cannot write the session's lane records \(E[A-Z]+\): they belong to the session's writer \(writer-7\)/);
  } finally { chmodSync(gitDir, 0o755); }
});

test("AC-5 AC-6 a recorded pass needs its run's witness: log, HEAD, tree, command and environment, and check flags a record that differs", (t) => {
  const { worktree, head, gitDir, lane, report, run, records } = witnessFixture(t, "vibe-pre-pr-witness-");
  const writer = { VIBE_LAUNCHED_AGENT: "vibe-change-worker" };
  const record = (...extra) => run(writer, "record", "--worktree", worktree, "--head", head, "--command", lane, "--result", "pass", "--report", report, ...extra);
  const missing = record();
  assert.equal(missing.status, 0, "AC-6: a pass with no witness warns and is recorded, and never counts as a pass");
  assert.match(missing.stderr, /^Warning \[LANE_RECORD_UNWITNESSED\]: a recorded pass of node --version has no --witness, so it is kept on file and never counts as a pass\. Suggested route: run the lane under pre-pr-lanes\.mjs witness/m);
  assert.match(missing.stderr, /^VIBE_POLICY_ADVISORY \{.*"code":"LANE_RECORD_UNWITNESSED".*"recorded":true/m);
  assert.deepEqual(readFileSync(path.join(gitDir, "vibe-policy-advisories.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line).code), ["LANE_RECORD_UNWITNESSED"]);
  const unwitnessedCheck = run(writer, "check", "--worktree", worktree, "--report", report);
  assert.equal(unwitnessedCheck.status, 1, "AC-6: an unwitnessed pass does not satisfy the lane");
  assert.match(unwitnessedCheck.stdout, /^WITNESS-MISMATCH-LANE node --version \(it has no run witness\)$/m);
  rmSync(records, { force: true });
  const witnessed = run({ ...writer, E2E_CHANGED_SPECS: "a.spec.ts b.spec.ts" }, "witness", "--worktree", worktree, "--head", head, "--command", lane, "--env", "E2E_CHANGED_SPECS");
  assert.equal(witnessed.status, 0, witnessed.stderr);
  const witnessFile = /^witness (\S+)$/m.exec(witnessed.stdout)?.[1];
  const witness = JSON.parse(readFileSync(witnessFile, "utf8"));
  assert.ok(witnessFile.startsWith(path.join(gitDir, "vibe-lane-witnesses") + path.sep), "the witness and its log live in the session's git dir");
  assert.deepEqual([witness.head, witness.source.treeSha256, witness.command, witness.exitCode, witness.environment],
    [head, sourceIdentity(worktree).treeSha256, lane, 0, { E2E_CHANGED_SPECS: "a.spec.ts b.spec.ts" }]);
  assert.match(readFileSync(witness.log.path, "utf8"), /^v\d+\./, "the run's own output is the log");
  const undeclared = record("--witness", witnessFile);
  assert.equal(undeclared.status, 2, "a record that hides the run's environment is refused");
  assert.match(undeclared.stderr, /environment differs from its witness/);
  assert.equal(record("--witness", witnessFile, "--env", "E2E_CHANGED_SPECS=").status, 2, "a declared empty spec list is not the run's");
  const other = run(writer, "record", "--worktree", worktree, "--head", head, "--command", "pnpm test", "--result", "pass", "--report", report,
    "--witness", witnessFile, "--env", "E2E_CHANGED_SPECS=a.spec.ts b.spec.ts");
  assert.equal(other.status, 2);
  const recorded = record("--witness", witnessFile, "--env", "E2E_CHANGED_SPECS=a.spec.ts b.spec.ts");
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.equal(run(writer, "check", "--worktree", worktree, "--report", report).status, 0);
  const saved = JSON.parse(readFileSync(records, "utf8"));
  writeFileSync(records, JSON.stringify(saved.map((row) => ({ ...row, head: "0".repeat(40) }))));
  const flagged = run(writer, "check", "--worktree", worktree, "--report", report);
  assert.equal(flagged.status, 1, "AC-6: a record whose head differs from its witness is not a pass");
  assert.match(flagged.stdout, /^WITNESS-MISMATCH-LANE node --version \(head differs from its witness\)$/m);
  writeFileSync(records, JSON.stringify(saved.map((row) => ({ ...row, environment: {} }))));
  assert.match(run(writer, "check", "--worktree", worktree, "--report", report).stdout, /^WITNESS-MISMATCH-LANE node --version \(environment differs from its witness\)$/m);
  writeFileSync(records, JSON.stringify(saved));
  writeFileSync(witness.log.path, "rewritten\n");
  assert.match(run(writer, "check", "--worktree", worktree, "--report", report).stdout, /^WITNESS-MISMATCH-LANE node --version \(.*changed/m,
    "a log changed after the record no longer witnesses it");
  const failing = run(writer, "witness", "--worktree", worktree, "--head", head, "--command", "node -e \"process.exit(3)\"");
  assert.equal(failing.status, 3, "the witness keeps the run's exit code");
});

test("AC-8 AC-9 targeted specs follow the lane being recorded and need every page of the graph result", async (t) => {
  const { root, home, cleanup } = makeHome("vibe-pre-pr-targeted-lane-");
  t.after(cleanup);
  const worktree = path.join(root, "wt");
  git(root, ["init", "--quiet", "--initial-branch=main", worktree], home);
  git(worktree, ["remote", "add", "origin", "git@github.com:example/product.git"], home);
  writeFileSync(path.join(worktree, "AGENTS.md"), [
    "An e2e lane (`e2e`, `desktop-e2e`) is the exception: locally it is satisfied by the specs closedloop-graph selects for the diff (`code_tests_for_changes`), plus every spec the PR adds or edits.",
    "The full lane runs after merge.",
  ].join("\n"));
  git(worktree, ["add", "."], home);
  git(worktree, ["commit", "--quiet", "-m", "base"], home);
  const base = git(worktree, ["rev-parse", "HEAD"], home);
  mkdirSync(path.join(worktree, "e2e"));
  writeFileSync(path.join(worktree, "e2e/added.spec.ts"), "export const added = true;\n");
  git(worktree, ["add", "."], home);
  git(worktree, ["commit", "--quiet", "-m", "change"], home);
  const query = { repo: "product", files: [{ path: "e2e/added.spec.ts", status: "added" }] };
  const summary = { type: "mcpToolCall", id: "graph-1", tool: "code_tests_for_changes", status: "completed", arguments: query,
    result: { structuredContent: { repo: "product", page_pin: "pin-1",
      desktop_e2e: { verdict: "RUN_ALL", start_here: { specs: ["apps/desktop/test/e2e/home.spec.ts"], specs_total: 1 } },
      tier2: { candidates_total: 3, rows: [{ test_path: "apps/web/e2e/board.spec.ts", surface: "browser" },
        { test_path: "apps/desktop/test/e2e/banner.spec.ts", surface: "desktop" }] },
      budget: { section: "summary", offset: 0, next_offset: null } } } };
  const page = { type: "mcpToolCall", id: "graph-2", tool: "code_tests_for_changes", status: "completed",
    arguments: { ...query, section: "tier2", offset: 2, page_pin: "pin-1" },
    result: { structuredContent: { repo: "product", page_pin: "pin-1",
      tier2: { candidates_total: 3, rows: [{ test_path: "apps/web/e2e/inbox.spec.ts", surface: "browser" }] },
      budget: { section: "tier2", offset: 2, next_offset: null } } } };
  const values = { worktree, base, graphSelector: "code_tests_for_changes", "graph-session": "thread-1", "graph-turn": "turn-1", "graph-query": JSON.stringify(query) };
  const record = (lane, specs, items) => targetedRecord({ ...values, "targeted-specs": JSON.stringify(specs) }, lane, async () => ({ items }));
  const web = "pnpm test:e2e";
  const desktop = "pnpm --filter desktop run test:e2e";
  const webSpecs = ["apps/web/e2e/board.spec.ts", "apps/web/e2e/inbox.spec.ts", "e2e/added.spec.ts"];
  await assert.rejects(record(web, webSpecs, [summary]), /read the remaining pages.*section tier2.*offset 2.*page_pin pin-1/,
    "AC-8: an unread page refuses the record and says to read it");
  assert.deepEqual((await record(web, webSpecs, [summary, page])).specs, webSpecs,
    "AC-9: a RUN_ALL Desktop verdict adds no Desktop spec to the web lane, which lists only the browser tier's specs");
  await assert.rejects(record(web, [...webSpecs, "apps/desktop/test/e2e/home.spec.ts"].sort(), [summary, page]), /differs from/);
  const desktopSpecs = ["apps/desktop/test/e2e/banner.spec.ts", "apps/desktop/test/e2e/home.spec.ts"];
  assert.deepEqual((await record(desktop, desktopSpecs, [summary, page])).specs, desktopSpecs, "AC-9: the Desktop lane still requires the Desktop specs");
  await assert.rejects(record(desktop, webSpecs, [summary, page]), /differs from.*apps\/desktop\/test\/e2e\/banner\.spec\.ts, apps\/desktop\/test\/e2e\/home\.spec\.ts/);
  const foreign = { ...page, id: "graph-3", arguments: { ...page.arguments, page_pin: "another-pin" } };
  await assert.rejects(record(web, webSpecs, [summary, foreign]), /neither the query nor one of its pages/);
});

test("a result names the commit it ran: a run at another HEAD warns and records that HEAD, never the named one (23/23 reported for an untested PR)", (t) => {
  const { root, home, cleanup } = makeHome("vibe-pre-pr-lanes-head-");
  t.after(cleanup);
  const worktree = path.join(root, "wt");
  git(root, ["init", "--quiet", "--initial-branch=main", worktree], home);
  writeFileSync(path.join(worktree, "a.txt"), "one\n");
  git(worktree, ["add", "a.txt"], home);
  git(worktree, ["commit", "--quiet", "-m", "base"], home);
  const old = git(worktree, ["rev-parse", "HEAD"], home).trim();
  git(worktree, ["commit", "--quiet", "--allow-empty", "-m", "the PR head"], home);
  const intended = git(worktree, ["rev-parse", "HEAD"], home).trim();
  const env = desktopHarnessFixture(root, { ...process.env, HOME: home });
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env });
  const pass = 'node -e "process.exit(0)"';
  const movedCommand = `node -e "require('node:child_process').execFileSync('git',['checkout','--quiet','${old}'])"`;
  const report = path.join(root, "lanes.txt");
  writeFileSync(report, `    ${pass}\n    ${movedCommand}\n    pnpm test\n`);
  git(worktree, ["checkout", "--quiet", old], home);
  const stale = run("run", "--worktree", worktree, "--head", intended, "--command", pass, "--report", report);
  assert.equal(stale.status, 0, stale.stdout + stale.stderr);
  assert.match(stale.stderr, new RegExp(`^Warning \\[HEAD_MISMATCH\\]: asked to test ${intended} but the worktree is at ${old.slice(0, 12)}; what is tested and recorded: head ${old}, tree [a-f0-9]{64}`, "m"));
  const staleRows = JSON.parse(readFileSync(path.join(worktree, '.git/vibe-lane-results.json'), 'utf8')).filter(row => row.command === pass);
  assert.deepEqual(staleRows.map(row => row.head), [old], "the result names the commit that ran, never the one asked for");
  assert.equal(run("record", "--worktree", worktree, "--head", intended, "--command", "pnpm test", "--result", "pass", "--report", report).status, 2, "a result from another commit is never recorded");
  git(worktree, ["checkout", "--quiet", intended], home);
  writeFileSync(path.join(worktree, "a.txt"), "leftover\n");
  const dirty = run("run", "--worktree", worktree, "--head", intended.slice(0, 10), "--command", pass, "--report", report);
  assert.equal(dirty.status, 0, dirty.stderr);
  const evidence = JSON.parse(readFileSync(path.join(worktree, '.git/vibe-lane-results.json'), 'utf8')).find(row => row.command === pass && row.head === intended);
  assert.equal(evidence.head, intended);
  assert.match(evidence.source.diffSha256, /^[a-f0-9]{64}$/);
  assert.match(evidence.source.treeSha256, /^[a-f0-9]{64}$/);
  const external = run('record', '--worktree', worktree, '--head', intended, '--command', pass, '--result', 'pass', '--report', report);
  assert.equal(external.status, 2, 'remote results cannot infer dirty input identity from the local worktree');
  assert.match(external.stderr, /--source/);
  assert.equal(run('record', '--worktree', worktree, '--head', intended, '--source', JSON.stringify(evidence.source), '--command', pass, '--result', 'pass', '--report', report,
    ...witnessArgs(run, worktree, intended, pass)).status, 0);
  git(worktree, ["checkout", "--quiet", "--", "a.txt"], home);
  const clean = run("run", "--worktree", worktree, "--head", intended.slice(0, 10), "--command", pass, "--report", report);
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /^recorded pass for node -e /m);
  const moved = run("run", "--worktree", worktree, "--head", intended, "--command", movedCommand, "--report", report);
  assert.equal(moved.status, 1, "HEAD moving during the run fails it");
  assert.match(moved.stdout, /^HEAD-MOVED /m);
});

test('a lane detects uncommitted edits during a run and invalidates stale evidence at the same HEAD', (t) => {
  const { root, home, cleanup } = makeHome('vibe-dirty-lane-');
  t.after(cleanup);
  const wt = path.join(root, 'wt');
  git(root, ['init', '--quiet', wt], home);
  writeFileSync(path.join(wt, 'a.txt'), 'base');
  git(wt, ['add', '.'], home);
  git(wt, ['commit', '--quiet', '-m', 'base'], home);
  const head = git(wt, ['rev-parse', 'HEAD'], home).trim();
  const pass = 'node -e "0"';
  const mutation = `node -e "require('fs').writeFileSync('a.txt','changed')"`;
  const report = path.join(root, 'lanes.txt');
  writeFileSync(report, `    ${pass}\n    ${mutation}\n`);
  const env = desktopHarnessFixture(root, { ...process.env, HOME: home });
  const run = (action, ...args) => spawnSync(process.execPath, [SCRIPT, action, '--worktree', wt, '--report', report, ...args], { encoding: 'utf8', env });
  assert.equal(run('run', '--head', head, '--command', pass).status, 0);
  const changed = run('run', '--head', head, '--command', mutation);
  assert.equal(changed.status, 1, changed.stdout);
  assert.match(changed.stdout, /SOURCE-MOVED/);
  assert.match(run('check').stdout, /MISSING-LANE node -e "0"/);
});

test("without the staging e2e identities the local web e2e lane is recorded not run and does not stop the PR (operator ruling, 2026-10-28, ISS-13291)", (t) => {
  const { root, home, cleanup } = makeHome("vibe-pre-pr-lanes-identity-");
  t.after(cleanup);
  const worktree = path.join(root, "wt");
  git(root, ["init", "--quiet", "--initial-branch=main", worktree], home);
  // The app's env file is ignored, as in the repository it models: setting an identity there changes no source, so the
  // Desktop pass recorded below still holds on a machine that has the displayless harness (a Linux cloud host).
  writeFileSync(path.join(worktree, ".gitignore"), ".env.local\n");
  git(worktree, ["add", ".gitignore"], home);
  git(worktree, ["commit", "--quiet", "-m", "base"], home);
  const head = git(worktree, ["rev-parse", "HEAD"], home).trim();
  const web = "pnpm test:e2e";
  const report = path.join(root, "lanes.txt");
  writeFileSync(report, ["OUTSIDE THE TURBO GRAPH: 2 lane(s).", `    ${web}      (2 changed path(s) under e2e/)`, `    ${DESKTOP_E2E} (1 changed path(s))`, ""].join("\n"));
  // The staging identity is the ClosedLoop provider's e2e recipe, so the run is bound to it.
  const env = { ...process.env, HOME: home, ...bindProvider(home), PATH: passingPnpmPath(root) };
  delete env[STAGING_IDENTITY_KEY];
  const run = (extra = {}) => spawnSync(process.execPath, [SCRIPT, "check", "--worktree", worktree, "--report", report], { encoding: "utf8", env: { ...env, ...extra } });
  assert.equal(run().status, HARNESS ? 1 : 0, "the Desktop e2e lane is required only where the displayless harness exists");
  const harnessEnv = desktopHarnessFixture(root, env);
  const lanes = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: ["witness", "run"].includes(args[0]) ? harnessEnv : env });
  lanes("record", "--worktree", worktree, "--head", head, "--command", DESKTOP_E2E, "--result", "pass", "--report", report, ...witnessArgs(lanes, worktree, head, DESKTOP_E2E));
  const skipped = run();
  assert.equal(skipped.status, 0, skipped.stdout);
  assert.match(skipped.stdout, /^NOT-RUN-LANE pnpm test:e2e \(no staging e2e identities on this machine; the containerized or CI run covers it\)$/m);
  assert.doesNotMatch(skipped.stdout, /MISSING-LANE/);
  const records = JSON.parse(readFileSync(path.join(worktree, ".git", "vibe-lane-results.json"), "utf8"));
  assert.deepEqual(records.filter((record) => record.command === web).map((record) => [record.head, record.result, record.reason]),
    [[head, "not-run", NOT_RUN_NO_IDENTITY]]);
  assert.equal(run({ [STAGING_IDENTITY_KEY]: "set" }).status, 1, "a machine with the identity in its environment runs the web lane");
  mkdirSync(path.join(worktree, "apps", "app"), { recursive: true });
  writeFileSync(path.join(worktree, "apps", "app", ".env.local"), `${STAGING_IDENTITY_KEY}=""\n`);
  assert.equal(run().status, 0, "a blank value is not an identity");
  writeFileSync(path.join(worktree, "apps", "app", ".env.local"), `OTHER=1\n${STAGING_IDENTITY_KEY}='secret'\n`);
  const required = run();
  assert.equal(required.status, 1);
  assert.match(required.stdout, /^MISSING-LANE pnpm test:e2e:/m);
});

test("only the web Playwright lanes count as local web e2e", () => {
  assert.equal(isWebE2eLane("pnpm test:e2e"), true);
  assert.equal(isWebE2eLane("E2E_PROJECTS='chromium' pnpm test:web-smoke"), true);
  assert.equal(isWebE2eLane(DESKTOP_E2E), false);
  assert.equal(isWebE2eLane("pnpm --dir apps/desktop test:e2e"), false);
  assert.equal(isWebE2eLane("pnpm --filter @repo/app test"), false);
});

test("the Desktop e2e lane is left for CI on a machine without the displayless Linux harness (ISS-13321)", () => {
  const lanes = ["pnpm test:e2e", DESKTOP_E2E, "pnpm test:desktop-renderer"];
  assert.equal(isDesktopE2eLane(DESKTOP_E2E), true);
  assert.equal(isDesktopE2eLane("DESKTOP_E2E_SMOKE_TAG='@smoke' DESKTOP_E2E_CHANGED_SPECS='' pnpm --dir apps/desktop test:e2e"), true);
  assert.equal(isDesktopE2eLane("pnpm test:e2e"), false);
  assert.equal(isDesktopE2eLane("pnpm test:desktop-renderer"), false);
  assert.deepEqual(notRunLanes(lanes, [], { laneKey: "scope1" }, { identity: true, harness: false }), [{ lane: DESKTOP_E2E, reason: NOT_RUN_NO_DESKTOP_HARNESS }]);
  assert.deepEqual(notRunLanes(lanes, [], { laneKey: "scope1" }, { identity: true, harness: true }), [], "a Linux machine with the harness runs it");
  assert.deepEqual(notRunLanes(lanes, [{ command: DESKTOP_E2E, head: "h1", laneKey: "scope1", result: "pass" }], { laneKey: "scope1" }, { identity: true, harness: false }), [],
    "a run recorded from a remote runner counts");
  assert.equal(hasDisplaylessElectronHarness("darwin", () => true), false, "a Mac never launches Electron for vibe");
  assert.equal(hasDisplaylessElectronHarness("linux", (tool) => tool !== "xvfb-run"), false);
  assert.equal(hasDisplaylessElectronHarness("linux", () => true), true);
});

test("main comparison reads first test errors and normalizes check diagnostics", () => {
  for (const error of ["AssertionError: expected values to match", "TypeError: value is undefined", "CustomFailure: unavailable"]) {
    assert.deepEqual(laneFailures(` FAIL  src/a.test.ts > loads\n${error}\n\n- Expected\n+ Received\n\n Tests 1 failed (2)\n`),
      [{ id: "src/a.test.ts > loads", assertion: error }]);
  }
  const log = value => `FAIL src/a.test.ts > loads\nAssertionError: expected ${value}\nTests 1 failed (2)\n`;
  assert.throws(() => sharedMainFailures({ branch: laneFailures(log(12345678)), main: laneFailures(log(12345679)) }), /same assertion/);
  const branch = "\x1b[31m/branch/src/a.ts(42,8): error TS2322: Bad source\x1b[0m\n";
  assert.deepEqual(laneFailures(branch, "/branch"), laneFailures("/main/src/a.ts(1,3): error TS2322: Bad source\n", "/main"));
  assert.deepEqual(laneFailures("no-raw-fetch: src/a.ts:18 uses fetch\n1 violation"), [
    { id: "src/a.ts > no-raw-fetch", assertion: "uses fetch" },
  ]);
  assert.deepEqual(laneFailures("src/a.ts:4:7 lint/suspicious/noExplicitAny ━━━\n  ✖ Unexpected any.\n"), [
    { id: "src/a.ts > lint/suspicious/noExplicitAny", assertion: "Unexpected any." },
  ]);
  assert.deepEqual(laneFailures("opaque process failure"), []);
});

test("main comparison counts repeated occurrences of the same diagnostic", () => {
  const main = laneFailures("src/a.ts(3,7): error TS2322: Bad source\n");
  const branch = laneFailures("src/a.ts(9,7): error TS2322: Bad source\nsrc/a.ts(40,7): error TS2322: Bad source\n");
  assert.equal(compareLaneFailures(branch, main).classification, "session-caused");
  assert.throws(() => sharedMainFailures({ branch, main }), /TS2322.*occurrence count/);
  const receipt = { failures: branch, mainFailures: main, mainSha: "a".repeat(40) };
  assert.equal(verifiedMainFailureEvidence(receipt), false);
  assert.equal(verifiedMainFailureEvidence({ ...receipt, mainFailures: branch }), true);
  assert.equal(compareLaneFailures(main, branch).classification, "main-preexisting");
});

test("main comparison keeps Turbo package identities for identical relative diagnostics", () => {
  const diagnostic = "typecheck: src/a.ts(9,7): error TS2322: Bad source\n";
  const main = laneFailures(`app:${diagnostic}`);
  const branch = laneFailures(`app:${diagnostic}api:${diagnostic}`);
  assert.deepEqual(main, [{ id: "app: src/a.ts > TS2322", assertion: "Bad source" }]);
  assert.deepEqual(branch[1], { id: "api: src/a.ts > TS2322", assertion: "Bad source" });
  assert.equal(compareLaneFailures(branch, main).classification, "session-caused");
  assert.equal(compareLaneFailures(laneFailures(`api:${diagnostic}`), main).classification, "session-caused");
  const matched = sharedMainFailures({ branch: main, main });
  assert.ok(matchesRecordedMainFailures(matched, [{ id: "src/a.ts > TS2322", assertion: "Bad source" }]));
  assert.ok(!matchesRecordedMainFailures(matched, [{ id: "api: src/a.ts > TS2322", assertion: "Bad source" }]));
});

test("main comparison records an unread branch-only failure beside a readable baseline failure", () => {
  const old = "no-raw-fetch: apps/app/x.ts:4 uses fetch\n";
  const unread = "ERROR gate bundle-size exceeded its budget";
  const branch = laneFailures(`${old}\x1b[31m${unread}: /branch/src/a.ts:51:2\x1b[0m\n`, "/branch");
  assert.deepEqual(compareLaneFailures(branch, laneFailures(old)), {
    classification: "unverified", reason: `Could not read branch failure: ${unread}: src/a.ts`,
  });
  assert.throws(() => sharedMainFailures({ branch, main: laneFailures(old) }), /bundle-size exceeded/);
  const main = laneFailures(`${old}${unread}: /main/src/a.ts:10:5\n`, "/main");
  assert.equal(compareLaneFailures(branch, main).classification, "main-preexisting");
});

test("main failure comparison keeps TAP assertion details and full test identities", () => {
  const log = (root, file, actual) => `TAP version 13
not ok 1 - existing case
  ---
  location: '${root}/${file}:8:1'
  failureType: 'testCodeFailure'
  error: |-
    Expected values to be strictly equal
  code: 'ERR_ASSERTION'
  expected: 1
  actual: ${actual}
  stack: |-
    ${root}/${file}:10:2
  ...
# fail 1`;
  const compare = (file, actual) => sharedMainFailures({
    branch: laneFailures(log("/branch", file, actual), "/branch"),
    main: laneFailures(log("/main", "src/value.test.mjs", 2), "/main"),
  });
  const [same] = compare("src/value.test.mjs", 2);
  assert.equal(same.id, "src/value.test.mjs > existing case");
  assert.match(same.assertion, /actual: 2/);
  assert.throws(() => compare("src/value.test.mjs", 3), /same assertion/);
  assert.throws(() => compare("src/other.test.mjs", 2), /same assertion/);
});

test("two failed exit codes need matching assertions before a lane is main-preexisting (ISS-13321)", (t) => {
  const { root, home, cleanup } = makeHome("vibe-pre-pr-lanes-main-");
  t.after(cleanup);
  const worktree = path.join(root, "wt");
  git(root, ["init", "--quiet", "--initial-branch=main", worktree], home);
  writeFileSync(path.join(worktree, "red.txt"), "main is red\n");
  git(worktree, ["add", "red.txt"], home);
  git(worktree, ["commit", "--quiet", "-m", "main"], home);
  const mainSha = git(worktree, ["rev-parse", "HEAD"], home).trim();
  const mainCheckout = path.join(root, "main");
  git(worktree, ["worktree", "add", "--quiet", "--detach", mainCheckout, mainSha], home);
  git(worktree, ["rm", "--quiet", "red.txt"], home);
  git(worktree, ["commit", "--quiet", "-m", "session"], home);
  const head = git(worktree, ["rev-parse", "HEAD"], home).trim();
  git(worktree, ["update-ref", "refs/remotes/origin/main", mainSha], home);
  git(worktree, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], home);
  const lane = 'node -e "process.exit(1)"';
  const sessionCommand = 'node -e "process.exit(require(\'node:fs\').existsSync(\'red.txt\') ? 0 : 1)"';
  const report = path.join(root, "lanes.txt");
  writeFileSync(report, `OUTSIDE THE TURBO GRAPH: 1 lane(s).\n    ${lane}      (1 changed path(s))\n`);
  const sessionReport = path.join(root, "session-lane.txt");
  writeFileSync(sessionReport, `OUTSIDE THE TURBO GRAPH: 1 lane(s).\n    ${sessionCommand}\n`);
  const env = desktopHarnessFixture(root, { ...process.env, HOME: home });
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env });
  assert.deepEqual(missingLanes([lane], [{ command: lane, head, laneKey: "scope1", result: "main-preexisting", mainSha }], { laneKey: "scope1" }), [lane], "a shared exit status proves no assertion");
  assert.deepEqual(missingLanes([lane], [{ command: lane, head, laneKey: "scope1", result: "main-preexisting" }], { laneKey: "scope1" }), [lane], "it names the main it failed on");
  const records = path.join(worktree, ".git", "vibe-lane-results.json");
  const recorded = run("run", "--worktree", worktree, "--head", head, "--command", lane, "--report", report, "--main-worktree", mainCheckout, "--main-sha", mainSha);
  assert.equal(recorded.status, 0, recorded.stdout + recorded.stderr);
  assert.match(recorded.stderr, /VIBE_POLICY_ADVISORY .*MAIN_COMPARISON_UNVERIFIED.*"recorded":true/);
  const [entry] = JSON.parse(readFileSync(records, "utf8"));
  assert.equal(entry.result, "unverified");
  assert.equal(entry.mainSha, undefined);
  assert.equal(entry.mainComparison.mainSha, mainSha);
  assert.ok(entry.witness && entry.mainWitness.witness);
  assert.equal(run("check", "--worktree", worktree, "--report", report).status, 0);
  const sessionCaused = run("run", "--worktree", worktree, "--head", head, "--command", sessionCommand, "--report", sessionReport, "--main-worktree", mainCheckout, "--main-sha", mainSha);
  assert.equal(sessionCaused.status, 1, "a lane that passes on main is the session's failure");
  assert.match(sessionCaused.stdout, /^recorded fail for node -e /m);
  const failed = JSON.parse(readFileSync(records, "utf8")).find(row => row.command === sessionCommand);
  assert.equal(failed.mainSha, undefined);
  assert.equal(failed.mainComparison, undefined);
  for (const mixed of [false, true]) {
    const body = `const mixed = ${mixed} && !require('node:fs').existsSync('red.txt');
      console.log('not ok 1 - existing failure', '\\nAssertionError: expected old value', mixed ? '\\nnot ok 2 - branch-only failure\\nAssertionError: expected new value' : '', '\\n# fail ' + (mixed ? 2 : 1));
      process.exit(1)`.replaceAll("\n", " ");
    const recipe = `node -e "${body}"`;
    writeFileSync(report, `    ${recipe}\n`);
    const compared = run("run", "--worktree", worktree, "--head", head, "--command", recipe, "--report", report,
      "--main-worktree", mainCheckout, "--main-sha", mainSha);
    assert.equal(compared.status, mixed ? 1 : 0, compared.stdout + compared.stderr);
    const row = JSON.parse(readFileSync(records, "utf8")).find(row => row.command === recipe);
    assert.equal(row.result, mixed ? "fail" : "main-preexisting");
    assert.equal(row.mainSha, mixed ? undefined : mainSha);
    if (mixed) assert.match(compared.stderr, /branch-only failure does not fail on main/);
    else assert.deepEqual(row.failures, [{ id: "existing failure", assertion: "AssertionError: expected old value" }]);
  }
  writeFileSync(report, `    ${lane}\n`);
  writeFileSync(path.join(mainCheckout, 'red.txt'), 'uncommitted baseline drift');
  const dirtyMain = run('run', '--worktree', worktree, '--head', head, '--command', lane, '--report', report, '--main-worktree', mainCheckout, '--main-sha', mainSha);
  assert.equal(dirtyMain.status, 1, 'the lane still runs and records its own failure');
  assert.match(dirtyMain.stderr, /Warning \[CAPTURED_MAIN_DIRTY\]: captured main .* is not clean, so it cannot establish a main-preexisting failure/);
  assert.doesNotMatch(dirtyMain.stderr, /Both runs failed/, 'a dirty baseline cannot establish a failure on captured main');
});

test("lanes of one pool finishing together all keep their records", async (t) => {
  const { root, home, cleanup } = makeHome("vibe-pre-pr-lanes-pool-");
  t.after(cleanup);
  const worktree = path.join(root, "wt");
  git(root, ["init", "--quiet", "--initial-branch=main", worktree], home);
  writeFileSync(path.join(worktree, "a.txt"), "one\n");
  git(worktree, ["add", "a.txt"], home);
  git(worktree, ["commit", "--quiet", "-m", "base"], home);
  const head = git(worktree, ["rev-parse", "HEAD"], home).trim();
  const lanes = ["a", "b", "c", "d", "e", "f"].map((name) => `node -e "process.exit(0)" ${name}`);
  const report = path.join(root, "lanes.txt");
  writeFileSync(report, `${lanes.map((lane) => `    ${lane}`).join("\n")}\n`);
  const { spawn } = await import("node:child_process");
  const env = desktopHarnessFixture(root, { ...process.env, HOME: home });
  const runs = lanes.map((lane) => new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, "run", "--worktree", worktree, "--head", head, "--command", lane, "--report", report], { env, stdio: "ignore" });
    child.on("close", resolve);
  }));
  assert.deepEqual(await Promise.all(runs), lanes.map(() => 0));
  const recorded = JSON.parse(readFileSync(path.join(worktree, ".git/vibe-lane-results.json"), "utf8")).map((row) => row.command).sort();
  assert.deepEqual(recorded, [...lanes].sort());
});

test("a changed story in a package with no typecheck script adds the story typecheck lane (ISS-13947, PR #9732)", (t) => {
  const { root, home, cleanup } = makeHome("vibe-pre-pr-story-");
  t.after(cleanup);
  const worktree = path.join(root, "wt");
  git(root, ["init", "--quiet", "--initial-branch=main", worktree], home);
  mkdirSync(path.join(worktree, "apps/storybook/stories"), { recursive: true });
  writeFileSync(path.join(worktree, "apps/storybook/package.json"), JSON.stringify({ name: "storybook", scripts: { test: "vitest run" } }));
  writeFileSync(path.join(worktree, "apps/storybook/tsconfig.json"), "{}\n");
  writeFileSync(path.join(worktree, "apps/storybook/stories/a.stories.tsx"), "export const A = 1;\n");
  git(worktree, ["add", "."], home);
  git(worktree, ["commit", "--quiet", "-m", "base"], home);
  const base = git(worktree, ["rev-parse", "HEAD"], home).trim();
  git(worktree, ["update-ref", "refs/remotes/origin/main", base], home);
  writeFileSync(path.join(worktree, "apps/storybook/stories/a.stories.tsx"), "export const A = 1;\nexport const B = olderVersionOf(content);\n");
  git(worktree, ["commit", "--quiet", "-am", "story"], home);
  const report = path.join(root, "lanes.txt");
  writeFileSync(report, "IN THE TURBO GRAPH: 1 packages, dependents included:\n    pnpm --filter storybook test\n");
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "pnpm"), `#!/bin/sh\ncat "${bin}/output"\nexit "$(cat "${bin}/status")"\n`, { mode: 0o755 });
  const env = desktopHarnessFixture(root, { ...process.env, HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH}` });
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", cwd: worktree, env });
  const lane = `node ${JSON.stringify(path.join(path.dirname(SCRIPT), "story-typecheck.mjs"))} --worktree . --base ${base}`;
  const refused = run("check", "--worktree", worktree, "--report", report);
  assert.equal(refused.status, 1);
  assert.ok(refused.stdout.includes(`MISSING-LANE ${lane}:`), refused.stdout);
  const head = git(worktree, ["rev-parse", "HEAD"], home).trim();
  writeFileSync(path.join(bin, "output"), "stories/a.stories.tsx(2,18): error TS2345: Argument of type 'string | null' is not assignable.\n");
  writeFileSync(path.join(bin, "status"), "2");
  const failed = run("run", "--worktree", worktree, "--head", head, "--command", lane, "--report", report);
  assert.equal(failed.status, 1, "the new error on an added story line fails the lane");
  assert.match(failed.stdout, /STORY-TYPE-ERROR apps\/storybook\/stories\/a\.stories\.tsx:2:18 TS2345/);
  writeFileSync(path.join(bin, "output"), "");
  writeFileSync(path.join(bin, "status"), "0");
  for (const command of ["pnpm --filter storybook test", lane]) assert.equal(run("run", "--worktree", worktree, "--head", head, "--command", command, "--report", report).status, 0);
  assert.equal(run("check", "--worktree", worktree, "--report", report).status, 0);
});


test("a repository with no e2e recipe needs no staging identity", (t) => {
  const { root, cleanup } = makeHome("vibe-pre-pr-lanes-no-identity-");
  t.after(cleanup);
  assert.equal(hasStagingE2eIdentity(root, {}, null), true);
  assert.equal(hasStagingE2eIdentity(root, {}, stagingIdentity(PROVIDER_BINDING)), false);
});

/** A clean worktree whose lane ran on a heavy slot against a proof commit this clone never received, and the run's log there. */
function ranOnFixture(t) {
  const { root, home, cleanup } = makeHome("vibe-pre-pr-lanes-ran-on-");
  t.after(cleanup);
  const wt = path.join(root, "wt");
  git(root, ["init", "--quiet", "--initial-branch=main", wt], home);
  writeFileSync(path.join(wt, "a.txt"), "one\n");
  git(wt, ["add", "a.txt"], home);
  git(wt, ["commit", "--quiet", "-m", "base"], home);
  git(wt, ["commit", "--quiet", "--allow-empty", "-m", "published head"], home);
  const head = git(wt, ["rev-parse", "HEAD"], home);
  const tree = git(wt, ["rev-parse", "HEAD^{tree}"], home);
  const slot = path.join(root, "slot");
  git(root, ["clone", "--quiet", wt, slot], home);
  const proof = git(slot, ["commit-tree", tree, "-p", "HEAD~1", "-m", "proof made on the heavy slot"], home);
  assert.throws(() => git(wt, ["cat-file", "-e", `${proof}^{commit}`], home), undefined, "the proof commit exists only on the slot");
  const pass = 'node -e "process.exit(0)"';
  const report = path.join(root, "lanes.txt");
  writeFileSync(report, `    ${pass}\n`);
  const env = desktopHarnessFixture(root, { ...process.env, HOME: home });
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env });
  git(slot, ["checkout", "--quiet", "--detach", proof], home);
  const witnessed = run("witness", "--worktree", slot, "--head", proof, "--command", pass, "--env", "E2E_CHANGED_SPECS");
  assert.equal(witnessed.status, 0, witnessed.stderr);
  const witness = /^witness (.+)$/m.exec(witnessed.stdout)?.[1];
  const remote = JSON.parse(readFileSync(witness, "utf8"));
  const runLog = path.join(root, "slot-run.log");
  writeFileSync(runLog, readFileSync(remote.log.path));
  rmSync(remote.log.path);
  const evidence = ["--witness", witness, "--run-log", runLog, "--env", "E2E_CHANGED_SPECS"];
  const record = (...extra) => run("record", "--worktree", wt, "--head", head, "--command", pass, "--result", "pass", "--report", report, ...extra);
  const ranOn = ["--ran-on", "heavy-slot", "--proof-commit", proof, "--git-tree", tree];
  return { root, home, wt, head, tree, proof, pass, report, runLog, run, record, ranOn, evidence };
}

test("ISS-14225: record binds a lane that ran on another host to the head by Git tree, never by a proof commit this clone lacks", (t) => {
  const { home, wt, head, tree, proof, pass, report, run, record, ranOn, evidence } = ranOnFixture(t);
  assert.equal(run("check", "--worktree", wt, "--report", report).status, 1);
  // AC-5: a remote pass carries the run's log (retarget: the record now needs --run-log).
  const recorded = record(...ranOn, ...evidence);
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.equal(run("check", "--worktree", wt, "--report", report).status, 0, "check keys on the lane scope and the source tree");
  const row = JSON.parse(readFileSync(path.join(wt, ".git", "vibe-lane-results.json"), "utf8")).find((item) => item.command === pass);
  assert.deepEqual(row.ranOn, { host: "heavy-slot", proofCommit: proof, gitTree: tree, command: pass });
  assert.equal(row.source.head, head, "the row's source is this clean head, whose content the proof shares");
  const otherTree = git(wt, ["mktree"], home);
  git(wt, ["commit", "--quiet", "--allow-empty", "-m", "same tree, other commit"], home);
  const moved = git(wt, ["rev-parse", "HEAD"], home);
  const refused = (args, pattern, why) => {
    const result = run("record", "--worktree", wt, "--head", moved, "--command", pass, "--result", "pass", "--report", report, ...args);
    assert.equal(result.status, 2, why);
    assert.match(result.stderr, pattern, why);
  };
  refused(["--ran-on", "heavy-slot", "--proof-commit", proof, "--git-tree", otherTree], /Git tree/, "a proof tree that is not HEAD's tree");
  refused(["--ran-on", "heavy-slot", "--proof-commit", proof], /--git-tree/, "a host without the proof tree");
  refused(["--proof-commit", proof, "--git-tree", tree], /--ran-on/, "a proof without its host");
  refused(["--ran-on", "heavy slot;", "--proof-commit", proof, "--git-tree", tree], /host/, "a host that is not a plain name");
  refused([...ranOn, "--source", JSON.stringify(row.source)], /--source/, "a remote record never carries a local dirty identity");
  writeFileSync(path.join(wt, "a.txt"), "uncommitted\n");
  refused(ranOn, /clean/, "uncommitted inputs are not the proof tree");
});

test("AC-5 AC-6 a remote pass requires the captured source, command, environment and log", (t) => {
  const { root, wt, proof, report, runLog, run, record, ranOn, evidence } = ranOnFixture(t);
  const bare = record(...ranOn);
  assert.equal(bare.status, 2, "AC-5: a remote pass with no run log is refused");
  assert.match(bare.stderr, /^Warning \[LANE_RECORD_UNWITNESSED\]: a recorded pass of .* has no --witness[\s\S]*^a remote pass needs --run-log /m);
  const elsewhere = path.join(root, "other-run.log");
  writeFileSync(elsewhere, "HEAD 0000000000000000000000000000000000000000\nexit 0\n");
  const wrongHead = record(...ranOn, ...evidence, "--proof-commit", "0".repeat(40));
  assert.equal(wrongHead.status, 2, "AC-5: a log that does not name the proof commit is not this run's log");
  assert.match(wrongHead.stderr, /head differs from its witness/);
  assert.match(record(...ranOn, ...evidence, "--env", "E2E_CHANGED_SPECS=wrong.spec.ts").stderr, /environment differs/);
  assert.match(record(...ranOn, ...evidence, "--run-log", elsewhere).stderr, /log changed/);
  assert.equal(record(...ranOn, ...evidence).status, 0);
  const records = path.join(wt, ".git", "vibe-lane-results.json");
  const row = JSON.parse(readFileSync(records, "utf8")).at(-1);
  assert.equal(row.runLog.sha256, createHash("sha256").update(readFileSync(runLog)).digest("hex"), "AC-5: the record keeps the log's fingerprint");
  assert.deepEqual([row.ranOn.proofCommit, row.ranOn.gitTree], [proof, git(wt, ["rev-parse", "HEAD^{tree}"], "")], "with the HEAD and tree it ran at");
  assert.equal(run("check", "--worktree", wt, "--report", report).status, 0);
  writeFileSync(records, JSON.stringify([{ ...row, command: "node --version" }]));
  assert.match(run("check", "--worktree", wt, "--report", report).stdout, /WITNESS-MISMATCH-LANE .*command differs/);
  writeFileSync(records, JSON.stringify([row]));
  writeFileSync(runLog, `HEAD ${proof}\nexit 1\n`);
  const flagged = run("check", "--worktree", wt, "--report", report);
  assert.equal(flagged.status, 1, "AC-6: a record whose run log changed is not a pass");
  assert.match(flagged.stdout, /^WITNESS-MISMATCH-LANE .*changed or cannot be read/m);
});

test("ISS-14387 a lane run elsewhere is recorded main-preexisting only with a main commit and the same failures on both sides", (t) => {
  const { root, home, cleanup } = makeHome("vibe-pre-pr-lanes-record-main-");
  t.after(cleanup);
  const worktree = path.join(root, "wt");
  git(root, ["init", "--quiet", "--initial-branch=main", worktree], home);
  writeFileSync(path.join(worktree, "a.txt"), "main\n");
  git(worktree, ["add", "a.txt"], home);
  git(worktree, ["commit", "--quiet", "-m", "main"], home);
  const mainSha = git(worktree, ["rev-parse", "HEAD"], home).trim();
  git(worktree, ["update-ref", "refs/remotes/origin/master", mainSha], home);
  git(worktree, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master"], home);
  writeFileSync(path.join(worktree, "a.txt"), "session\n");
  git(worktree, ["commit", "--quiet", "--all", "-m", "session"], home);
  const head = git(worktree, ["rev-parse", "HEAD"], home).trim();
  const lane = "pnpm --filter @repo/app test";
  const report = path.join(root, "lanes.txt");
  writeFileSync(report, `IN THE TURBO GRAPH: 1 packages\n    ${lane}\n`);
  const red = { id: "list.test.ts > sorts rows", assertion: "expected [ 2, 1 ] to deeply equal [ 1, 2 ]" };
  const failures = (input) => { const file = path.join(root, `failures-${Math.random().toString(16).slice(2)}.json`); writeFileSync(file, JSON.stringify(input)); return file; };
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, "record", "--worktree", worktree, "--head", head, "--command", lane, "--report", report, ...args], { encoding: "utf8", env: { ...process.env, HOME: home } });
  const refused = [
    [["--result", "main-preexisting", "--main-sha", mainSha], /needs --main-sha and --failures/],
    [["--result", "main-preexisting", "--main-sha", head, "--failures", failures({ branch: [red], main: [red] })], /not this clone's exact fetched origin\/master/],
    [["--result", "main-preexisting", "--main-sha", mainSha, "--failures", failures({ branch: [red], main: [{ ...red, assertion: "expected 3" }] })], /does not fail on main with the same assertion/],
    [["--result", "main-preexisting", "--main-sha", mainSha, "--failures", failures({ branch: [], main: [red] })], /nonempty branch and main lists/],
    [["--result", "pass", "--failures", failures({ branch: [red], main: [red] })], /--failures goes only with it/],
  ];
  for (const [args, message] of refused) {
    const out = run(...args);
    assert.notEqual(out.status, 0, args.join(" "));
    assert.match(out.stderr + out.stdout, message, args.join(" "));
  }
  assert.equal(existsSync(path.join(worktree, ".git", "vibe-lane-results.json")), false, "a refused record writes nothing");
  const recorded = run("--result", "main-preexisting", "--main-sha", mainSha, "--failures", failures({ branch: [red], main: [red, { id: "other", assertion: "x" }] }));
  assert.equal(recorded.status, 0, recorded.stdout + recorded.stderr);
  const [entry] = JSON.parse(readFileSync(path.join(worktree, ".git", "vibe-lane-results.json"), "utf8"));
  assert.deepEqual([entry.result, entry.mainSha, entry.mainSource.head, entry.failures], ["main-preexisting", mainSha, mainSha, [red]]);
  const checked = spawnSync(process.execPath, [SCRIPT, "check", "--worktree", worktree, "--report", report], { encoding: "utf8", env: { ...process.env, HOME: home } });
  assert.match(checked.stdout, /^MAIN-PREEXISTING-LANE pnpm --filter @repo\/app test/m);
  assert.deepEqual(sharedMainFailures({ branch: [red], main: [red] }), [red]);
});


test("a busy machine slot queues the direct pnpm stack and captured main retains its original ticket", async t => {
  const {root, home, cleanup} = makeHome("vibe-direct-stack-");
  t.after(cleanup);
  const branch = path.join(root, "branch"), main = path.join(root, "main"), lock = path.join(root, "lock");
  git(root, ["init", "--quiet", "--initial-branch=issue-ISS-42", branch], home);
  mkdirSync(path.join(branch, "e2e"));
  writeFileSync(path.join(branch, "e2e/run-containerized.sh"), 'echo ran > "$1"\n');
  writeFileSync(path.join(branch, "package.json"), JSON.stringify({scripts:{"e2e:containerized":"bash e2e/run-containerized.sh"}}));
  git(branch, ["add", "."], home);
  git(branch, ["commit", "--quiet", "-m", "fixture"], home);
  const head = git(branch, ["rev-parse", "HEAD"], home);
  git(branch, ["worktree", "add", "--detach", main, head], home);
  const marker = path.join(root, "payload");
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  const machineSlot = lock + ".machine-slot";
  const payload = `#!/usr/bin/env node
const fs=require('node:fs');
const holder=JSON.parse(fs.readFileSync(${JSON.stringify(path.join(machineSlot,"owner"))},'utf8'));
fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify({cwd:process.cwd(),ticket:holder.ticket})+'\\n');
process.exit(1);
`;
  writeFileSync(path.join(bin, "pnpm"), payload, {mode:0o755});
  const lane = "pnpm -w run e2e:containerized -- --list";
  const report = path.join(root, "lanes.txt");
  writeFileSync(report, "    " + lane + "\n");
  mkdirSync(lock + ".machine-slot");
  writeFileSync(path.join(lock + ".machine-slot", "pid"), String(process.pid));
  writeFileSync(path.join(lock + ".machine-slot", "owner"), "fixture-machine-holder");
  const shim = path.join(root, "fixture-lock.cjs");
  const portable = path.join(root, "fixture-slot.mjs");
  const module = new URL("../../../lib/vibe/scripts/e2e-lock.mjs", import.meta.url).href;
  writeFileSync(portable, `import { e2eLockCli } from ${JSON.stringify(module)}; await e2eLockCli(process.argv.slice(2), ${JSON.stringify(lock + ".machine-slot")});`);
  const entry = fileURLToPath(new URL("./e2e-lock.mjs", import.meta.url));
  // Only substitute the deployment-specific slot path. All admission and lane code still executes.
  writeFileSync(shim, `const cp = require("node:child_process"), spawn = cp.spawnSync;
cp.spawnSync = (cmd, args, opts) => {
  if (cmd === process.execPath && args[0] === ${JSON.stringify(entry)}) {
    args = [${JSON.stringify(portable)}, ...args.slice(1)];
  }
  return spawn(cmd, args, opts);
};
require("node:module").syncBuiltinESMExports();`);
  const child = spawn(process.execPath, ["--require", shim, SCRIPT, "run", "--worktree", branch, "--head", head,
    "--report", report, "--command", lane, "--main-worktree", main, "--main-sha", head], {
    env:{...process.env, HOME:home, COMPOSE_PROJECT_NAME:"fixture-stack", VIBE_E2E_DOCKER:path.join(bin,"unused-docker"), PATH:bin + path.delimiter + process.env.PATH, [STAGING_IDENTITY_KEY]:"fixture"},
  });
  let output="";
  child.stdout.on("data", chunk => output+=chunk);
  child.stderr.on("data", chunk => output+=chunk);
  const finished = new Promise(resolve => child.once("close",resolve));
  const waiters = path.join(home,".codex/vibe/locks/e2e-stack.waiters");
  try {
    for (let i=0; i<100 && !(existsSync(waiters) && readdirSync(waiters).length); i++) {
      if (child.exitCode !== null) break;
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.ok(existsSync(waiters) && readdirSync(waiters).length,output);
    assert.equal(existsSync(marker),false);
  } finally {
    rmSync(machineSlot,{recursive:true,force:true});
    await finished;
  }
  assert.equal(child.exitCode,1,output);
  assert.deepEqual(readFileSync(marker,"utf8").trim().split("\n").map(line=>JSON.parse(line)),
    [{cwd:branch,ticket:"ISS-42"},{cwd:main,ticket:"ISS-42"}]);
});

test("a busy machine slot refuses the reported direct stack on both branch and captured main", t => {
  const {root, home, cleanup} = makeHome("vibe-direct-stack-");
  t.after(cleanup);
  const branch = path.join(root, "branch"), main = path.join(root, "main"), lock = path.join(root, "lock");
  git(root, ["init", "--quiet", "--initial-branch=issue-ISS-42", branch], home);
  mkdirSync(path.join(branch, "e2e"));
  writeFileSync(path.join(branch, "e2e/run-containerized.sh"), 'echo ran > "$1"\n');
  git(branch, ["add", "."], home);
  git(branch, ["commit", "--quiet", "-m", "fixture"], home);
  const head = git(branch, ["rev-parse", "HEAD"], home);
  git(branch, ["worktree", "add", "--detach", main, head], home);
  const marker = path.join(root, "payload");
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "pnpm"), '#!/bin/sh\n[ "$1" = exec ] || exit 64\nshift\nexec "$@"\n', {mode:0o755});
  const lane = "pnpm exec bash e2e/run-containerized.sh " + marker + " --no-build";
  const report = path.join(root, "lanes.txt");
  writeFileSync(report, "    " + lane + "\n");
  mkdirSync(lock + ".machine-slot");
  writeFileSync(path.join(lock + ".machine-slot", "pid"), String(process.pid));
  writeFileSync(path.join(lock + ".machine-slot", "owner"), "fixture-machine-holder");
  const shim = path.join(root, "fixture-lock.cjs");
  const portable = path.join(root, "fixture-slot.mjs");
  const module = new URL("../../../lib/vibe/scripts/e2e-lock.mjs", import.meta.url).href;
  writeFileSync(portable, `import { e2eLockCli } from ${JSON.stringify(module)}; await e2eLockCli(process.argv.slice(2), ${JSON.stringify(lock + ".machine-slot")});`);
  const entry = fileURLToPath(new URL("./e2e-lock.mjs", import.meta.url));
  // Only substitute the deployment-specific slot path. All admission and lane code still executes.
  writeFileSync(shim, `const cp = require("node:child_process"), spawn = cp.spawnSync;
cp.spawnSync = (cmd, args, opts) => {
  if (cmd === process.execPath && args[0] === ${JSON.stringify(entry)}) {
    args = [${JSON.stringify(portable)}, args[1], "--lock-dir", ${JSON.stringify(lock)}, "--wait-seconds", "0", ...args.slice(2)];
  }
  return spawn(cmd, args, opts);
};
require("node:module").syncBuiltinESMExports();`);
  const result = spawnSync(process.execPath, ["--require", shim, SCRIPT, "run", "--worktree", branch, "--head", head,
    "--report", report, "--command", lane, "--main-worktree", main, "--main-sha", head], {
    encoding:"utf8", env:{...process.env, HOME:home, PATH:bin + path.delimiter + process.env.PATH, [STAGING_IDENTITY_KEY]:"fixture"},
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(result.stdout.match(/fixture-machine-holder/g)?.length, 2, result.stdout + result.stderr);
  assert.equal(existsSync(marker), false);
});

test("a bare executable and workspace-root pnpm lanes survive report selection and lock dispatch", () => {
  const commands = ["pnpm lint", "e2e/run-containerized.sh", "pnpm --workspace-root e2e:containerized"];
  assert.deepEqual(reportLanes(commands.map(command => "    " + command).join("\n")), commands);
  for (const command of commands.slice(1)) {
    const values = {command,worktree:"/fixture", "fleet-owner":"fixture","fleet-orch":"/fleet","fleet-where":"local"};
    const call = fleetLaneInvocation(values, {head:"a".repeat(40)}, "/detached-main", "fixture-42");
    assert.ok(call.args.includes("--containerized-e2e-build"));
    assert.deepEqual(call.args.slice(call.args.indexOf("--stack-ticket"), call.args.indexOf("--stack-ticket") + 2), ["--stack-ticket","fixture-42"]);
  }
});

test("pre-PR and fleet share direct Compose, Dagger and option-bearing shell stack admission", () => {
  const cases = [
    ["docker compose -p qa -f e2e/compose.yml build api","--containerized-e2e-build"],
    ["docker compose -p qa -f e2e/compose.yml up --no-build","--compose-e2e"],
    ["docker compose --file=e2e/compose.yml --project-name=qa up", "--compose-e2e"],
    ["docker compose -f e2e/compose.yml run --rm runner", "--compose-e2e"],
    ["docker compose -f e2e/compose.yml up", "--compose-e2e"],
    ["docker compose --file=e2e/compose.yml up --build","--containerized-e2e-build"],
    ["pnpm -w exec dagger call e-2-e","--containerized-e2e-build"],
    ["pnpm --workspace-root exec dagger call e-2-e","--containerized-e2e-build"],
    ["bash -e e2e/run-containerized.sh","--containerized-e2e-build"],
    ["bash -- e2e/run-containerized.sh --no-build","--compose-e2e"],
  ];
  for (const [command,admission] of cases) {
    assert.deepEqual(reportLanes("    "+command),[command],command);
    const source={head:"a".repeat(40)}, values={command,worktree:"/fixture"};
    const local=fleetLaneInvocation(values,source,"/main","fixture-42");
    assert.ok(local.args.includes("fixture-42"),command);
    const fleet=fleetLaneInvocation({...values,"fleet-where":"local","fleet-orch":"/orch","fleet-owner":"worker"},source,"/main","fixture-42");
    assert.ok(fleet.args.includes(admission),command);
    assert.ok(fleet.args.includes("fixture-42"),command);
  }
});

test("provider stack harness and Compose run share admission in a mixed lane report",async ()=>{
  const {reportLanes}=await import("../../../../vibe-closedloop/skills/vibe/scripts/pre-pr-lanes.mjs");
  for(const command of ["docker compose -f e2e/compose.yml run --rm runner","e2e/run-desktop-sync-harness.sh","COMPOSE_PROJECT_NAME=sample docker compose -f e2e/compose.yml run --rm runner","E2E_CONTAINER_RUNNER=0 e2e/run-containerized.sh -- sample.spec.ts","docker compose -f e2e/compose.yml restart","docker compose -f e2e/compose.yml start"]){
    assert.deepEqual(reportLanes("    pnpm test\n    "+command),["pnpm test",command]);
  }
});

test("only the provider control CLI Compose mode takes the machine lease",async ()=>{
  const {fleetLaneInvocation}=await import("../../../../vibe-closedloop/skills/vibe/scripts/pre-pr-lanes.mjs");
  const invoke=command=>fleetLaneInvocation({command,worktree:"/fixture"},{head:"a".repeat(40)},"/fixture","QA-42");
  for(const mode of ["compose","host"]) for(const prefix of ["pnpm control","pnpm run control","/opt/bin/pnpm run control"])
    assert.equal(!!invoke(prefix+" up web --stack "+mode),mode==="compose");
  assert.equal(!!invoke("docker compose -f e2e/compose.yml ps"),false);
});

test("effective package and Compose manifest directory participate in stack admission",async()=>{
  const {fleetLaneInvocation}=await import("../../../../vibe-closedloop/skills/vibe/scripts/pre-pr-lanes.mjs");
  const invoke=command=>!!fleetLaneInvocation({command,worktree:"/fixture"},{head:"a".repeat(40)},"/fixture","QA-42");
  for(const prefix of ["pnpm -C . run","pnpm --dir=. run","pnpm --dir . run"])
    for(const mode of ["compose","host"])assert.equal(invoke(prefix+" control up web --stack "+mode),mode==="compose");
  for(const directory of ["e2e","unrelated"]) assert.equal(invoke("cd "+directory+" && docker compose -f compose.yml up -d"),directory==="e2e");
});
