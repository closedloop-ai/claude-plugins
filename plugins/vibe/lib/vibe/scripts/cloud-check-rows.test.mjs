import assert from "node:assert/strict";
import test from "node:test";
import { checkCloudSetup, cloudSetupScript } from "./cloud-environment.mjs";
// The ClosedLoop build, whose recipe names its own setup script.
import { checkCloudSetup as providerCheckSetup, cloudSetupScript as providerSetup } from "../../../../vibe-closedloop/lib/vibe/scripts/cloud-environment.mjs";
import { remoteTrigger } from "./cloud-worker.mjs";
import { confirmCloudEnvironment } from "./cloud-validation-environment.mjs";
import { makeHome } from "../../../../vibe/skills/vibe/scripts/test-fixtures.mjs";

const PIN = { accountUuid: "a0a01111-1111-4111-a111-111111111111", organizationUuid: "b0b01111-1111-4111-a111-111111111111", environmentId: "env_Fixture" };
const TOOL = { commit: "a".repeat(40), ref: "refs/heads/proof" };
const STALE = 9 * 60 * 60_000;
const FRESH_RUN = /needs a fresh capability run before capability lanes/;
const owning = () => ({ data: [{ id: "standing", job_config: { ccr: { environment_id: PIN.environmentId } } }] });
const row = (result, name) => result.checks.find((entry) => entry.check === name);

function proofFixture(t, check, setup) {
  const f = makeHome("vibe-cloud-rows-");
  t.after(f.cleanup);
  const allTrue = { workspace: true, nonRoot: true, ports: true, chromium: true, gitUtc: true, ...Object.fromEntries(setup.checks.map((key) => [key, true])) };
  const record = (flags, at = Date.now()) => confirmCloudEnvironment({ home: f.home, pin: PIN, environmentId: PIN.environmentId,
    tool: TOOL, sessionId: "session-fixture", completed: true, now: at, outcome: { name: "cloud-capabilities", exitCode: 0,
      stdoutTail: "CLOUD_HOST_RUNTIME " + JSON.stringify({ commit: TOOL.commit, checks: flags }) } });
  const run = () => check({ claudeEnvironment: PIN.environmentId }, {
    home: f.home, account: { uuid: PIN.accountUuid, organizationUuid: PIN.organizationUuid }, environmentPin: PIN, remote: owning });
  return { allTrue, record, run };
}

for (const [edition, check, setupOf] of [["generic", checkCloudSetup, cloudSetupScript], ["provider", providerCheckSetup, providerSetup]]) {
  test(`ISS-15030 AC-1 AC-2 (${edition}) lane-tools fails only for a tool measured false or no proof, and prints this edition's script`, (t) => {
    const setup = setupOf();
    const { allTrue, record, run } = proofFixture(t, check, setup);

    const never = row(run(), "lane-tools");
    assert.equal(never.ok, false, "there was never a proof");
    assert.equal(never.setupScript, setup.text, "the advice prints the script cloudSetupScript returns for this edition");

    record(allTrue);
    const fresh = run();
    assert.equal(row(fresh, "lane-tools").ok, true, "a fresh all-true proof passes");
    assert.equal(row(fresh, "lane-tools").setupScript, undefined);

    record(allTrue, Date.now() - 32 * 60_000);
    assert.equal(row(run(), "lane-tools").ok, true, "a proof older than 30 minutes still passes");

    record(allTrue, Date.now() - STALE);
    const stale = run();
    const staleRow = row(stale, "lane-tools");
    assert.notEqual(staleRow.ok, false, "a stale proof that measured every tool true does not fail lane-tools");
    assert.equal(stale.ok, true);
    assert.match(staleRow.detail, FRESH_RUN);
    assert.equal(staleRow.setupScript, undefined, "no setup script to paste");
    assert.doesNotMatch(staleRow.detail, /paste|Setup script/i);

    const [first] = setup.checks;
    for (const at of [Date.now(), Date.now() - STALE]) {
      record({ ...allTrue, [first]: false }, at);
      const missing = row(run(), "lane-tools");
      assert.equal(missing.ok, false, "a tool measured false fails, fresh or stale");
      assert.equal(missing.setupScript, setup.text);
      assert.match(missing.detail, /Setup script/);
    }
  });
}

test("ISS-15030 AC-2 the generic edition's script differs from the provider's, so each edition's advice is its own", () => {
  assert.notEqual(cloudSetupScript().text, providerSetup().text);
  assert.match(providerSetup().file, /cloud-env-setup-closedloop\.md$/);
});

// The stream shape is inferred from the reported message ("RemoteTrigger get failed: result success"); no failing stream was captured.
test("ISS-15030 AC-4 the api row names the claude -p failure, never a bare \"result success\"", () => {
  for (const [status, isError] of [[1, true], [1, false], [0, true]]) {
    const failing = () => ({ status, stderr: "", stdout: [
      JSON.stringify({ type: "system", subtype: "init" }),
      JSON.stringify({ type: "result", subtype: "success", is_error: isError, result: "OAuth session expired and could not be refreshed. Please run /login." }),
    ].join("\n") });
    const remote = (action, payload) => remoteTrigger(action, payload, { run: failing });
    assert.throws(() => remote("get", { trigger_id: "standing" }), /OAuth session expired and could not be refreshed/);
    const api = row(checkCloudSetup({ claudeEnvironment: PIN.environmentId }, { remote, standing: { id: "standing" } }), "api");
    assert.equal(api.ok, false);
    assert.match(api.detail, /OAuth session expired and could not be refreshed/, `exit ${status}, is_error ${isError}`);
    assert.doesNotMatch(api.detail, /result success\b(?!:)/);
  }
});

test("ISS-15030 AC-5 environment-setup passes after a completed run in that environment", () => {
  const setupRow = (last) => row(checkCloudSetup({ claudeEnvironment: PIN.environmentId }, { standing: { id: "standing" },
    remote: () => ({ trigger: { id: "standing", job_config: { ccr: { environment_id: PIN.environmentId } }, last_run: last } }) }), "environment-setup");
  const done = setupRow({ status: "ROUTINE_RUN_STATUS_SUCCEEDED" });
  assert.equal(done.ok, true);
  assert.doesNotMatch(done.detail, /not exercised/);
  assert.equal(setupRow({ status: "ROUTINE_RUN_STATUS_RUNNING" }).ok, null, "a run still going proves nothing yet");
  assert.equal(setupRow({ status: "ROUTINE_RUN_STATUS_ARCHIVED", turn_count: 0 }).ok, false, "an archived run with no turn still fails");
});

test("ISS-15030 AC-6 one named row says the Chrome and extension account cannot be verified by a script and names the manual check", () => {
  for (const account of [{ uuid: PIN.accountUuid }, { error: Object.assign(new Error("CLOUD_ACCOUNT_UNVERIFIED: x"), { code: "CLOUD_ACCOUNT_UNVERIFIED" }) }, undefined]) {
    const result = checkCloudSetup({ claudeEnvironment: PIN.environmentId }, { remote: owning, account, environmentPin: PIN });
    const rows = result.checks.filter((entry) => entry.check === "chrome-account");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].ok, null, "unverified, never a pass");
    assert.match(rows[0].detail, /cannot verify/);
    assert.match(rows[0].detail, /Claude in Chrome extension/);
    assert.match(rows[0].detail, /claude auth status/);
    assert.match(rows[0].detail, /each machine that launches cloud workers/);
  }
});
