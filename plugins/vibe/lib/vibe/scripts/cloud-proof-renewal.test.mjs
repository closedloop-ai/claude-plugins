import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { git, makeCheckout, makeHome } from "../../../skills/vibe/scripts/test-fixtures.mjs";
import { renewToolProof, toolCheckout } from "./cloud-proof-renewal.mjs";
import { NO_EXECUTOR, recordEnvironmentPin } from "./cloud-routines.mjs";
import { toolingRoot } from "./cloud-validation-recipes.mjs";
import { admitCloudEnvironment, confirmCloudEnvironment, lastSetupMeasurement, recordCloudRepository, requireCloudRepository, TOOL_REPO, toolProofLock } from "./cloud-validation-environment.mjs";
import { git as workerGit, validateCommit, validationLanes } from "./cloud-worker.mjs";

const HOUR = 60 * 60_000;
const account = { accountUuid: "12345678-1234-4234-8234-123456789012", organizationUuid: "87654321-4321-4321-8321-210987654321" };
const environmentId = "env_01RenewalFixture";
const pin = { ...account, environmentId };
const tool = { commit: "a".repeat(40), ref: "refs/heads/main" };

function measure(home, { at = Date.now(), measured = tool, workspace = true } = {}) {
  confirmCloudEnvironment({ home, pin, environmentId, tool: measured, sessionId: "tool-measurement", completed: true, now: at,
    outcome: { name: "cloud-capabilities", exitCode: 0, stdoutTail: "CLOUD_HOST_RUNTIME " + JSON.stringify({ commit: measured.commit,
      checks: { workspace, nonRoot: true, ports: true, chromium: true, gitUtc: true } }) } });
}

function homeFor(t) {
  const f = makeHome("cloud-proof-renewal-");
  t.after(f.cleanup);
  return f;
}

test("ISS-16226 criterion 34: a proof refusal names its case, the expiry time and the command that fixes it", t => {
  const { home } = homeFor(t);
  const now = Date.now();
  const repository = "example/toolbox";
  const refusal = options => {
    try { requireCloudRepository(repository, { home, pin, env: { id: environmentId }, account: pin, tool, now, ...options }); }
    catch (error) { assert.equal(error.code, "CLOUD_GIT_ACCESS_UNAVAILABLE"); return error.message; }
    return null;
  };
  const probe = /cloud-worker\.mjs validate --request cloud-capabilities-request\.json/;
  assert.match(refusal(), /there is no capability proof for tooling commit a{40} from refs\/heads\/main/);
  assert.match(refusal(), probe);

  const at = now - 9 * HOUR;
  measure(home, { at });
  const expiry = new Date(at + 8 * HOUR).toLocaleString("en-US", { year: "numeric", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short" });
  assert.ok(refusal().includes(`from refs/heads/main expired at ${expiry}.`), refusal());
  assert.match(refusal(), probe);
  assert.equal(refusal({ now: at + 8 * HOUR }), null, "the 8 hour limit is unchanged");
  assert.match(refusal({ now: at + 8 * HOUR + 1 }), /expired at/);

  for (const other of [{ ...tool, commit: "c".repeat(40) }, { ...tool, ref: "refs/heads/other" }]) {
    const message = refusal({ tool: other });
    assert.ok(message.includes(`is for commit ${tool.commit} from ${tool.ref}, not for commit ${other.commit} from ${other.ref}`), message);
    assert.match(message, probe);
    assert.doesNotMatch(message, /expired/);
  }
  assert.match(refusal({ tool: undefined }), /no validation of that repository is recorded there.*cloud-worker\.mjs validate --request <request for example\/toolbox>/);
  recordCloudRepository({ home, pin, account: pin },
    { repository, provenance: { remote: "true", commit: tool.commit, gitTree: "b".repeat(40) } },
    { ...pin, environment: { id: environmentId }, commit: tool.commit, sessionId: "checkout", status: "completed", startedAt: new Date(at).toISOString() });
  assert.ok(refusal({ tool: undefined }).includes(`its last recorded validation expired at ${expiry}`));
});

test("ISS-16226 criterion 34: a Desktop mutation refusal names its case and the command that fixes it", t => {
  const { home } = homeFor(t);
  const lane = { name: "desktop-proof", command: "pnpm test:e2e", cloudE2E: "suite", desktopMutation: true };
  const refused = reason => assert.throws(() => admitCloudEnvironment([lane], { home, environmentId, pin, currentAccount: pin.accountUuid, tool }),
    error => reason.test(error.message) && /cloud-worker\.mjs validate --request cloud-capabilities-request\.json/.test(error.message));
  refused(/no current display proof/);
  measure(home, { measured: { ...tool, commit: "c".repeat(40) } });
  refused(/proof is for different tooling/);
  measure(home, { at: Date.now() - 9 * HOUR });
  refused(/capability proof expired at \w+ \d+, \d{4}/);
});

const proofFolder = home => path.join(home, ".codex", "vibe", "cloud", "runtime-proof");
const other = { commit: "c".repeat(40), ref: "refs/heads/proof/tooling" };
const access = (home, wanted, now = Date.now()) => {
  try { requireCloudRepository("example/toolbox", { home, pin, env: { id: environmentId }, account: pin, tool: wanted, now }); return null; }
  catch (error) { return error.message; }
};
/** The one file an older vibe reads and writes. */
const olderVibeFile = home => path.join(proofFolder(home), readdirSync(proofFolder(home)).find(name => /^[a-f0-9]{64}\.json$/.test(name)));

test("ISS-16226 AC-81: a proof for another tooling commit or ref leaves a current proof in place", t => {
  const { home } = homeFor(t);
  const now = Date.now();
  measure(home, { at: now - 2 * HOUR });
  measure(home, { at: now - HOUR, measured: other });
  measure(home, { at: now, measured: { ...tool, ref: "refs/heads/release" } });
  for (const kept of [tool, other, { ...tool, ref: "refs/heads/release" }]) assert.equal(access(home, kept), null, kept.ref);
  // Lookup stays exact, and each proof keeps its own 8 hours.
  assert.match(access(home, { ...other, ref: tool.ref }), /not for commit c{40} from refs\/heads\/main/);
  assert.match(access(home, tool, now + 6 * HOUR + 1), /expired at/);
  assert.equal(access(home, other, now + 6 * HOUR + 1), null);
  const lane = { name: "desktop-proof", command: "pnpm test:e2e", cloudE2E: "suite", desktopMutation: true };
  assert.throws(() => admitCloudEnvironment([lane], { home, environmentId, pin, currentAccount: pin.accountUuid, tool }), /: display\./,
    "the lane check reads this commit's own measurement");
  assert.equal(lastSetupMeasurement(home, pin, pin.accountUuid, environmentId).at, now, "the setup check reads the newest one");
  assert.notEqual(toolProofLock(home, pin, tool), toolProofLock(home, pin, other), "a renewal does not wait for another commit's");
});

test("ISS-16226 AC-83: proofs move between an older vibe and this one, and old files are removed", t => {
  const { home } = homeFor(t);
  const now = Date.now();
  const files = () => readdirSync(proofFolder(home)).filter(name => name.endsWith(".json"));
  measure(home, { at: now - HOUR });
  // Leave only what an older vibe would have written.
  const older = olderVibeFile(home);
  const written = readFileSync(older, "utf8");
  for (const name of files()) rmSync(path.join(proofFolder(home), name));
  writeFileSync(older, written);
  assert.equal(access(home, tool), null, "an older vibe's proof is read");
  measure(home, { at: now, measured: other });
  assert.equal(access(home, tool), null, "and it survives the next measurement");
  assert.deepEqual(JSON.parse(readFileSync(older, "utf8")).tool, other, "an older vibe finds the newest proof in its own file");
  // It writes its own measurement over that file; both stay readable here.
  writeFileSync(older, JSON.stringify({ ...JSON.parse(written), at: now }));
  assert.equal(access(home, tool), null);
  assert.equal(access(home, other), null);

  const week = 7 * 24 * HOUR;
  const stale = { commit: "d".repeat(40), ref: "refs/heads/old" };
  measure(home, { at: now - week + HOUR, measured: stale });
  assert.match(access(home, stale), /expired at/, "an expired proof can still be renewed");
  const count = files().length;
  measure(home, { at: now - week - HOUR, measured: stale });
  assert.equal(files().length, count - 1);
  assert.match(access(home, stale), /not for commit d{40}/);
  assert.ok(existsSync(older));
  assert.equal(access(home, tool), null);
});

test("ISS-16226 AC-84: a proof that is current but unusable is refused with the command that measures again", t => {
  const { home } = homeFor(t);
  const again = /`node \S+cloud-worker\.mjs check --probe --request cloud-capabilities-request\.json`/;
  assert.doesNotMatch(access(home, tool), again);
  measure(home, { workspace: false });
  assert.match(access(home, tool), again);
  const lane = { name: "desktop-proof", command: "pnpm test:e2e", cloudE2E: "suite", desktopMutation: true };
  assert.throws(() => admitCloudEnvironment([lane], { home, environmentId, pin, currentAccount: pin.accountUuid, tool }), again);
});

async function mutationFixture(t) {
  const f = homeFor(t);
  const repository = "example/pottery";
  const { checkout: worktree } = makeCheckout({ ...f, checkout: path.join(f.root, "application"), remoteUrl: `https://github.com/${repository}.git` });
  const commit = git(worktree, ["rev-parse", "HEAD"], f.home);
  const tree = git(worktree, ["rev-parse", "HEAD^{tree}"], f.home);
  const command = "node --test widget.test.mjs";
  const request = { worktree, provider: "claude", model: "claude-sonnet-5-5", repository, branch: "main", commit, claudeEnvironment: environmentId,
    runtimeTool: tool, lanes: [{ name: "mutation", command, mutationProof: { binding: { sessionId: "proof-session", head: commit, tree }, case: { command } } }] };
  await recordEnvironmentPin({ home: f.home, ...pin });
  const calls = [], probes = [];
  const run = ({ fields = {}, probe = () => measure(f.home), now = Date.now } = {}) => validateCommit({ ...request, ...fields }, {
    home: f.home, currentAccount: () => account, executor: NO_EXECUTOR, stderr() {}, launchNotice() {}, now, proofCheckout: () => "/tooling-checkout",
    toolInspector: (_worktree, _tool, inspect) => inspect(file => readFileSync(new URL(file.endsWith("/provider/provider.json")
      ? "../../../../vibe-closedloop/provider/provider.json" : "./" + path.basename(file), import.meta.url), "utf8")),
    async validateProbe(probed, options) { probes.push({ request: probed, options }); return await probe() ?? { passed: true }; },
    remote(action) {
      calls.push(action);
      if (action === "create") return { trigger: { id: "trig_standing", mcp_connections: [] } };
      if (action === "update") return { trigger: { id: "trig_standing", mcp_connections: [] } };
      if (action === "run") throw Object.assign(new Error("recorded the fixture dispatch"), { httpStatus: 400 });
      return { data: [] };
    } });
  return { home: f.home, run, probes, calls };
}

test("ISS-16226 criterion 35: validate renews a proof that only expired, once, at the pinned tooling commit, and continues", async t => {
  const f = await mutationFixture(t);
  measure(f.home, { at: Date.now() - 9 * HOUR });
  const before = Date.now();
  await assert.rejects(f.run({ fields: { maxWallMs: 40 * 60_000 } }), /recorded the fixture dispatch/);
  assert.equal(f.probes.length, 1);
  const [{ request, options }] = f.probes;
  assert.deepEqual(request, { provider: "claude", repository: "closedloop-ai/claude-plugins", branch: "main", commit: tool.commit,
    model: "claude-sonnet-5-5", worktree: "/tooling-checkout", claudeEnvironment: environmentId, lanes: [{ name: "cloud-capabilities" }] });
  assert.ok(options.deadline >= before + 40 * 60_000 && options.deadline <= Date.now() + 40 * 60_000);
  assert.equal(options.launchDeadline, options.deadline);
  await assert.rejects(f.run(), /recorded the fixture dispatch/);
  assert.equal(f.probes.length, 1, "a current proof is not renewed");
});

test("ISS-16226 criterion 35: a failed renewal refuses with its own error, and its time counts against the request", async t => {
  const f = await mutationFixture(t);
  measure(f.home, { at: Date.now() - 9 * HOUR });
  await assert.rejects(f.run({ probe() { throw new Error("provider answered HTTP 503"); } }), /^Error: provider answered HTTP 503$/);
  await assert.rejects(f.run({ probe: () => ({ passed: false, lanes: [] }) }), /the capability proof renewal did not pass/);
  let skew = 0;
  await assert.rejects(f.run({ fields: { maxWallMs: 30 * 60_000 }, now: () => Date.now() + skew,
    probe() { measure(f.home); skew = 31 * 60_000; } }), /CLOUD_VALIDATION_LAUNCH_DEADLINE/);
  assert.equal(f.probes.length, 3);
  assert.ok(!f.calls.includes("run"));
});

test("ISS-16226 criterion 36: nothing runs on a proof that stays expired or belongs to other tooling", async t => {
  const f = await mutationFixture(t);
  const refused = message => ({ code: "CLOUD_GIT_ACCESS_UNAVAILABLE", message });
  measure(f.home, { at: Date.now() - 9 * HOUR });
  await assert.rejects(f.run({ probe() {} }), refused(/expired at/));
  assert.equal(f.probes.length, 1);
  const elsewhere = await mutationFixture(t);
  measure(elsewhere.home, { measured: { ...tool, commit: "c".repeat(40) }, at: Date.now() - 9 * HOUR });
  await assert.rejects(elsewhere.run(), refused(/is for commit c{40}/));
  assert.equal(elsewhere.probes.length, 0);
  measure(f.home, { workspace: false });
  await assert.rejects(f.run(), refused(/could not use its workspace/));
  assert.equal(f.probes.length, 1, "only expiry is renewed");
  assert.ok(!f.calls.some(action => ["create", "update", "run"].includes(action)));
});

test("ISS-16226 criterion 35: two callers at the same moment launch one renewal", async t => {
  const { home } = homeFor(t);
  let expired = true, launches = 0;
  const caller = () => renewToolProof({ lock: path.join(home, "proof.renewal.lock"), tool, environmentId, model: "claude-sonnet-5-5",
    deadline: Date.now() + 60_000, now: Date.now, expired: () => expired, checkout: () => "/tooling-checkout",
    async validate() { launches += 1; await new Promise(resolve => setTimeout(resolve, 20)); expired = false; } });
  await Promise.all([caller(), caller()]);
  assert.equal(launches, 1);
});

test("ISS-16226 criterion 35: the renewal checkout holds the tooling commit the probe accepts", t => {
  const f = homeFor(t);
  const files = Object.fromEntries(["cloud-capability-probe.mjs", "cloud-capability-electron.cjs"]
    .map(name => [`${toolingRoot}/lib/vibe/scripts/${name}`, "fixture\n"]));
  const { checkout, origin } = makeCheckout({ ...f, checkout: path.join(f.root, "tooling"), remoteUrl: TOOL_REPO, files });
  const commit = git(checkout, ["rev-parse", "HEAD"], f.home);
  const fetches = [];
  const runGit = (directory, args) => {
    if (args[0] === "fetch") fetches.push(args.at(-1));
    return workerGit(directory, ["-c", `url.${origin}.insteadOf=${TOOL_REPO}`, ...args]);
  };
  const pinned = { commit, ref: "refs/heads/main" };
  const worktree = toolCheckout(f.home, pinned, runGit);
  assert.equal(toolCheckout(f.home, pinned, runGit), worktree);
  assert.deepEqual(fetches, ["refs/heads/main"]);
  const { lanes } = validationLanes({ worktree, repository: "closedloop-ai/claude-plugins", branch: "main", commit, lanes: [{ name: "cloud-capabilities" }] });
  assert.equal(lanes[0].capabilityProbe, true);
});
