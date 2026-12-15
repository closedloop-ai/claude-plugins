import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { incidentAlerts, incidentCommand, requireWorkerStop, verifyContainment } from "./incident.mjs";
import { hotfixPreflight, revertPreflight } from "./incident-preflight.mjs";

function fixture(t) {
  const program = mkdtempSync(path.join(tmpdir(), "vibe-incident-"));
  t.after(() => rmSync(program, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", program, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git("init", "-qb", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "fixture");
  const commit = (name, content) => {
    writeFileSync(path.join(program, name), content);
    git("add", "--", name);
    git("commit", "-qm", name);
    return git("rev-parse", "HEAD");
  };
  // The process-identity probe in the shared lock is sandboxed locally.
  let locks = Promise.resolve();
  const lock = async () => {
    const previous = locks;
    let release;
    locks = new Promise(resolve => { release = resolve; });
    await previous;
    return release;
  };
  const command = (args, options) => incidentCommand([program, ...args], { lock, ...options });
  return { program, git, commit, command, lock };
}

test("one incident ledger records timestamps and owner, deduplicates material facts, and tracks acknowledgements", async t => {
  const { program, command } = fixture(t);
  await command(["open", "outage", "--owner", "lead", "--ticket", "ISS-1"]);
  await assert.rejects(command(["open", "outage", "--owner", "other", "--ticket", "ISS-1"]), /already exists/);
  const note = ["observe", "outage", "--key", "lock-chain", "--confidence", "unconfirmed", "--material", "--text", "A lock chain may be growing."];
  const duplicates = await Promise.all([command(note), command(note)]);
  assert.equal(duplicates.filter(result => result.added).length, 1);
  assert.deepEqual(incidentAlerts(program), ["INCIDENT outage lock-chain [unconfirmed] A lock chain may be growing."]);
  const row = JSON.parse(readFileSync(path.join(program, "incidents.json"), "utf8")).outage;
  assert.equal(row.owner, "lead");
  assert.ok(Number.isFinite(Date.parse(row.observations["lock-chain"].at)));
  await command(["ack", "outage", "--key", "lock-chain", "--by", "lead"]);
  assert.deepEqual(incidentAlerts(program), []);
  await command(["observe", "outage", "--key", "pool-stalls", "--confidence", "observed", "--material", "--text", "Pool wait is increasing."]);
  assert.deepEqual(incidentAlerts(program), ["INCIDENT outage pool-stalls [observed] Pool wait is increasing."]);
});

test("worker interruption needs an exact operator reply for the turn; a relayed approval cannot stop it", async t => {
  const { program, command, lock } = fixture(t);
  await command(["open", "outage", "--owner", "lead", "--ticket", "ISS-1"]);
  const target = { worker: "writer", thread: "thread-1", turn: "turn-1", reason: "Stop during outage" };
  const stop = { program, incident: "outage", lock, ...target };
  await assert.rejects(requireWorkerStop(stop), /request-stop/);
  await command(["request-stop", "outage", "--worker", target.worker, "--thread", target.thread, "--turn", target.turn, "--reason", target.reason]);
  await assert.rejects(requireWorkerStop({ ...stop, verifyReply: () => null }), /operator/);
  assert.ok(await requireWorkerStop({ ...stop, verifyReply: (dir, text) => dir === program && text.includes("thread-1 turn-1") && { timestamp: new Date().toISOString() } }));
  await assert.rejects(requireWorkerStop({ ...stop, turn: "turn-2", verifyReply: () => ({}) }), /request-stop/);
});

test("containment accounts for every hot caller of the culprit and requires evidence for each exclusion", () => {
  const workload = { statements: [{ id: "query", callers: [{ id: "cron", kind: "hot" }, { id: "web", kind: "hot" }, { id: "repair", kind: "offline" }] }] };
  assert.throws(() => verifyContainment(workload, "query", [{ id: "cron", action: "covered", evidence: "deployment switch" }]), /web/);
  assert.throws(() => verifyContainment(workload, "query", [{ id: "cron", action: "covered", evidence: "deployment switch" },
    { id: "web", action: "excluded" }]), /web/);
  assert.doesNotThrow(() => verifyContainment(workload, "query", [{ id: "cron", action: "covered", evidence: "deployment switch" },
    { id: "web", action: "excluded", evidence: "route cannot reach this query at the deployed commit" }]));
});

test("revert scans a reverse application without mutating HEAD, index or the worktree", t => {
  const { program, git, commit } = fixture(t);
  commit("query.ts", "first SQL\n");
  const culprit = commit("query.ts", "changed SQL\n");
  const index = git("write-tree");
  assert.equal(revertPreflight(program, culprit, culprit).feasible, true);
  assert.equal(git("write-tree"), index);
  assert.equal(git("rev-parse", "HEAD"), culprit);
  assert.equal(readFileSync(path.join(program, "query.ts"), "utf8"), "changed SQL\n");
  const tip = commit("query.ts", "new SQL\n");
  assert.equal(revertPreflight(program, culprit, tip).feasible, false);
});

test("hotfix preflight checks live refs, cut point, tip, migrations and eligibility", t => {
  const { program, git, commit } = fixture(t);
  git("branch", "-m", "release/integration");
  git("config", "vibe.baseRef", "release/integration");
  const base = commit("query.ts", "before");
  git("update-ref", "refs/heads/production", base);
  git("update-ref", "refs/heads/green", base);
  git("remote", "add", "origin", program);
  git("checkout", "-qb", "production-fix");
  const tip = commit("query.ts", "after");
  const advised = [];
  const input = { tip, cut: base, eligibility: "GHSA-test-test-test CVSS 9.0", advise: advisory => advised.push(advisory) };
  const warned = (overrides, pattern) => {
    advised.length = 0;
    const result = hotfixPreflight(program, { ...input, ...overrides });
    assert.ok(result.warnings.some(warning => pattern.test(warning)), JSON.stringify(result.warnings));
    assert.ok(advised.some(({ code, found }) => code === "HOTFIX_GATE" && pattern.test(found)), JSON.stringify(advised));
    return result;
  };
  assert.equal(hotfixPreflight(program, input).production, base);
  assert.equal(hotfixPreflight(program, input).branch, "release/integration");
  assert.deepEqual(hotfixPreflight(program, input).warnings, []);
  warned({ eligibility: "operator said yes" }, /eligibility/);
  warned({ eligibility: "GHSA-test-test-test CVSS 6.9" }, /eligibility/);
  warned({ cut: tip }, /cut point/);
  const migrated = commit("migration.sql", "CREATE TABLE t(id INT)");
  assert.deepEqual(warned({ tip: migrated }, /migration/).migrations, ["migration.sql"]);
  git("update-ref", "refs/heads/green", tip);
  warned({}, /green/);
});


test("the assignment check reports missing or conflicting revert evidence", async t => {
  const { program, commit, command } = fixture(t);
  commit("query.ts", "original");
  const culprit = commit("query.ts", "changed");
  await command(["open", "outage", "--owner", "lead", "--ticket", "ISS-1"]);
  const check = () => command(["check-assignment", "outage", "--response", "revert"]);
  const missing = await check();
  assert.equal(missing.status, "blocking-review-findings");
  assert.match(missing.findings[0].evidence, /feasible read-only revert/);
  await command(["revert", "outage", "--worktree", program, "--culprit", culprit, "--target", culprit]);
  assert.deepEqual((await check()).findings, []);
  const changed = commit("query.ts", "new change");
  await command(["revert", "outage", "--worktree", program, "--culprit", culprit, "--target", changed]);
  assert.match((await check()).findings[0].evidence, /feasible read-only revert/);
});


test("incident publication needs containment and a current hotfix preflight for its exact branch tip", async t => {
  const { program, git, commit, command } = fixture(t);
  const deployed = commit("query.ts", "initial");
  git("update-ref", "refs/heads/production", deployed);
  git("update-ref", "refs/heads/green", deployed);
  git("remote", "add", "origin", program);
  git("checkout", "-qb", "incident-fix");
  const tip = commit("query.ts", "corrected");
  await command(["open", "outage", "--owner", "lead", "--ticket", "ISS-1"]);
  const check = (head = tip) => command(["check-publication", "outage", "--worktree", program, "--tip", head, "--base", "main"]);
  const missing = await check();
  assert.equal(missing.status, "blocking-review-findings");
  assert.match(missing.findings[0].evidence, /fresh hotfix preflight/);
  await command(["hotfix", "outage", "--worktree", program, "--cut", deployed, "--tip", tip, "--eligibility", "GHSA-test-test-test CVSS 9.0"]);
  assert.match((await check()).findings[0].evidence, /containment/);
  const workload = path.join(program, "database.json");
  const dispositions = path.join(program, "coverage.json");
  writeFileSync(workload, JSON.stringify({ workload: { head: deployed,
    statements: [{ id: "query", callers: [{ id: "web", kind: "hot" }] }] } }));
  writeFileSync(dispositions, JSON.stringify({ entries: [{ id: "web", action: "covered", evidence: "turn off the deployed flag" }] }));
  await command(["containment", "outage", "--worktree", program, "--statement", "query", "--workload", workload, "--dispositions", dispositions]);
  assert.deepEqual((await check()).findings, []);
  const later = commit("query.ts", "new tip");
  assert.match((await check(later)).findings[0].evidence, /exact tip/);
  await command(["hotfix", "outage", "--worktree", program, "--cut", deployed, "--tip", later, "--eligibility", "operator said yes"]);
  const ineligible = await check(later);
  assert.equal(ineligible.status, "blocking-review-findings");
  assert.match(ineligible.findings.map(({ evidence }) => evidence).join("\n"), /hotfix gate: eligibility/);
});
