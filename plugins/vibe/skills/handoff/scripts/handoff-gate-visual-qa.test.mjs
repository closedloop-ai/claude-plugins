import { fixtureGateOverride } from "../../../lib/handoff/scripts/gate-override-test-fixture.mjs";
import { completeCapturePng } from "../../../lib/vibe/scripts/required-visual-qa.mjs";
import { encodePng } from "./png-diff.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { recordAcceptedCritic } from "../../../lib/vibe/scripts/visual-critic-evidence.mjs";
import { evidenceFingerprint } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { recordHandoffGate, visualQaGate } from "./handoff-gate.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { bindProviderInProcess, seedAlignedDecisionTable } from "../../vibe/scripts/test-fixtures.mjs";
import { passingReviewReceipts } from "./handoff-review-test-fixture.mjs";

const { gatePath, handoffGateProblem } = await vibeCore("lib/handoff/scripts/handoff-gate-check.mjs");

// The bound provider declares the repository's UI paths (recipes.areas.ui) the gate reads through the session.
const bound = bindProviderInProcess(after);

const runScript = () => ({ status: 0, stdout: JSON.stringify({ ok: true, blocking: { prBody: true, prEvidence: true } }), stderr: "" });

test("an isolated main documentation merge keeps the accepted visual QA evidence", (t) => {
  const { worktree, git, heads, findings } = fixture(t, ["apps/app/header.tsx"]);
  const old = heads[0];
  const captured = findings({ head: old, findings: [] });
  git("switch", "-qc", "upstream-docs", "origin/main");
  writeFileSync(path.join(worktree, "CHANGELOG.md"), "Upstream release notes\n");
  git("add", "CHANGELOG.md");
  git("commit", "-qm", "upstream documentation");
  const upstream = git("rev-parse", "HEAD");
  git("switch", "-q", "vibe/visual");
  git("merge", "--no-edit", upstream);
  const verdict = visualQaGate(worktree, upstream, git("rev-parse", "HEAD"), captured);
  assert.deepEqual(verdict.problems, []);
  assert.ok(verdict.fingerprint);
});

test("the visual gate carries a capture over unrelated upstream product changes and records why", (t) => {
  const { worktree, git, findings } = fixture(t, ["apps/app/header.tsx"]);
  writeFileSync(path.join(worktree, "apps/app/header.tsx"), 'export { style } from "../../render-fixture/header-style";\n');
  mkdirSync(path.join(worktree, "render-fixture"));
  writeFileSync(path.join(worktree, "render-fixture/header-style.ts"), 'export { style } from "./header-color";\n');
  writeFileSync(path.join(worktree, "render-fixture/header-color.ts"), 'export const style = "blue";\n');
  git("add", "apps", "render-fixture");
  git("commit", "-qm", "render dependencies");
  const old = git("rev-parse", "HEAD");
  const captured = findings({ head: old, findings: [] });
  git("switch", "-qc", "upstream-product", "origin/main");
  writeFileSync(path.join(worktree, "unrelated.ts"), "export const unrelated = 1;\n");
  git("add", "unrelated.ts");
  git("commit", "-qm", "upstream product code");
  const upstream = git("rev-parse", "HEAD");
  git("switch", "-q", "vibe/visual");
  git("merge", "--no-edit", upstream);
  writeFileSync(path.join(worktree, "README.md"), "Documentation\n");
  git("add", "README.md");
  git("commit", "-qm", "branch documentation");
  const head = git("rev-parse", "HEAD");
  const accepted = visualQaGate(worktree, upstream, head, captured);
  assert.deepEqual(accepted.problems, []);
  assert.deepEqual(accepted.carriedCaptures, [{ round: "fixture", surface: "web", target: "/", from: old, to: head,
    reason: "the intervening changes are outside the captured surface's imports and shared inputs" }]);
  for (const [file, contents] of [["render-fixture/header-color.ts", 'export const style = "red";\n'],
    ["globals.css", "body { color: red; }\n"]]) {
    git("switch", "-qc", `check-${path.basename(file)}`, head);
    writeFileSync(path.join(worktree, file), contents);
    git("add", file);
    git("commit", "-qm", `change ${file}`);
    const refused = visualQaGate(worktree, upstream, git("rev-parse", "HEAD"), captured);
    assert.match(refused.problems.join("\n"), /ran on .*not the current source/, file);
    assert.equal(refused.carriedCaptures, undefined);
  }
});

/** A vibe worktree whose branch changes `changed` over a pushed main, with review receipts for that source. */
function fixture(t, changed) {
  const worktree = mkdtempSync(path.join(tmpdir(), "vibe-gate-visual-qa-"));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", worktree, "-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "vibe/visual", worktree]);
  writeFileSync(path.join(worktree, "file.txt"), "base\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const gitDir = git("rev-parse", "--absolute-git-dir");
  execFileSync("git", ["init", "--bare", "-q", path.join(gitDir, "origin.git")]);
  git("remote", "add", "origin", path.join(gitDir, "origin.git"));
  git("push", "-q", "origin", "HEAD:refs/heads/main");
  git("fetch", "-q", "origin");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const commit = (file) => {
    mkdirSync(path.dirname(path.join(worktree, file)), { recursive: true });
    writeFileSync(path.join(worktree, file), `${file}\n`);
    git("add", ".");
    git("commit", "-qm", file);
    return git("rev-parse", "HEAD");
  };
  const heads = changed.map(commit);
  writeFileSync(path.join(gitDir, "vibe-session.json"), JSON.stringify({ ticket: "ISS-123", flagKeys: { surfaces: [] } }));
  seedAlignedDecisionTable(worktree);
  const file = (name, text) => {
    const target = path.join(gitDir, name);
    writeFileSync(target, text);
    return target;
  };
  const receipts = passingReviewReceipts(worktree);
  const body = file("body.md", "Delivers ISS-123.\n");
  const findings = (value) => {
    const png = "fixture-preview.png";
    file(png, encodePng({ width: 1, height: 1, data: Buffer.alloc(4) }));
    const record = { ...value, rounds: [{ id: "fixture", head: value.head, runtime: "web", captures: [{
      png, surface: "web", target: "/", viewport: "1280x800", theme: "light", paths: changed,
      overflow: { width: 1280, height: 800, checkedContainers: 1, entries: [] },
    }] }] };
    const written = file("findings.json", JSON.stringify(record));
    // AC-10: the gate reads findings only as an accepted visual-qa-critic left them, as `helpers.mjs accepted` records it.
    const report = file("critic-report.json", JSON.stringify({ source: { head: value.head }, findings: evidenceFingerprint(written) }));
    recordAcceptedCritic(worktree, value.head, evidenceFingerprint(report));
    return written;
  };
  const gate = (visualQa) => recordHandoffGate({ worktree, base: "main", body, runs: receipts[0], receipts, visualQa }, { runScript });
  return { worktree, git, heads, body, findings, gate };
}

test("a UI diff needs visual QA findings for its current tree", (t) => {
  const { worktree, heads, findings, gate } = fixture(t, ["apps/app/header.tsx", "apps/app/footer.tsx"]);
  const head = heads.at(-1);
  assert.throws(() => gate(undefined), /visual QA is required \(2 changed file\(s\) under the repository's UI paths[\s\S]*no visual QA findings file/);
  assert.equal(existsSync(gatePath(worktree)), false, "no witness is written");

  assert.throws(() => gate(findings({ head: heads[0], findings: [] })), /ran on [0-9a-f]{40}, not the current source/, "findings for an older tree are refused");
  assert.throws(() => gate(findings({ head, findings: [{ id: "F1", summary: "clipped", route: "/", viewport: "1280", selector: "h1", touchedSurface: true }] })),
    /F1: a finding on a touched surface needs disposition/);

  const passing = findings({ head, findings: [{ id: "F1", summary: "Header clips the title", touchedSurface: true, disposition: "ticket: ISS-900" }] });
  gate(passing);
  const witness = JSON.parse(readFileSync(gatePath(worktree), "utf8"));
  assert.equal(witness.visualQa.required, true);
  assert.equal(witness.visualQa.findings.path, passing);

  writeFileSync(passing, JSON.stringify({ head, findings: [] }));
  assert.equal(handoffGateProblem(worktree, { base: "main", bodyFile: path.join(path.dirname(passing), "body.md"), title: "ISS-123: Header" }), null,
    "the refusal is the visual QA check, not the rest of the witness");
  rmSync(passing);
});

test("a diff outside the UI paths passes without findings and records why", (t) => {
  const { worktree, gate } = fixture(t, ["apps/api/route.ts"]);
  gate(undefined);
  const { visualQa } = JSON.parse(readFileSync(gatePath(worktree), "utf8"));
  assert.deepEqual(visualQa, { required: false, reason: "no changed file is under the repository's UI paths", findings: null });
});

test("a repository with no declared UI paths passes with the reason", (t) => {
  const { worktree, git, heads } = fixture(t, ["apps/app/header.tsx"]);
  const verdict = visualQaGate(worktree, git("rev-parse", "origin/main"), heads[0], undefined, null);
  assert.equal(verdict.required, false);
  assert.match(verdict.reason, /declares no UI paths/);
  assert.deepEqual(verdict.problems, []);
});

test("uncommitted UI changes are never covered by findings for the commit", (t) => {
  const { worktree, git, heads, findings } = fixture(t, ["apps/app/header.tsx"]);
  const covered = findings({ head: heads[0], findings: [] });
  assert.deepEqual(visualQaGate(worktree, git("rev-parse", "origin/main"), heads[0], covered).problems, []);
  writeFileSync(path.join(worktree, "apps/app/header.tsx"), "edited\n");
  assert.match(visualQaGate(worktree, git("rev-parse", "origin/main"), heads[0], covered).problems[0], /uncommitted UI changes \(apps\/app\/header\.tsx\)/);
});

test("a visual capture has a complete raster", () => {
  const png = encodePng({ width: 1, height: 1, data: Buffer.alloc(4) });
  assert.equal(completeCapturePng(png), true);
  assert.equal(completeCapturePng(png.subarray(0, 8)), false);
  assert.equal(completeCapturePng(png.subarray(0, -1)), false);
});

test("a quoted visual-only override covers missing captures but keeps review and inventory requirements", (t) => {
  const { worktree, body, gate, findings, heads } = fixture(t, ["apps/app/header.tsx"]);
  writeFileSync(body, 'Delivers ISS-123.\nVibe gate override: ISS-123: visual QA: "Open PR, disclose the missing web capture."\n');
  assert.throws(() => gate(undefined), /visual QA is required/);
  writeFileSync(body, "## Summary\nAdjust the header.\n\n## Test plan\n- Header tests passed.\n");
  const recorded = fixtureGateOverride(t, worktree, "visual QA", "Open PR with the missing web capture.", { ticket: "ISS-123", home: bound.home });
  t.after(() => writeFileSync(recorded.transcript, ""));
  gate(undefined);
  const witness = JSON.parse(readFileSync(gatePath(worktree), "utf8"));
  assert.equal(witness.visualQa.required, true);
  assert.equal(witness.visualQa.findings, null);
  assert.match(witness.visualQa.override, /missing web capture/);
  assert.throws(() => gate(findings({ head: heads[0], findings: [{ id: "F1", summary: "The header clips.", touchedSurface: true }] })), /needs disposition/);
  writeFileSync(recorded.transcript, "");
  assert.throws(() => gate(undefined), /visual QA is required/);
});

test("handoff reuses accepted capture and exact-source review receipt paths from the fleet", (t) => {
  const { worktree, git, heads, body, findings } = fixture(t, ["apps/app/header.tsx"]);
  const head = heads[0];
  const visual = findings({ head, findings: [] });
  const receipts = passingReviewReceipts(worktree);
  const fleet = git("rev-parse", "--absolute-git-dir");
  const helpers = Object.fromEntries(receipts.map((file, index) => {
    const receipt = JSON.parse(readFileSync(file, "utf8"));
    return [`review-${index}`, { worktree: realpathSync(worktree), acceptedAt: "2026-12-10T00:00:00Z", source: receipt.source,
      role: receipt.role, reviewReceipt: evidenceFingerprint(file) }];
  }));
  writeFileSync(path.join(fleet, "helpers.json"), JSON.stringify(helpers));
  const options = { worktree, base: "main", body, runs: receipts[0], fleet };
  recordHandoffGate(options, { runScript });
  const witness = JSON.parse(readFileSync(gatePath(worktree), "utf8"));
  assert.equal(witness.visualQa.findings.path, visual);
  assert.deepEqual(witness.receipts.map(({ path: file }) => file).sort(), receipts.sort());

  const first = Object.keys(helpers)[0];
  helpers[first].source = { ...helpers[first].source, head: git("rev-parse", "origin/main") };
  writeFileSync(path.join(fleet, "helpers.json"), JSON.stringify(helpers));
  recordHandoffGate(options, { runScript });
  const staleWitness = JSON.parse(readFileSync(gatePath(worktree), "utf8"));
  assert.match(staleWitness.reviewWarnings.join("\n"), /vibe-guardrails-reviewer: need exactly one/);
  recordHandoffGate({ ...options, receipts: [receipts.find(file => file.endsWith("vibe-guardrails-reviewer-receipt.json"))] }, { runScript });
});
