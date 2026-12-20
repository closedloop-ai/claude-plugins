import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { sessionGateOverride, sessionGateOverrides } from "./gate-override.mjs";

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
