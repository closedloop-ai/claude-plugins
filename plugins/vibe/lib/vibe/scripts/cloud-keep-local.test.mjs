import { assertPolicyAdvisory, capturePolicyStderr } from "../../../skills/vibe/scripts/policy-refusal-guard-test-support.mjs";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { cloudPrProblem, importWitnessPath, retireUncreatedDispatch, saveReceipt } from "./cloud-worker.mjs";
import { git, makeCheckout, makeHome, runNode } from "../../../skills/vibe/scripts/test-fixtures.mjs";

const cli = new URL("../../../skills/vibe/scripts/vibe-sessions.mjs", import.meta.url).pathname;
const ticket = "ISS-401";
const source = `2026-12-08 (operator message: liaison item 14 ${ticket})`;
const quote = "keep this local";


test("a never-created dispatch can retire after identity checks even when the board ruling is missing", t => {
  const fixture = makeHome("cloud-keep-local-");
  t.after(fixture.cleanup);
  const checkout = path.join(fixture.home, "checkout");
  const remoteUrl = "https://github.com/example/project.git";
  const { origin } = makeCheckout({ ...fixture, checkout, remoteUrl });
  const session = runNode(cli, ["new", "--repo", checkout, "--slug", "keep-local", "--summary", "Local dispatch fixture",
    "--ticket", ticket, "--operator-id", "operator", "--operator-email", "operator@example.test", "--operator-name", "Fixture Operator"], fixture.home);
  assert.equal(session.status, 0, session.json.error);
  const { worktree } = session.json.session;
  git(worktree, ["config", `url.${origin}.insteadOf`, remoteUrl], fixture.home);
  const home = path.join(fixture.root, "fleet");
  const program = path.join(home, "programs", "test");
  mkdirSync(program, { recursive: true });
  const previous = process.env.FLEET_HOME;
  process.env.FLEET_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.FLEET_HOME;
    else process.env.FLEET_HOME = previous;
  });
  const stderr = capturePolicyStderr(t);
  const unverifiedReadiness = () => {
    const advisories = [];
    assert.equal(cloudPrProblem(worktree, { advisories }), null);
    assert.deepEqual(advisories.map(({ code }) => code), ["CLOUD_IMPORT_UNVERIFIED"]);
    assertPolicyAdvisory(stderr(), "CLOUD_IMPORT_UNVERIFIED", /has no imported source witness/, /import the matching cloud task/);
  };
  const decision = { placement: "cloud", keepLocal: { reason: quote, source } };
  const board = (placements = {}, owned = worktree) => writeFileSync(path.join(program, "board.json"), JSON.stringify({ writers: { writer: { worktree: owned } }, placements }));
  const rulings = text => writeFileSync(path.join(program, "rulings.md"), text);
  const receipt = { provider: "claude", status: "abandoned", routineId: "trig_fixture", resultBranch: "cloud/fixture",
    taskId: "cse_fixture", runId: "cse_fixture", sessionId: "cse_fixture", startedAt: "2020-01-01T00:00:00.000Z" };
  saveReceipt(worktree, ticket, receipt);
  board({ [ticket]: decision });
  rulings(`- Ruling ${source}: "${quote}"\n`);
  unverifiedReadiness();
  const request = { worktree, ticket };
  const missing = action => {
    if (action === "list_runs") return { data: [] };
    assert.equal(action, "get_run_log");
    throw Object.assign(new Error("Session not found"), { httpStatus: 404 });
  };
  assert.throws(() => retireUncreatedDispatch(request, { confirm: true, remote: () => ({ data: [{ id: "run_actual", session_id: receipt.sessionId }] }) }), /provider lists this dispatch/);
  assert.throws(() => retireUncreatedDispatch(request, { confirm: true, remote: missing, now: () => Date.parse(receipt.startedAt) + 1000 }), /dispatch window/);
  assert.throws(() => retireUncreatedDispatch(request, { confirm: true, remote: () => ({ data: [] }) }), /still recognizes this cloud session/);
  git(origin, ["update-ref", "refs/heads/cloud/fixture", "HEAD"], fixture.home);
  assert.throws(() => retireUncreatedDispatch(request, { confirm: true, remote: missing }), /cloud result branch exists/);
  git(origin, ["update-ref", "-d", "refs/heads/cloud/fixture"], fixture.home);
  assert.equal(retireUncreatedDispatch(request, { remote: missing }).confirmRequired, true);
  unverifiedReadiness();
  rulings(`- Ruling 2026-12-08 (orchestrator): "${quote}"\n`);
  const retired = retireUncreatedDispatch(request, { confirm: true, remote: missing });
  assert.ok(retired.uncreatedVerifiedAt);
  assertPolicyAdvisory(stderr(), "CLOUD_KEEP_LOCAL_UNRECORDED", /no keep-local ruling on its board/, /check the provider and exact result branch/);
  assert.equal(cloudPrProblem(worktree), null);

  for (const changed of [{ status: "completed" }, { logFetched: true }, { errorCode: undefined }, { provider: "codex" }]) {
    saveReceipt(worktree, ticket, { ...retired, ...changed });
    unverifiedReadiness();
  }
  saveReceipt(worktree, ticket, retired);
  board({ [ticket]: { ...decision, imported: { taskId: receipt.taskId } } });
  assert.equal(cloudPrProblem(worktree), null);
  board({ [ticket]: decision }, checkout);
  assert.equal(cloudPrProblem(worktree), null);
  board({ [ticket]: decision });
  rulings(`- Ruling 2026-12-08 (orchestrator): "${quote}"\n`);
  assert.equal(cloudPrProblem(worktree), null);
  rulings(`- Ruling ${source}: "${quote}"\n`);
  writeFileSync(importWitnessPath(worktree), JSON.stringify({ taskId: receipt.taskId }));
  assert.match(cloudPrProblem(worktree), /does not match/);
});
