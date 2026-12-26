import { installedProviders } from "../../../../vibe-closedloop/lib/vibe/scripts/provider.mjs";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { git, makeCheckout, makeHome } from "../../../../vibe/skills/vibe/scripts/test-fixtures.mjs";
import { admitCloudEnvironment, cloudHostArgvAdvisories, cloudHostInstruction, confirmCloudEnvironment, describeCloudLanes, verifyCloudHostProtocol } from "../../../../vibe-closedloop/lib/vibe/scripts/cloud-validation-environment.mjs";
import { directValidationLanes } from "./cloud-check-command.mjs";
import { runCloudHostPlan } from "../../../../vibe-closedloop/lib/vibe/scripts/cloud-validation-host.mjs";
import { validateCommit, validateValidationRequest, validationLanes } from "../../../../vibe-closedloop/lib/vibe/scripts/cloud-worker.mjs";
import { ledgerPath, NO_EXECUTOR, readLedger } from "../../../../vibe-closedloop/lib/vibe/scripts/cloud-routines.mjs";
import { installPnpmHelpFixture } from "./pnpm-help-test-fixture.mjs";
import { encodeOutcomes, outcomeLine } from "./cloud-outcome-artifact.mjs";
import { readHostPlan } from "./cloud-outcome-test-fixture.mjs";
import { fixtureGateOverride } from "../../handoff/scripts/gate-override-test-fixture.mjs";
import { recordedOperatorReply } from "../../handoff/scripts/operator-reply.mjs";

installPnpmHelpFixture();

const TOOL = { commit: "a".repeat(40), ref: "refs/heads/vibe-proof" };
const ENV = "env_01LxFsf5RAQbZ2Yuuv7Bx4x8";
const PIN = { environmentId: ENV, accountUuid: "a0a01111-1111-4111-a111-111111111111" };
const NOW = Date.parse("2026-11-19T22:16:00Z");
const CHECKS = { workspace: true, nonRoot: true, ports: true, chromium: true, chromium1254:true, gitUtc: true };
const LANES = [{ name: "desktop-tests", command: "pnpm --dir apps/desktop test" }, { name: "gardener", command: "pnpm test:gardener" }];
const warningLine = ({ code, found, suggest }) => `Warning [${code}]: ${found}. Suggested route: ${suggest}`;

/** Admit with an advisory collector: the warnings it raised, and the host the validation continues with. */
function admitted(lanes, options) {
  const seen = [];
  let host;
  let error;
  try { host = admitCloudEnvironment(lanes, { ...options, advise: (advisory) => seen.push(advisory) }); }
  catch (thrown) { error = thrown; }
  return { host, error, codes: seen.map(({ code }) => code), text: seen.map(warningLine).join("\n") };
}

const advisoryRecords = (worktree) => readFileSync(path.join(worktree, ".git", "vibe-policy-advisories.jsonl"), "utf8")
  .trim().split("\n").map((line) => JSON.parse(line));

test("declared host protocols admit current tooling and each missing marker has a specific fallback or reason", () => {
  const host = readFileSync(new URL("./cloud-validation-host.mjs", import.meta.url), "utf8");
  const web = [{ name: "smoke", command: "pnpm e2e:containerized -- --grep @smoke" }];
  const inspect = (lanes, absent) => {
    const { modules, reporterModules, bootstrap, ...protocol } = verifyCloudHostProtocol(TOOL, lanes, { reporter: { files: ["cloud-outcome-writer.mjs"] },
      read(file) {
        if (file.endsWith("/cloud-validation-host.mjs")) return host.replace(`export const ${absent} = 1;`, "");
        if (file.endsWith("/provider/provider.json")) return readFileSync(new URL("../../../../vibe-closedloop/provider/provider.json", import.meta.url), "utf8");
        return readFileSync(new URL(path.basename(file), import.meta.url), "utf8");
      } });
    assert.ok(modules.includes("file-tail.mjs"));
    assert.equal(bootstrap, installedProviders()[0].contract.data.recipes.bootstrap.command);
    assert.equal(Boolean(reporterModules?.includes("cloud-outcome-writer.mjs")), protocol.reporter);
    return protocol;
  };
  assert.deepEqual(inspect(web), { batch: true, planFile: true, reporter: true, recoverInterrupted: true });
  assert.deepEqual(inspect(LANES, "HOST_BATCH_PROTOCOL"), { batch: false, planFile: true, reporter: true });
  assert.deepEqual(inspect(LANES, "HOST_MACHINE_OUTCOME_PROTOCOL"), { batch: true, planFile: true, reporter: false, recoverInterrupted: true });
  assert.deepEqual(inspect(LANES, "HOST_INTERRUPTED_OUTPUT_PROTOCOL"), { batch: true, planFile: true, reporter: true });
  for (const name of ["HOST_MANAGED_WEB_PROTOCOL", "HOST_CI_SELECTION_PROTOCOL", "HOST_PLAYWRIGHT_REPORT_PROTOCOL"]) {
    assert.throws(() => inspect(web, name), { code: "CLOUD_HOST_TOOL_UNAVAILABLE",
      message: new RegExp(name + ".*validate --request cloud-capabilities-request[.]json") });
  }
});

test("an ordinary Docker request declares bootstrap and preserves the managed plan field", () => {
  const lane = { name: "integration", command: "node integration-check.mjs", docker: true };
  const options = { readCommitted: () => { throw new Error("missing fixture"); } };
  const direct = directValidationLanes({ lanes: [lane] }, options);
  assert.deepEqual(describeCloudLanes(direct)[0].prerequisites.capabilities, ["dockerBootstrap"]);
  const brief = cloudHostInstruction({ tool: TOOL, affected: [] }, { lanes: direct, commit: TOOL.commit });
  assert.equal(readHostPlan(brief).lanes[0].docker, true);
  const classified = describeCloudLanes([
    { name: "web", command: "pnpm e2e:containerized", cloudE2E: "web wrapper" },
    { name: "container", command: "pnpm docker:ensure", containerPnpm: true },
    { name: "desktop", command: "pnpm --dir apps/desktop test:e2e", cloudE2E: "desktop wrapper" },
  ]);
  assert.deepEqual(classified.map(item => item.prerequisites.capabilities.filter(name => ["dockerBootstrap", "display"].includes(name))),
    [["dockerBootstrap"], ["dockerBootstrap"], ["display"]]);
});

test("an undeclared Docker command or committed script names the request field", () => {
  const committed = {
    "package.json": JSON.stringify({ scripts: { integration: "docker compose up -d" } }),
    "scripts/integration.mjs": 'execFileSync("docker", ["compose", "up"])',
  };
  const options = { readCommitted: file => committed[file] };
  for (const command of ["docker info", "pnpm integration", "node scripts/integration.mjs"]) {
    assert.throws(() => directValidationLanes({ lanes: [{ name: "integration", command }] }, options),
      { code: "CLOUD_DOCKER_REQUIRED", message: /"docker": true/ });
  }
});

test("current managed tooling checkpoints a one-lane request", () => {
  const lane = { name: "unit", command: "node --test unit.mjs" };
  const brief = cloudHostInstruction({ tool: TOOL, affected: [], recoverInterrupted: true },
    { lanes: [lane], commit: TOOL.commit });
  assert.deepEqual(readHostPlan(brief).batches, [[0]]);
  assert.match(brief, /cloud-host-lifecycle\.mjs/);
  assert.match(brief, /file-tail\.mjs/);
  assert.match(brief, /report-interrupted/);
});

test("a legacy managed host launches one lane per request and uses the local machine reporter", async (t) => {
  const f = makeHome("vibe-legacy-host-");
  t.after(f.cleanup);
  const worktree = path.join(f.root, "checkout");
  const repository = "closedloop-ai/claude-plugins";
  makeCheckout({ ...f, checkout: worktree, remoteUrl: `https://github.com/${repository}.git` });
  const commit = git(worktree, ["rev-parse", "HEAD"], f.home);
  mkdirSync(path.dirname(ledgerPath(f.home)), { recursive: true });
  writeFileSync(ledgerPath(f.home), JSON.stringify({ ...readLedger(f.home), environmentPin: PIN }));
  assert.ok(confirmCloudEnvironment({ home: f.home, pin: PIN, tool: TOOL, environmentId: ENV, now: Date.now(),
    completed: true, sessionId: "probe-session", outcome: { name: "cloud-capabilities", exitCode: 0,
      stdoutTail: `CLOUD_HOST_RUNTIME ${JSON.stringify({ commit: TOOL.commit, checks: CHECKS })}` } }));
  const request = { worktree, commit, repository, branch: "main", provider: "claude", model: "model", lanes: LANES,
    runtimeTool: TOOL, claudeEnvironment: ENV };
  let run = 0;
  const briefs = [];
  const reports = new Map();
  const remote = (action, payload) => {
    if (action === "create" || action === "update") {
      if (action === "update") briefs.push(payload.body.job_config.ccr.events[0].data.message.content);
      return { trigger: { id: "standing", mcp_connections: [] } };
    }
    if (action === "run") {
      const brief = briefs.at(-1);
      const packed = /cloud-outcome-writer\.mjs ([\w-]+) "\$d"/.exec(brief)?.[1];
      assert.ok(packed, "legacy host uses a portable reporter");
      const { key, names } = JSON.parse(Buffer.from(packed, "base64url").toString("utf8"));
      assert.equal(names.length, 1);
      assert.doesNotMatch(brief, /"batches":/);
      assert.match(brief, /vibe-outcomes-[a-f0-9]{16}\/cloud-outcome-writer\.mjs/);
      const stream = { bytes: 0, sha256: "a".repeat(64) };
      reports.set(`session-${++run}`, outcomeLine(encodeOutcomes({ key, commit, repository, host: "vm",
        directory: "/tmp/vibe-lane-results-abc123", lanes: [{ exitCode: 0, privateStreams: { stdout: stream, stderr: stream } }] })));
      return { run_id: `run-${run}`, session_id: `session-${run}` };
    }
    if (action === "list_runs") return { data: [{ id: `run-${run}`, session_id: `session-${run}`, status: "completed" }] };
    if (action === "get_run_log") return { log: reports.get(payload.session_id) };
    assert.fail(action);
  };
  const options = { home: f.home, currentAccount: () => PIN.accountUuid, remote, stderr: () => {},
    sleep: async () => {}, toolInspector: (_worktree, _tool, check) => check(() => "// legacy host") };
  for (let i = 0; i < 2; i++) {
    const result = await validateCommit(request, options);
    assert.deepEqual(result.lanes.map(lane => [lane.name, lane.exitCode]), LANES.map(lane => [lane.name, 0]));
    assert.equal(result.passed, true);
    assert.equal(result.attempts.length, 2);
  }
  assert.equal(run, 2, "the two successful member receipts are reused");
});

test("ISS-14476 admits only current exact full env/account/tool proof and preserves both affected lane names", (t) => {
  const f = makeHome("vibe-runtime-admission-");
  t.after(f.cleanup);
  const inputs = { home: f.home, pin: PIN, tool: TOOL, environmentId: ENV, now: NOW };
  const check = (overrides = {}) =>
    admitCloudEnvironment(LANES, { ...inputs, currentAccount: PIN.accountUuid, ...overrides });
  const record = (checks, fields = {}) => confirmCloudEnvironment({
    ...inputs, completed: true, sessionId: "session-exact",
    outcome: { name: "cloud-capabilities", exitCode: 0, stdoutTail: `CLOUD_HOST_RUNTIME ${JSON.stringify({ commit: TOOL.commit, checks })}` }, ...fields,
  });
  const warned = (overrides = {}) => admitted(LANES, { ...inputs, currentAccount: PIN.accountUuid, ...overrides });
  const refuses = /desktop-tests.*gardener.*run in the remote heavy slot \(fleet\.sh <orchDir> remote slot heavy\)/;
  const missing = warned();
  assert.match(missing.text, /^Warning \[CLOUD_LANES_UNAVAILABLE\]: desktop-tests \(workspace, ports, chromium, chromium1254\); gardener \(gitUtc\) have no current exact environment, account and tooling proof\. Suggested route: .*same pinned account and environment, or run in the remote heavy slot \(fleet\.sh <orchDir> remote slot heavy\)$/);
  assert.deepEqual(missing.host.affected.map(({ name }) => name), ["desktop-tests", "gardener"], "the lanes still go to the managed host");
  assert.equal(record(CHECKS), true);
  const ready = check();
  assert.deepEqual(ready.affected.map(({ name }) => name), ["desktop-tests", "gardener"]);
  for (const age of [32 * 60_000, 6 * 60 * 60_000]) {
    assert.deepEqual(check({ now: NOW + age }), ready, "the same probe supports later validations without another measurement");
  }
  const instructions = cloudHostInstruction(ready, { lanes: LANES, commit: "c".repeat(40) });
  assert.match(instructions, /git\("merge-base", "--is-ancestor", commit, "FETCH_HEAD"\)/);
  assert.match(instructions, /verified tooling commit a{40}/);
  // The runner outlasts the Bash tool's 10-minute wait, so it leaves files to poll and the agent may not give up early.
  // Its output stays visible: r13 and r14 were refused as undermining oversight when a redirect hid it in .git.
  const runnerLine = instructions.split("\n").find(line => /^node \/tmp\/.* --plan /.test(line));
  const host = /^(node \/tmp\/vibe-validation-host-[a-f0-9]{16}\/cloud-validation-host\.mjs)/.exec(runnerLine)?.[1];
  assert.ok(host);
  assert.match(runnerLine, /--plan \/tmp\/vibe-validation-host-[a-f0-9]{16}\/cloud-validation-host\.mjs\.input\.json$/);
  assert.doesNotMatch(runnerLine, /[>|]/, "runner output stays visible");
  assert.doesNotMatch(instructions, />\s*\/tmp\/vibe-validation-host-[^\s]*\.(?:out|exit)/, "the agent never redirects the runner into its own files");
  assert.deepEqual(instructions.split("\n").filter(line => line.startsWith(host)), [runnerLine, host + " lanes-0", host + " lanes-1", host + " report"]);
  assert.match(instructions, /each lanes-N call writes .*\.lanes-N\.exit/);
  assert.match(instructions, /wait for its exit file with a foreground `until` loop before starting the next call/);
  assert.match(instructions, /CLOUD_HOST_LANE_FINISHED lines from its .out file/);
  assert.match(instructions, /report-interrupted` once instead of the remaining phases/);
  assert.match(instructions, /"browser":\s*true/);
  assert.match(instructions, /"commit":\s*"c{40}"/);
  const expiresAt = NOW + 8 * 60 * 60_000;
  const localTime = new Date(expiresAt).toLocaleString("en-US", {
    year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short",
  });
  assert.ok(check({ now: expiresAt }), "the proof is still valid at the exact boundary");
  const expired = warned({ now: expiresAt + 1 });
  assert.ok(expired.text.includes(`capability proof expired at ${localTime}. Suggested route: rerun the cloud-capabilities lane`));
  assert.doesNotMatch(expired.text, /no current exact/);
  assert.ok(expired.host, "the validation continues past an expired proof");
  assert.match(warned({ environmentId: "env_01Other" }).text, /the requested environment differs from the pinned environment/);
  assert.match(warned({ currentAccount: "other-actor" }).text, /the signed-in account differs from the pinned account/);
  assert.match(warned({ tool: { ...TOOL, ref: "refs/heads/other" } }).text, /the recorded capability proof is for different tooling.*commit and ref/);
  assert.match(warned({ tool: { ...TOOL, commit: "b".repeat(40) } }).text, /the recorded capability proof is for different tooling/);
  const mutation = { name: "desktop-proof", command: "pnpm test", desktopMutation: true, prerequisites: { packages: [], capabilities: ["display"], env: null } };
  assert.throws(() => admitCloudEnvironment([mutation], { ...inputs, currentAccount: PIN.accountUuid, tool: { ...TOOL, commit: "b".repeat(40) } }),
    /proof is for different tooling.*validate --request cloud-capabilities-request\.json/);
  const released = warned({ tool: { commit: "b".repeat(40), ref: "refs/heads/new-release" } });
  assert.ok(released.host, "the validation continues on the new tooling");
  assert.match(released.text, /https:\/\/github\.com\/closedloop-ai\/claude-plugins\.git/);
  assert.match(released.text, /refs\/heads\/new-release/);
  assert.match(released.text, /b{40}/);
  assert.match(released.text, /node plugins\/vibe-closedloop\/lib\/vibe\/scripts\/cloud-worker\.mjs validate --request cloud-capabilities-request\.json/);
  assert.match(warned({ environmentId: "env_01Other", pin: { ...PIN, environmentId: "env_01Other" } }).text, /no capability proof for the requested environment/);
  assert.match(warned({ currentAccount: "other-actor", pin: { ...PIN, accountUuid: "other-actor" } }).text, /no capability proof for the signed-in account/);
  assert.equal(record({ ...CHECKS, chromium: false }), true);
  record({...CHECKS,chromium:false,dockerBootstrap:true});
  assert.equal(admitCloudEnvironment([{name:"docker-setup",command:"pnpm docker:ensure",containerPnpm:true}],
    {...inputs,currentAccount:PIN.accountUuid}), null);
  // ISS-14874 AC-9: no daemon runs at lane start (docker false), but the measured bootstrap starts one.
  assert.deepEqual(admitCloudEnvironment([{ name: "web-container", command: "e2e/run-containerized.sh -- --list", cloudE2E: "(preflight)" }],
    { ...inputs, currentAccount: PIN.accountUuid }).affected.map(({ name }) => name), ["web-container"]);
  assert.match(warned().text, /desktop-tests.*chromium/, "a partial new measurement supersedes a passing measurement");
  assert.equal(record(CHECKS), true);
  assert.equal(record(CHECKS, { outcome: { name: "cloud-capabilities", exitCode: 1, stdoutTail: "" } }), false);
  assert.match(warned().text, refuses, "a failed replacement also invalidates positive evidence");
  assert.equal(admitCloudEnvironment([{ name: "unit", command: "node --test simple.test.mjs" }], {}), null);
});

test("ISS-14874 AC-4 a Desktop E2E lane stays off the managed host so its committed workflow pre-suite steps run", (t) => {
  const f = makeHome("vibe-runtime-desktop-e2e-");
  t.after(f.cleanup);
  const desktop = { name: "desktop-e2e", command: "pnpm --dir apps/desktop test:e2e test/e2e/branches-row-click.spec.ts", cloudE2E: "(workflow suite)" };
  const [described] = describeCloudLanes([desktop]);
  assert.ok(described.prerequisites.capabilities.includes("display"), "the lane needs a measured display before admission");
  const inputs = { home: f.home, pin: PIN, tool: TOOL, environmentId: ENV, now: NOW, currentAccount: PIN.accountUuid };
  const checks = Object.fromEntries(["workspace", "nonRoot", "ports", "chromium", "gitUtc", ...described.prerequisites.capabilities].map((key) => [key, true]));
  assert.equal(confirmCloudEnvironment({ ...inputs, completed: true, sessionId: "session-desktop",
    outcome: { name: "cloud-capabilities", exitCode: 0, stdoutTail: `CLOUD_HOST_RUNTIME ${JSON.stringify({ commit: TOOL.commit, checks })}` } }), true);
  // The managed host runs only the lane's own command; the portable route runs its workflow command (verify Electron
  // binary, build Desktop, D-Bus and keyring session, then the spec). Session cse_0197q288AogeAdHPSVDTnXAd took the host.
  assert.equal(admitCloudEnvironment([desktop], inputs), null);
  assert.throws(() => admitCloudEnvironment([desktop, LANES[0]], inputs), /separately from non-root application lanes/);
});

test("ISS-15068 warns only for dependent lanes and carries the measured namespace failure", (t) => {
  const f = makeHome("vibe-runtime-namespace-");
  t.after(f.cleanup);
  const inputs = { home: f.home, pin: PIN, tool: TOOL, environmentId: ENV, now: NOW, currentAccount: PIN.accountUuid };
  const control = { name: "control", command: "pnpm --filter @repo/control test" };
  const docker = { name: "docker", command: "pnpm docker:ensure", containerPnpm: true };
  const unit = { name: "unit", command: "node --test simple.test.mjs" };
  const check = (overrides) => admitted([control, docker, unit], { ...inputs, ...overrides });
  const portRange = (overrides) => check(overrides).text.split("\n").filter((line) => line.startsWith("Warning [CLOUD_PORT_RANGE_UNAVAILABLE]")).join("\n");
  const refusal = /^Warning \[CLOUD_PORT_RANGE_UNAVAILABLE\]: isolated control port pairs unavailable\. control: .*no successful fixed-range.*Suggested route: run in the remote heavy slot/;
  const unproven = check();
  assert.match(unproven.text, refusal);
  assert.match(unproven.error.message, /separately from non-root application lanes/, "past the advisory the mixed request reaches its shape check");
  assert.deepEqual(admitted([control, unit], inputs).host.affected.map(({ name }) => name), ["control"], "the control lane still runs on the managed host");
  const untooled = check({ tool: undefined });
  assert.match(untooled.text, refusal);
  assert.ok(untooled.codes.includes("CLOUD_LANES_UNAVAILABLE"));
  assert.equal(untooled.host, null, "with no runtimeTool the lanes run without the managed host");
  const runtime = (controlNamespace) => `CLOUD_HOST_RUNTIME ${JSON.stringify({ commit: TOOL.commit,
    checks: { ...CHECKS, controlNamespace, controlPortPairs: controlNamespace, docker: false, dockerBootstrap: true } })}`;
  const record = (stdoutTail) => confirmCloudEnvironment({ ...inputs, completed: true, sessionId: "session-probe",
    outcome: { name: "cloud-capabilities", exitCode: 0, stdoutTail } });
  assert.equal(record(runtime(false) + '\nCLOUD_CAPABILITY_FAILURES {"controlNamespace":{"reason":"future shape"}}'), true);
  assert.match(check().text, refusal);
  assert.equal(record(runtime(false) + '\nCLOUD_CAPABILITY_FAILURES ' + JSON.stringify({ controlNamespace: {
    exitCode: 1, reason: "unshare --user --map-current-user --net", tail: ["unshare: Operation not permitted", "TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123"],
  } })), true);
  const measured = portRange();
  assert.match(measured, /control: controlNamespace: unshare --user --map-current-user --net \(exit 1\).*Operation not permitted.*Suggested route: run in the remote heavy slot/);
  assert.doesNotMatch(measured, /ghp_|docker|unit/);
  assert.match(check({ now: NOW + 9 * 60 * 60_000 }).text, refusal);
  assert.equal(admitCloudEnvironment([docker], inputs), null);
  assert.equal(admitCloudEnvironment([unit], inputs), null);
  assert.equal(record(runtime(true)), true);
  assert.equal(admitCloudEnvironment([control, unit], inputs).affected[0].name, "control");
});

test("ISS-15803 validate warns, records and continues for control-test when the probe could only bind an arbitrary port", async (t) => {
  const f = makeHome("vibe-control-pair-admission-");
  t.after(f.cleanup);
  const worktree = path.join(f.root, "checkout");
  const repository = "closedloop-ai/claude-plugins";
  makeCheckout({ ...f, checkout: worktree, remoteUrl: `https://github.com/${repository}.git` });
  const pin = { ...PIN, organizationUuid: "b0b01111-1111-4111-a111-111111111111" };
  const state = ledgerPath(f.home);
  mkdirSync(path.dirname(state), { recursive: true });
  writeFileSync(state, JSON.stringify({ ...readLedger(f.home), environmentPin: pin }));
  const now = Date.now();
  const record = (checks) => confirmCloudEnvironment({ home: f.home, pin, tool: TOOL, environmentId: ENV, now,
    completed: true, sessionId: "previous-capabilities", outcome: { name: "cloud-capabilities", exitCode: 0,
      stdoutTail: `CLOUD_HOST_RUNTIME ${JSON.stringify({ commit: TOOL.commit, checks })}` } });
  assert.equal(record({ ...CHECKS, controlNamespace: true }), true, "the previous proof passed its original contract");
  const request = { worktree, commit: git(worktree, ["rev-parse", "HEAD"], f.home), branch: "proof",
    model: "claude-sonnet-5-5", provider: "claude", repository, claudeEnvironment: ENV, runtimeTool: TOOL,
    lanes: [{ name: "control-test", command: "pnpm --filter @repo/control test" }] };
  const calls = [];
  const lines = [];
  await assert.rejects(() => validateCommit(request, { home: f.home, currentAccount: () => pin, stderr: (line) => lines.push(line),
    proofGit: () => assert.fail("proof push"), remote: action => { calls.push(action); } }),
    /CLOUD_HOST_TOOL_UNAVAILABLE/, "past the port-range advisory the validation goes on to read its pinned tooling");
  const warnings = lines.filter((line) => line.startsWith("Warning [CLOUD_PORT_RANGE_UNAVAILABLE]"));
  assert.equal(warnings.length, 1, "one warning per validation, though admission runs again before dispatch");
  assert.match(warnings[0], /^Warning \[CLOUD_PORT_RANGE_UNAVAILABLE\]: isolated control port pairs unavailable\. control-test: .*Suggested route: run in the remote heavy slot \(fleet\.sh <orchDir> remote slot heavy\)/);
  assert.ok(lines.some((line) => line.startsWith("VIBE_POLICY_ADVISORY ") && line.includes('"code":"CLOUD_PORT_RANGE_UNAVAILABLE"')));
  assert.deepEqual(advisoryRecords(worktree).map(({ code }) => code), ["CLOUD_PORT_RANGE_UNAVAILABLE", "CLOUD_LANES_UNAVAILABLE"]);
  assert.deepEqual(calls, []);
  assert.equal(record({ ...CHECKS, controlNamespace: true, controlPortPairs: true }), true);
  assert.equal(admitCloudEnvironment(validationLanes(request).lanes, {
    home: f.home, pin, tool: TOOL, environmentId: ENV, currentAccount: pin.accountUuid,
  }).affected[0].name, "control-test");
});

test("ISS-14476 validate names unsupported lanes in a warning before any cloud create, then continues", async (t) => {
  const f = makeHome("vibe-runtime-pre-mutation-");
  t.after(f.cleanup);
  const worktree = path.join(f.root, "checkout");
  const repository = "closedloop-ai/claude-plugins";
  makeCheckout({ ...f, checkout: worktree, remoteUrl: `https://github.com/${repository}.git` });
  const commit = git(worktree, ["rev-parse", "HEAD"], f.home);
  const request = { worktree, commit, branch: "proof", model: "claude-sonnet-5-5", provider: "claude",
    repository, claudeEnvironment: ENV, lanes: LANES, runtimeTool: TOOL };
  const calls = [];
  let lines = [];
  const clients = { home: f.home, stderr: (line) => lines.push(line), remote: (action) => { calls.push(action); } };
  const warned = () => lines.filter((line) => line.startsWith("Warning [CLOUD_LANES_UNAVAILABLE]")).join("\n");
  await assert.rejects(() => validateCommit(request, clients), /CLOUD_HOST_TOOL_UNAVAILABLE/,
    "past the advisory a tooled request goes on to read its pinned tooling");
  assert.match(warned(), /CLOUD_LANES_UNAVAILABLE\]: desktop-tests.*gardener.*run in the remote heavy slot \(fleet\.sh <orchDir> remote slot heavy\)/);
  assert.ok(!/runtimeTool/.test(warned().split("Suggested route:")[0]), "a request that names its tool is told about the proof it lacks");
  assert.deepEqual(calls, [], "nothing reached the provider before the tooling check");
  lines = [];
  const { runtimeTool: _tool, ...untooled } = request;
  await assert.rejects(() => validateCommit(untooled, clients), /RemoteTrigger create returned no routine id/,
    "with no runtimeTool the validation continues to the provider without the managed host");
  assert.match(warned(), /CLOUD_LANES_UNAVAILABLE\]: desktop-tests.*The request names no runtimeTool.*validate --request cloud-capabilities-request\.json.*run in the remote heavy slot \(fleet\.sh <orchDir> remote slot heavy\)/);
  assert.deepEqual(calls, ["create"]);
  assert.ok(advisoryRecords(worktree).every(({ code }) => code === "CLOUD_LANES_UNAVAILABLE"));
});

const API_COMMAND = "pnpm --filter api test";
test("AC10 implicit Codex selection keeps managed API tests on Claude", t => {
  const f = makeHome("vibe-cloud-managed-route-");
  t.after(f.cleanup);
  const worktree = path.join(f.root, "checkout");
  makeCheckout({ ...f, checkout: worktree, remoteUrl: "https://github.com/example/widgets.git" });
  const request = { worktree, repository: "example/widgets", branch: "main", commit: git(worktree, ["rev-parse", "HEAD"], f.home),
    model: "fixture", install: "true", codexEnvironment: "01234567-89ab-cdef-0123-456789abcdef~asenvcfg_fixture",
    lanes: [{ name: "api", command: API_COMMAND }] };
  assert.equal(validateValidationRequest(request).provider, "claude");
  assert.equal(validateValidationRequest({ ...request, provider: "codex" }).provider, "codex");
});

// What the provider CI step gives the API tests (pr-test.yml "Run tests"): both blank, and no AWS credential at all.
const CI_API_VALUES = { AWS_REGION: "", AWS_EXECUTION_ENV: "" };
const STALE_FIXTURE = ["AWS_ACCESS_KEY_ID=test-access-key-id", "AWS_SECRET_ACCESS_KEY=test-secret-key", "AWS_REGION=us-west-2"].join("\n") + "\n";

// ISS-15038: the committed fixture contract demanded test AWS keys that the provider CI step never sets and the
// repository's key schema rejects, so every API test lane was refused for a missing fixture.
test("ISS-15038 an API test lane needs no committed fixture and is admitted on the capability proof alone", async (t) => {
  const f = makeHome("vibe-api-env-");
  t.after(f.cleanup);
  const worktree = path.join(f.root, "checkout");
  const repository = "closedloop-ai/claude-plugins";
  makeCheckout({ ...f, checkout: worktree, remoteUrl: `https://github.com/${repository}.git` });
  const request = { worktree, commit: git(worktree, ["rev-parse", "HEAD"], f.home), branch: "proof", model: "claude-sonnet-5-5",
    provider: "claude", repository, claudeEnvironment: ENV, lanes: [{ name: "api-unit", command: API_COMMAND }], runtimeTool: TOOL };
  await assert.rejects(() => validateCommit({ ...request, env: {} }, { home: f.home, remote: () => assert.fail("provider call") }),
    /caller test environment values are refused/);
  const lanes = validationLanes(request).lanes;
  assert.deepEqual(lanes[0].prerequisites.env, { kind: "api-test" });
  assert.equal(confirmCloudEnvironment({ home: f.home, pin: PIN, environmentId: ENV, tool: TOOL, completed: true,
    sessionId: "session-exact-approved", now: NOW,
    outcome: { name: "cloud-capabilities", exitCode: 0, stdoutTail: `CLOUD_HOST_RUNTIME ${JSON.stringify({ commit: TOOL.commit, checks: CHECKS })}` } }), true);
  assert.equal(admitCloudEnvironment(lanes, { home: f.home, pin: PIN, tool: TOOL, environmentId: ENV,
    currentAccount: PIN.accountUuid, now: NOW }).affected[0].name, "api-unit");
  const unproven = admitted(lanes, { home: "/nonexistent", pin: PIN, tool: TOOL, environmentId: ENV, currentAccount: PIN.accountUuid, now: NOW });
  assert.ok(/api-unit \(nonRoot/.test(unproven.text) && !/fixture/.test(unproven.text), "without the proof only the measured capability is missing");
  assert.equal(unproven.host.affected[0].name, "api-unit", "the lane still runs");
});

test("ISS-14476 classifies each lane, and a committed fixture file never changes an API test lane", () => {
  const command = { name: "api-test", command: API_COMMAND };
  for (const read of [undefined, () => STALE_FIXTURE, () => { throw new Error("absent"); }]) {
    assert.deepEqual(describeCloudLanes([command], { commit: "c".repeat(40), read })[0].prerequisites,
      { packages: [], capabilities: ["nonRoot"], env: { kind: "api-test" } });
  }
  const classified = describeCloudLanes([
    { name: "setup:build", command: "pnpm --filter @repo/required build", prerequisite: true },
    { name: "web-container", command: "e2e/run-containerized.sh -- --list", cloudE2E: "(preflight)" },
    { name: "desktop-spec", command: "pnpm --dir apps/desktop test:e2e test/e2e/window.spec.ts", cloudE2E: "(preflight)" },
    { name: "api-alt", command: "pnpm -F api run test" },
    { name: "api-ci", command: JSON.stringify({ workflow: {}, job: { steps: [{ run: "pnpm test", "working-directory": "apps/api" }] } }), workflow: {} },
  ]);
  assert.deepEqual(classified[0].prerequisites, { packages: [], capabilities: [], env: null });
  assert.deepEqual(classified[1].prerequisites.capabilities, ["dockerBootstrap"], "the lane starts the daemon itself, so the measured bootstrap admits it");
  assert.deepEqual(classified[2].prerequisites.capabilities, ["workspace", "ports", "chromium", "chromium1254", "display"]);
  assert.deepEqual(classified[2].prerequisites.packages, ["@repo/required"]);
  assert.equal(classified[3].prerequisites.env.kind, "api-test");
  assert.equal(classified[4].prerequisites.env.kind, "api-test");
});

test("ISS-15038 the host runs an API test lane with the CI step's environment and no AWS credential from anywhere", (t) => {
  const f = makeHome("vibe-api-host-env-");
  t.after(f.cleanup);
  const checkout = path.join(f.root, "checkout");
  mkdirSync(checkout);
  const calls = [];
  const run = (command, args, options) => { calls.push({ command, args, env: options.env }); return { exitCode: 0, stdoutTail: "", stderrTail: "" }; };
  const lanes = describeCloudLanes([{ name: "api", command: API_COMMAND }, { name: "web", command: "pnpm --filter app test" }]);
  const instructions = cloudHostInstruction({ tool: TOOL, affected: lanes.map((l) => ({ name: l.name, ...l.prerequisites })) }, { lanes, commit: TOOL.commit });
  assert.deepEqual(readHostPlan(instructions).lanes.map(({ name, command, apiTest }) => ({ name, command, apiTest })), [
    { name: "api", command: API_COMMAND, apiTest: true },
    { name: "web", command: "pnpm --filter app test", apiTest: false },
  ]);
  const plan = { lanes: [{ name: "api", command: API_COMMAND, apiTest: true }, { name: "web", command: "pnpm --filter app test", apiTest: false }] };
  const work = path.join(f.root, "work");
  mkdirSync(work);
  const results = runCloudHostPlan({ checkout, directory: work, contract: installedProviders()[0].contract, lanes: plan.lanes, uid: 1000, gid: 1000, run,
    environment: { AWS_ACCESS_KEY_ID: "AKIAHOSTKEY000000000", AWS_SECRET_ACCESS_KEY: "host-secret", AWS_SESSION_TOKEN: "host-token", AWS_PROFILE: "host", PATH: process.env.PATH,
      HTTPS_PROXY: "http://proxy.invalid:3128" } });
  assert.deepEqual(results.map(({ exitCode }) => exitCode), [0, 0]);
  const [api, web] = calls;
  assert.deepEqual(Object.fromEntries(Object.entries(api.env).filter(([key]) => key.startsWith("AWS_"))), CI_API_VALUES);
  assert.equal(api.env.HTTPS_PROXY, "http://proxy.invalid:3128", "the host network settings still reach the lane");
  assert.equal(Object.keys(web.env).some((key) => key.startsWith("AWS_")), false, "other lanes get no AWS setting either");
});

test("a pinned host without CI runtime support still receives the API test environment", () => {
  const lane = { name: "api", command: API_COMMAND,
    ciRuntime: { file: ".github/workflows/ci.yml", job: "api", sha256: "a".repeat(64), step: 0 } };
  const lanes = [lane];
  const affected = [{ name: lane.name, capabilities: [], env: { kind: "api-test" } }];
  const brief = (host) => cloudHostInstruction({
    tool: TOOL, affected, ...verifyCloudHostProtocol(TOOL, lanes, { read: () => host }),
  }, { lanes, commit: TOOL.commit });

  const [legacy] = readHostPlan(brief("")).lanes;
  assert.equal(legacy.apiTest, true);
  assert.equal(Object.hasOwn(legacy, "ciRuntime"), false);
  const [current] = readHostPlan(brief("export const HOST_CI_RUNTIME_PROTOCOL = 1;")).lanes;
  assert.equal(current.apiTest, false);
  assert.deepEqual(current.ciRuntime, lane.ciRuntime);
});

test("ISS-15038 only a setup lane receives the Claude cloud marker, so the repository bootstrap knows where it runs", (t) => {
  const f = makeHome("vibe-setup-marker-");
  t.after(f.cleanup);
  const checkout = path.join(f.root, "checkout"), work = path.join(f.root, "work");
  mkdirSync(checkout);
  mkdirSync(work);
  const seen = {};
  const run = (command, args, options) => { seen[args.at(-1)] = options.env.CLAUDE_CODE_REMOTE; return { exitCode: 0, stdoutTail: "", stderrTail: "" }; };
  const provider = installedProviders()[0].contract, recipes = provider.data.recipes;
  const contract = { ...provider, data: { ...provider.data, recipes: { ...recipes, cloudValidation: { ...recipes.cloudValidation, rootServices: [] } } } };
  const lanes = [{ name: "setup:repo-bootstrap", command: "pnpm --filter @scope/setup build", prerequisite: true },
    { name: "api", command: API_COMMAND, apiTest: true }, { name: "unit", command: "pnpm --filter app test" }];
  for (const remote of ["true", undefined]) {
    runCloudHostPlan({ checkout, directory: work, contract, lanes, uid: 1000, gid: 1000, run, provision: () => {},
      environment: { PATH: process.env.PATH, ...(remote ? { CLAUDE_CODE_REMOTE: remote } : {}) } });
    assert.deepEqual(seen, { build: remote, test: undefined }, `with the marker ${remote}`);
  }
});

test("an API test lane's real process sees blank AWS settings and no inherited credential", t => {
  const f = makeHome("vibe-actor-api-env-");
  t.after(f.cleanup);
  const checkout = path.join(f.root,"checkout"), directory = path.join(f.root,"work");
  chmodSync(f.root,0o711);
  mkdirSync(directory,{mode:0o711});
  const files = {"apps/api/.env.test":STALE_FIXTURE,
    "verify.cjs":"const aws=Object.keys(process.env).filter(k=>k.startsWith('AWS_')).sort().join(',');process.exitCode=aws==='AWS_EXECUTION_ENV,AWS_REGION'&&process.env.AWS_REGION===''&&process.env.AWS_EXECUTION_ENV===''?0:1"};
  makeCheckout({...f,checkout,files});
  // The lane needs no database: as root the runner would otherwise start the provider's real declared services.
  const provider = installedProviders()[0].contract, recipes = provider.data.recipes;
  const contract = {...provider,data:{...provider.data,recipes:{...recipes,cloudValidation:{...recipes.cloudValidation,rootServices:[]}}}};
  const [result] = runCloudHostPlan({checkout,directory,contract,lanes:[{name:"api",command:"node verify.cjs",apiTest:true}],
    environment:{...process.env,AWS_ACCESS_KEY_ID:"AKIAHOSTKEY000000000",AWS_SECRET_ACCESS_KEY:"host-secret"}});
  assert.equal(result.exitCode,0,result.diagnosis);
  assert.equal(result.runtime.uid,process.getuid() || 65534);
});

test("both control filters and the pkgs-a group consume the measured namespace capability", ()=>{
  for(const [name,command] of [["control","pnpm -F @repo/control test"],["control","pnpm --filter @repo/control test"],["pkgs-a","pnpm test"]]){
    const lane = name === "pkgs-a" ? {name, workflow:{}, command:JSON.stringify({workflow:{}, job:{steps:[{run:command}]}})} : {name,command};
    const lanes=describeCloudLanes([lane]);
    assert.ok(lanes[0].prerequisites.capabilities.includes("controlNamespace"));
    assert.ok(lanes[0].prerequisites.capabilities.includes("controlPortPairs"));
    const instructions=cloudHostInstruction({tool:TOOL,affected:lanes.map(l=>({name:l.name,...l.prerequisites}))},{lanes,commit:TOOL.commit});
    assert.equal(readHostPlan(instructions).lanes[0].isolateControlPorts, true);
  }
});

test("direct labels never change requirements and equivalent package commands share admission",()=>{
  const describe=(name,command)=>describeCloudLanes([{name,command}])[0].prerequisites;
  assert.deepEqual(describe("desktop-version","node --version"),describe("version","node --version"));
  assert.deepEqual(describe("docker-desktop","pnpm docker:ensure"),describe("docker","pnpm docker:ensure"));
  assert.deepEqual(describe("app","pnpm -F @repo/app test"),describe("app","pnpm --filter @repo/app test"));
  assert.deepEqual(describe("api",'pnpm --filter api "test"'),describe("api","pnpm --filter api test"));
});

/** A finished cloud validation saved in its receipt, so validateCommit replays `validationReport` with no provider I/O. */
async function savedValidation(t,validationReport){
  const {createHash}=await import("node:crypto");
  const {recordEnvironmentPin}=await import("./cloud-routines.mjs");
  const {validationReceiptName}=await import("./cloud-receipts.mjs");
  const f=makeHome("vibe-replay-expiry-");t.after(f.cleanup);
  const worktree=path.join(f.root,"checkout"),repository="closedloop-ai/claude-plugins";
  makeCheckout({...f,checkout:worktree,remoteUrl:"https://github.com/"+repository+".git"});
  const commit=git(worktree,["rev-parse","HEAD"],f.home);
  const request={worktree,commit,branch:"proof",model:"claude-sonnet-5-5",provider:"claude",repository,claudeEnvironment:ENV,lanes:LANES,runtimeTool:TOOL};
  const digest=createHash("sha256").update(JSON.stringify(request)).digest("hex");
  const receipt=path.join(worktree,".git",validationReceiptName(commit,digest));
  await recordEnvironmentPin({home:f.home,...PIN});
  writeFileSync(receipt,JSON.stringify({requestDigest:digest,...PIN,environment:{id:ENV},taskId:"saved",runId:"saved",status:"completed",validationReport}));
  return {request,clients:{home:f.home,currentAccount:()=>PIN.accountUuid,remote:()=>assert.fail("no provider I/O for completed run")}};
}

test("ISS-14874 AC-6 each lane in a cloud validation result says it ran in the Claude cloud",async t=>{
  const {request,clients}=await savedValidation(t,{passed:true,lanes:[{name:"api",exitCode:0},{name:"web",exitCode:1,diagnosis:"failed"}]});
  const result=await validateCommit(request,clients);
  assert.deepEqual(result.lanes,[{name:"api",exitCode:0,ranOn:"claude-cloud"},{name:"web",exitCode:1,diagnosis:"failed",ranOn:"claude-cloud"}]);
  const bare=await savedValidation(t,{passed:true});
  assert.equal((await validateCommit(bare.request,bare.clients)).lanes,undefined,"a report with no lanes gains none");
});

test("finished owned validation is replayable after capability proof expiry",async t=>{
  const {request,clients}=await savedValidation(t,{passed:true});
  assert.equal((await validateCommit(request,clients)).taskId,"saved");
  await assert.rejects(validateCommit(request,{...clients,currentAccount:()=>"other"}),/account/i);
});

test("package capability selection follows the operation and resolved package",()=>{
  const read=file=>file==="packages/control/package.json"?'{"name":"@repo/control"}':null;
  const caps=command=>describeCloudLanes([{name:"fixture",command}],{read})[0].prerequisites.capabilities;
  assert.deepEqual(caps("pnpm --dir packages/control test"),caps("pnpm --filter @repo/control test"));
  assert.ok(!caps("pnpm --filter desktop run typecheck").includes("chromium"));
  assert.deepEqual(caps("node --check apps/desktop/scripts/run-typecheck-passes.mjs"),[]);
  assert.ok(caps("pnpm --filter desktop test:renderer").includes("chromium"));
});

test("mixed Turbo tasks keep all prerequisites and committed typecheck aliases use typecheck policy",()=>{
  const read=file=>file==="package.json"?JSON.stringify({scripts:{"desktop:typecheck":"pnpm turbo typecheck --filter=desktop"}}):null;
  const caps=command=>describeCloudLanes([{name:"fixture",command}],{read})[0].prerequisites.capabilities;
  assert.deepEqual(caps("pnpm desktop:typecheck"),caps("pnpm turbo typecheck --filter=desktop"));
  const mixed=caps("pnpm turbo run typecheck test --filter=@repo/control");
  for(const capability of caps("pnpm turbo run test --filter=@repo/control")) assert.ok(mixed.includes(capability),capability);
});

test("ISS-15850 an unpinned capability probe warns, records, and saves a separate run without granting a proof", async t => {
  const { executeCloudValidation, boundProbeReceipt } = await import("./cloud-validation-environment.mjs");
  const { CLOUD_CAPABILITIES_COMMAND } = await import("./cloud-check-command.mjs");
  const f = makeHome("cloud-unpinned-probe-");
  t.after(f.cleanup);
  const { checkout: worktree } = makeCheckout({ ...f, checkout: path.join(f.root, "checkout") });
  const alerts = [];
  const file = path.join(f.root, "receipt.json");
  const env = { id: ENV };
  const lanes = [{ name: "cloud-capabilities", capabilityProbe: true, command: CLOUD_CAPABILITIES_COMMAND }];
  let started = 0;
  const result = await executeCloudValidation({ file, digest: "fixture-probe", request: { commit: TOOL.commit, worktree },
    env, lanes, laneKeys: ["capability"], home: f.home, ledger: () => ({}), timeoutMs: 5000,
    alert: line => alerts.push(line), start: async () => {
      started++;
      return { sessionId: "fixture-probe-session", status: "running", environment: env };
    }, poll: async row => ({ ...row, status: "completed" }), mark: () => {},
    parse: () => ({ lanes: [{ name: "cloud-capabilities", exitCode: 0 }], passed: true }), onReport: () => {},
  });
  assert.equal(started, 1);
  assert.equal(result.passed, true);
  assert.match(alerts.join("\n"), /Warning \[CLOUD_PROBE_UNPINNED\]/);
  assert.equal(advisoryRecords(worktree).at(-1).code, "CLOUD_PROBE_UNPINNED");
  const selected = boundProbeReceipt(file, lanes, {}, env);
  assert.notEqual(selected, boundProbeReceipt(file, lanes, { environmentPin: PIN, runs: [] }, env));
  assert.equal(JSON.parse(readFileSync(selected, "utf8")).accountUuid, undefined);
});

test("ISS-15850 exact validation receipt digest and live account identity still protect replay", async t => {
  const { executeCloudValidation } = await import("./cloud-validation-environment.mjs");
  const f = makeHome("cloud-receipt-identity-");
  t.after(f.cleanup);
  const file = path.join(f.root, "receipt.json");
  const env = { id: ENV };
  const args = { file, digest: "right-request", request: { commit: TOOL.commit }, env,
    lanes: [{ name: "lint", command: "node --version" }], laneKeys: ["lint"], home: f.home, timeoutMs: 5000,
    start: () => assert.fail("must never launch on identity mismatch") };
  writeFileSync(file, JSON.stringify({ requestDigest: "different-request" }));
  await assert.rejects(executeCloudValidation({ ...args, ledger: () => ({}) }), /receipt request digest differs/);
  let reads = 0;
  await assert.rejects(executeCloudValidation({ ...args, ledger: () => reads++ ? { environmentPin: PIN } : {} }),
    /identity changed from unpinned to pinned/);
  reads = 0;
  await assert.rejects(executeCloudValidation({ ...args, currentAccount: () => PIN, ledger: () => ({
    environmentPin: !reads++ ? PIN : { ...PIN, accountUuid: "b0b01111-1111-4111-a111-111111111111" },
  }) }), /account, organization or environment identity changed/);
});

test("ISS-16226 AC-59 AC-60 a refused repository bootstrap starts no run and names the command and the setting to change", async (t) => {
  const f = makeHome("cloud-bootstrap-argv-");
  t.after(f.cleanup);
  const worktree = path.join(f.root, "checkout");
  const repository = "closedloop-ai/claude-plugins";
  const bootstrap = installedProviders()[0].contract.data.recipes.bootstrap.command;
  makeCheckout({ ...f, checkout: worktree, remoteUrl: `https://github.com/${repository}.git`, files: {
    "pnpm-workspace.yaml": 'packages: ["packages/*"]\n',
    ".closedloop-ai/vibe-recipes.json": JSON.stringify({ schema: 1, provider: installedProviders()[0].contract.name }),
    [bootstrap.replace(/^\.\//, "")]: "#!/bin/sh\nexit 0\n",
  } });
  const request = { worktree, commit: git(worktree, ["rev-parse", "HEAD"], f.home), branch: "proof",
    provider: "claude", model: "fixture-model", repository, claudeEnvironment: ENV,
    lanes: [{ name: "unit", command: "node --test unit.test.mjs" }] };
  const messages = [];
  const lanes = validationLanes(request).lanes;
  assert.equal(lanes[0].name, "setup:repo-bootstrap");
  const managed = admitCloudEnvironment(lanes, { home: f.home, tool: TOOL });
  assert.equal(managed.tool.commit, TOOL.commit);
  assert.deepEqual(cloudHostArgvAdvisories(lanes, { managed: true, bootstrap }), []);
  const instructions = cloudHostInstruction(managed, { lanes, commit: request.commit });
  assert.match(instructions, /provider\.json/);
  assert.ok(instructions.includes(JSON.stringify(bootstrap)));
  const warning = cloudHostArgvAdvisories(lanes)[0];
  assert.match(warning.found, /setup:repo-bootstrap rejected word .* entry point must be on the runner's allowlist/);
  assert.ok(warning.found.includes(bootstrap));
  assert.match(warning.suggest, /managed runner/);
  const refused = await validateCommit(request, { home: f.home, executor: NO_EXECUTOR, stderr: line => messages.push(line),
    remote: action => assert.fail(`a refused setup lane must not reach the provider (${action})`) });
  assert.equal(refused.passed, false);
  assert.ok(refused.firstError.startsWith(`No cloud run started: the runner refuses the setup command ${bootstrap}`), refused.firstError);
  assert.match(refused.firstError, /set runtimeTool\.commit and runtimeTool\.ref/);
  assert.match(refused.firstError, /Approve cloud lanes [a-f0-9]{40} \[setup:repo-bootstrap\]: <reason>/);
  assert.deepEqual(refused.lanes.map(({ name, exitCode }) => [name, exitCode]), [["unit", null]]);
  assert.ok(messages.some(line => line.includes(warning.found) && line.includes(warning.suggest)));
  const ledger = readLedger(f.home);
  assert.deepEqual([ledger.runs, ledger.pool, ledger.launchClaims, ledger.intents], [[], [], [], []]);

  // The operator's recorded reply still launches it as written.
  const launched = remote => validateCommit(request, { home: f.home, executor: NO_EXECUTOR, stderr() {}, remote,
    verifyReply: (program, text, notBefore, scope) => recordedOperatorReply(program, text, notBefore, { ...scope, home: f.home }) });
  fixtureGateOverride(t, worktree, "cloud lanes", "start it anyway", { home: f.home, prefix: `Approve cloud lanes ${request.commit} [setup:repo-bootstrap]:` });
  const actions = [];
  await assert.rejects(launched(action => { actions.push(action); return {}; }), /RemoteTrigger create returned no routine id/);
  assert.deepEqual(actions, ["create"]);
});

test("ISS-16226 AC-59 a setup lane that an older pinned runner accepts still launches", async (t) => {
  const f = makeHome("cloud-bootstrap-older-");
  t.after(f.cleanup);
  const worktree = path.join(f.root, "checkout");
  const repository = "closedloop-ai/claude-plugins";
  const bootstrap = installedProviders()[0].contract.data.recipes.bootstrap.command;
  makeCheckout({ ...f, checkout: worktree, remoteUrl: `https://github.com/${repository}.git`, files: {
    "pnpm-workspace.yaml": 'packages: ["packages/*"]\n',
    ".closedloop-ai/vibe-recipes.json": JSON.stringify({ schema: 1, provider: installedProviders()[0].contract.name }),
    [bootstrap.replace(/^\.\//, "")]: "#!/bin/sh\nexit 0\n",
  } });
  const request = { worktree, commit: git(worktree, ["rev-parse", "HEAD"], f.home), branch: "proof", runtimeTool: TOOL,
    provider: "claude", model: "fixture-model", repository, claudeEnvironment: ENV,
    lanes: [{ name: "unit", command: "node --test unit.test.mjs" }] };
  // A runner that takes one lane per run also takes its setup lane, so nothing is split.
  for (const missing of ["HOST_COMMA_ARGV_PROTOCOL", "HOST_BATCH_PROTOCOL"]) {
    const current = readFileSync(new URL("./cloud-validation-host.mjs", import.meta.url), "utf8");
    const older = current.replace(`export const ${missing} = 1;\n`, "");
    assert.notEqual(older, current);
    const actions = [];
    await assert.rejects(validateCommit(request, { home: f.home, executor: NO_EXECUTOR, stderr() {},
      remote(action) { actions.push(action); return {}; },
      toolInspector: (_worktree, _tool, inspect) => inspect(file => {
        if (file.endsWith("/cloud-validation-host.mjs")) return older;
        if (file.endsWith("/provider/provider.json")) return JSON.stringify({ data: { recipes: { bootstrap: { command: bootstrap } } } });
        return readFileSync(new URL(path.basename(file), import.meta.url), "utf8");
      }) }), /RemoteTrigger create returned no routine id/);
    assert.deepEqual(actions, ["create"], missing);
  }
});

test("Desktop mutation admission refuses an environment without a pinned display measurement", async (t) => {
  const { admitCloudEnvironment } = await import("./cloud-validation-environment.mjs");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = mkdtempSync(join(tmpdir(), "display-proof-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const lane = { name: "desktop-proof", command: "fixture", desktopMutation: true, cloudE2E: "fixture",
    prerequisites: { capabilities: ["display"], packages: [], env: null } };
  assert.throws(() => admitCloudEnvironment([lane], { home, environmentId: "env_fixture" }),
    /Desktop mutation lane desktop-proof needs the displayless Electron capability/);
});

test("direct lane refusals distinguish the name, command length and undocumented entry point", async () => {
  const { directValidationLanes } = await import("./cloud-check-command.mjs");
  const resolve = lane => directValidationLanes({ lanes: [lane] }, {
    readCommitted() { throw new Error("not tracked"); }, currentHead() { return "a".repeat(40); },
  });
  assert.throws(() => resolve({ name: "Wrong Name", command: "node --version" }), /Invalid validation lane name "Wrong Name"/);
  assert.throws(() => resolve({ name: "check", command: "x".repeat(1001) }), /1001 characters.*limit is 1000/);
  assert.throws(() => resolve({ name: "check", command: "unlisted check" }), /not a documented check entry point.*unlisted check/);
});

test("title-filtered web validation names the declared setup test and keeps spec selection available", async () => {
  const { webContainerArgv } = await import("./cloud-validation-container.mjs");
  const recipe = { webSetupTest: { title: "seed the shelf", file: "e2e/shelf.setup.ts" } };
  const read = () => JSON.stringify({ scripts: { "e2e:containerized": "./run.sh" } });
  assert.throws(() => webContainerArgv("pnpm e2e:containerized -- --grep draft", read, recipe), /seed the shelf.*e2e\/shelf\.setup\.ts/);
  assert.deepEqual(webContainerArgv("pnpm e2e:containerized -- shelf.spec.ts", read, recipe),
    ["pnpm", "e2e:containerized", "--", "shelf.spec.ts"]);
});

test("multiple Desktop workflows are refused before dispatch and one keeps its own budget", async () => {
  const { checkDesktopLaneBudget } = await import("./cloud-check-command.mjs");
  const desktop = { name: "shelf", command: "fixture shell", cloudE2E: "displayless workflow" };
  assert.doesNotThrow(() => checkDesktopLaneBudget([desktop]));
  assert.throws(() => checkDesktopLaneBudget([desktop, { ...desktop, name: "drawer" }]),
    /Desktop lanes shelf, drawer .*each lane in its own request/);
});
