import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fixtureGateOverride } from "./gate-override-test-fixture.mjs";
import * as override from "./gate-override.mjs";
import { sourceIdentity } from "../../vibe/scripts/tested-head.mjs";
import { rulesVersion, writeInventoryCache } from "../../../skills/handoff/scripts/inventory-cache.mjs";
import { runNode } from "../../../skills/vibe/scripts/test-fixtures.mjs";
import { fileURLToPath } from "node:url";

const { sessionGateOverride, sessionGateOverrides } = override;

test("each approved ticket's exception for a check and head is returned, and only verified member tickets count", (t) => {
  const wt = mkdtempSync(path.join(tmpdir(), "gate-overrides-"));
  t.after(() => rmSync(wt, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", wt]);
  execFileSync("git", ["-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
  const head = execFileSync("git", ["-C", wt, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const row = (ticket) => ({ ticket, check: "unit review", head, quote: `Approve ${ticket} unit review ${head}: the gap is covered elsewhere.` });
  writeFileSync(path.join(wt, ".git", "vibe-session.json"), JSON.stringify({ ticket: "ISS-1", memberTickets: ["ISS-2", "ISS-3"],
    gateOverrides: [row("ISS-2"), row("ISS-3"), row("ISS-9"), { ...row("ISS-1"), head: "0".repeat(40) }] }));
  const verified = { program: "program", verifyReply: () => true };
  assert.deepEqual(sessionGateOverrides(wt, undefined, "unit review", verified).map((entry) => entry.ticket), ["ISS-2", "ISS-3"]);
  assert.equal(sessionGateOverride(wt, undefined, "unit review", verified)?.ticket, "ISS-2");
  const onlySecond = { program: "program", verifyReply: (_, quote) => quote.startsWith("Approve ISS-3 ") };
  assert.deepEqual(sessionGateOverrides(wt, head, "unit review", onlySecond).map((entry) => entry.ticket), ["ISS-3"]);
  assert.deepEqual(sessionGateOverrides(wt, head, "visual QA", verified), []);
  assert.deepEqual(sessionGateOverrides(wt, head, "unit review", { ...verified, prefix: "Approve database cost" }), []);
});

test("a folder outside a git checkout has no session record, so nothing is excepted", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "gate-overrides-plain-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(sessionGateOverrides(dir, undefined, "unit review", { program: "program", verifyReply: () => true }), []);
  assert.equal(sessionGateOverride(dir, undefined, "unit review"), null);
});

test("the session command accepts a reported frozen rule without clearing a sibling or later head", (t) => {
  const worktree = mkdtempSync(path.join(tmpdir(), "gate-rule-"));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("-c", "user.email=teal@example.test", "-c", "user.name=Teal", "commit", "--allow-empty", "-qm", "seed");
  const source = sourceIdentity(worktree);
  const { home, quote, file } = fixtureGateOverride(t, worktree, "frozen-render", "The menu play is already flaky.");
  const { gateOverrides: _candidate, ...session } = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify(session));
  const findings = [{ rule: "frozen-render" }, { rule: "shared-path" }];
  const inventoryKey = { head: source.head, sourceDiff: source.diffSha256, rulesVersion: rulesVersion() };
  writeInventoryCache(path.dirname(file), { ...inventoryKey, phase: "handoff" },
    { diffRules: { blocking: findings } });
  const cli = fileURLToPath(new URL("../../../skills/vibe/scripts/vibe-sessions.mjs", import.meta.url));
  const call = (check, reply = quote) => runNode(cli, ["gate-override", "--worktree", worktree, "--ticket", "#12", "--check", check, "--quote", reply], home);
  const reportedKey = { kind: "reported-blocking-rules", ...inventoryKey };
  writeInventoryCache(path.dirname(file), reportedKey, ["shared-path"]);
  const cleared = call("frozen-render");
  assert.notEqual(cleared.status, 0);
  assert.match(cleared.json.error, /Rule-specific routes: shared-path\./);
  writeInventoryCache(path.dirname(file), reportedKey, findings.map(({ rule }) => rule));
  const unknown = call("missing-rule");
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.json.error, /Accepted checks: .*handoff gate.*Rule-specific routes: frozen-render, shared-path/);
  assert.deepEqual(call("frozen-render").json, { ok: true, recorded: true });
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const { blocked, overridden } = override.applyInventoryRuleOverrides(worktree, source, findings);
    assert.deepEqual(blocked, [findings[1]]);
    assert.equal(overridden[0]?.rule, "frozen-render");
    assert.equal(overridden[0]?.override.quote, quote);
    git("-c", "user.email=teal@example.test", "-c", "user.name=Teal", "commit", "--allow-empty", "-qm", "later");
    assert.deepEqual(override.applyInventoryRuleOverrides(worktree, sourceIdentity(worktree), findings).blocked, findings);
    git("update-index", "--add", "--cacheinfo", `160000,${source.head},vendor/fixture`);
    git("-c", "user.email=teal@example.test", "-c", "user.name=Teal", "commit", "-qm", "Record dependency");
    mkdirSync(path.join(worktree, "vendor", "fixture"), { recursive: true });
    assert.throws(() => sourceIdentity(worktree), /SOURCE-DIRECTORY-UNSUPPORTED/);
    const legacyQuote = `Approve #12 database cost ${git("rev-parse", "HEAD")}: Keep the already-reviewed query.`;
    assert.deepEqual(call("database cost", legacyQuote).json, { ok: true, recorded: true });
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  }
});
