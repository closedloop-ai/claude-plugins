import assert from "node:assert/strict";
import { readyVisualQa, readyVisualQaProblem } from "./board-release.mjs";
import { writeFileSync } from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import { bindProviderInProcess } from "../../vibe/scripts/test-fixtures.mjs";
import { encodePng } from "../../handoff/scripts/png-diff.mjs";
import { acceptRemoteCritic, fixture, NEEDS_APP } from "./writer-placement-test-fixture.mjs";

bindProviderInProcess(after);

/**
 * Writes `body` as the findings file in `dir` and, unless `accept` is false, the fleet ledger's accepted
 * visual-qa-critic helper for `worktree` and `head` whose report fingerprints those bytes (rows W-02 to W-05).
 */
function remoteFindings(dir, worktree, head, body, { accept = true } = {}) {
  const findings = path.join(dir, "findings.json");
  writeFileSync(findings, JSON.stringify(body));
  acceptRemoteCritic(dir, worktree, head, findings);
  if (!accept) writeFileSync(path.join(dir, "helpers.json"), "{}");
  return findings;
}

test("prevention remote readiness accepts bound legacy evidence and rejects stale or overflowing captured evidence", (t) => {
  const { dir, run, evidence } = fixture(t);
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const args = ["writer", "remote-proof", "--tickets", "ISS-7", "--where", "remote", "--worktree", "/fixture/remote", "--branch", "feat/remote-proof",
    "--head", head, "--ready", head, "--base", base];
  const placed = run("placement", "ISS-7", "--evidence", evidence("app", NEEDS_APP));
  assert.equal(placed.status, 0, placed.stderr);
  const ready = (body) => run(...args, "--visual-qa", remoteFindings(dir, "/fixture/remote", head, body));
  assert.match(run(...args).stderr, /no visual QA findings file/);
  assert.match(ready({ head: base, findings: [] }).stderr, /not the current source/);
  const legacy = ready({ head, findings: [] });
  assert.equal(legacy.status, 0, legacy.stderr);
  const check = run("push-check", "remote-proof", "--head", head);
  assert.equal(check.status, 0, "a legacy remote row has no repository or owning host for release discovery: " + check.stderr);
  assert.match(check.stdout, /^READY remote-proof /);

  const png = encodePng({ width: 1, height: 1, data: new Uint8Array([0, 0, 0, 255]) });
  for (const name of ["rest.png", "end.png"]) writeFileSync(path.join(dir, name), png);
  const captured = (entries) => ({ head, findings: [], rounds: [{ id: "web-remote", head, runtime: "web", captures: [{
    png: "rest.png", surface: "Web", target: "/issues", viewport: "390x800", theme: "light", paths: ["apps/app/issues.tsx"],
    overflow: { width: 390, height: 800, checkedContainers: 1, entries },
  }] }] });
  const clean = ready(captured([]));
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(ready({ head, findings: [], rounds: [] }).stderr, /needs captured rounds/);
  const overflow = { path: ":root", horizontal: true, vertical: false, blocking: true,
    scrollWidth: 410, clientWidth: 390, scrollHeight: 800, clientHeight: 800, farEndPng: "end.png" };
  assert.match(ready(captured([overflow])).stderr, /unintended overflow/);
});

test("W-02 W-04 W-05: a remote ready head needs the fleet ledger's accepted visual-qa-critic for the exact findings it reads", (t) => {
  const { dir, run, evidence } = fixture(t);
  const head = "a".repeat(40);
  const args = ["writer", "remote-critic", "--tickets", "ISS-7", "--where", "remote", "--worktree", "/fixture/remote",
    "--head", head, "--ready", head, "--base", "b".repeat(40)];
  assert.equal(run("placement", "ISS-7", "--evidence", evidence("app", NEEDS_APP)).status, 0);
  const body = { head, findings: [] };
  const missing = run(...args, "--visual-qa", remoteFindings(dir, "/fixture/remote", head, body, { accept: false }));
  assert.notEqual(missing.status, 0, "W-04: no accepted critic in the fleet ledger");
  assert.match(missing.stderr, /no accepted visual-qa-critic report names these findings for head a{40}: have the visual-qa-critic review these findings at this head/);
  const otherWorktree = run(...args, "--visual-qa", remoteFindings(dir, "/fixture/elsewhere", head, body));
  assert.match(otherWorktree.stderr, /no accepted visual-qa-critic report names these findings/, "W-04: a critic accepted for another worktree");
  const findings = remoteFindings(dir, "/fixture/remote", head, body);
  writeFileSync(findings, JSON.stringify({ head, findings: [{ id: "F1", touchedSurface: false }] }));
  const changed = run(...args, "--visual-qa", findings);
  assert.notEqual(changed.status, 0, "W-05: findings changed after acceptance");
  assert.match(changed.stderr, /handoff visual QA findings changed since the gate/, "the existing refusal for bytes that differ from a bound fingerprint");
  const accepted = run(...args, "--visual-qa", remoteFindings(dir, "/fixture/remote", head, body));
  assert.equal(accepted.status, 0, "W-02: the fleet ledger's matching accepted critic passes: " + accepted.stderr);
});

test("ready and push check honor a recorded operator exception for the named visual gap and head", (t) => {
  const { dir, run, evidence } = fixture(t);
  const head = "a".repeat(40);
  const args = ["writer", "visual-gap", "--tickets", "ISS-7", "--where", "remote", "--worktree", "/fixture/remote", "--branch", "feat/visual-gap",
    "--head", head, "--ready", head, "--base", "b".repeat(40)];
  const body = path.join(dir, "body.md");
  const quote = "Open PR, disclose missing desktop capture.";
  writeFileSync(body, `Vibe gate override: ISS-7: visual QA: "${quote}"\n`);
  assert.equal(run("placement", "ISS-7", "--evidence", evidence("app", NEEDS_APP)).status, 0);
  assert.match(run(...args, "--body", body).stderr, /no visual QA findings file/);
  const rulings = path.join(dir, "rulings.md");
  writeFileSync(rulings, `- Ruling 2026-12-10 (operator message): "${quote}" ISS-7 visual QA override: ${head}\n`);
  const ready = run(...args, "--body", body);
  assert.equal(ready.status, 0, ready.stderr);
  const check = run("push-check", "visual-gap", "--head", head, "--body", body);
  assert.equal(check.status, 0, check.stderr + check.stdout);
  writeFileSync(body, "No visual exception disclosed.\n");
  assert.notEqual(run("push-check", "visual-gap", "--head", head, "--body", body).status, 0);
});

test("a recorded visual gap is scoped to its ticket, exact head and disclosed operator words", () => {
  const head = "a".repeat(40);
  const row = { ready: head, where: "remote", tickets: ["ISS-7"] };
  const body = 'Vibe gate override: ISS-7: visual QA: "Disclose the missing Desktop capture."';
  const ruling = '- Ruling 2026-12-10 (operator message): "Disclose the missing Desktop capture." ISS-7 visual QA override: ' + head;
  const ready = (rulings, draft = body, reviewedHead = head) => readyVisualQa(row, reviewedHead, undefined, {}, { body: draft, rulings });
  for (const unverified of ["", ruling.replace("operator message", "orchestrator message"), ruling.replace("ISS-7", "ISS-70")]) {
    assert.throws(() => ready(unverified), /no visual QA findings file/);
  }
  assert.throws(() => ready(ruling, body, "b".repeat(40)), /no visual QA findings file/);
  const visualQa = ready(ruling);
  assert.equal(visualQa.required, true);
  assert.equal(visualQa.findings, null);
  assert.equal(readyVisualQaProblem({ ...row, visualQa }, { body, rulings: ruling }), null);
  assert.match(readyVisualQaProblem({ ...row, visualQa }, { body: "", rulings: ruling }), /still disclose/);
  assert.throws(() => readyVisualQa(row, head, "/missing/findings.json", {}, { body, rulings: ruling }), /findings.*cannot be read/);
});
