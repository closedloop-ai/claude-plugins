// Cloud coding in a session with no tracker connected (ISS-16226 AC-99): the work item is the reference the session
// recorded, from the evidence request to the pull request check. The provider call is a stand-in; everything else is real.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { cloudPrProblem, evidencePath, generateBrief, gitDir, hydrateCloudRequest, importAndSweep, importWitnessPath, readReceipt, receiptPath, recordCloudEvidence, refreshImportWitness,
  requireVibeSession, runCloudDispatch, abandonDispatch, validateRequest, cloudRules } from "./cloud-worker.mjs";
import { NO_EXECUTOR } from "./cloud-routines.mjs";
import { dispatchReceiptName, RECEIPT_NAME } from "./cloud-receipts.mjs";
import { readSessionRecord, writeSessionRecord } from "./session-record.mjs";
import { bindProvider, git, gitEnv, makeCheckout, makeHome, runNode } from "../../../skills/vibe/scripts/test-fixtures.mjs";

const script = name => new URL(`../../../skills/vibe/scripts/${name}`, import.meta.url).pathname;
const REMOTE = "https://github.com/acme/widgets.git";
const NO_CHAT = { CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" };
for (const name of Object.keys(NO_CHAT)) delete process.env[name];

const LINK = "https://tracker.example.test/acme/issue/ENG-123/fix-the-widget?tab=1#note-2";
const REFERENCES = ["ENG-123", "#42", LINK];
const SOURCE = { validationCommands: ["node --test widget.test.mjs"], validationSources: ["widget.test.mjs"] };

/** A session `vibe-sessions.mjs new` made in a repository with no provider, with its locked Spec Card. */
function session(t, ticket, { env = NO_CHAT, slug = "widget" } = {}) {
  const fixture = makeHome("cloud-untracked-");
  t.after(fixture.cleanup);
  const checkout = path.join(fixture.home, "checkout");
  const { origin } = makeCheckout({ ...fixture, checkout, remoteUrl: REMOTE, files: { "widget.test.mjs": "\n" } });
  const extra = typeof env === "function" ? env(fixture.home) : env;
  const created = runNode(script("vibe-sessions.mjs"), ["new", "--repo", checkout, "--slug", slug, "--summary", "Fix the widget",
    "--ticket", ticket, "--operator-id", "operator", "--operator-email", "vibe-test@example.com", "--operator-name", "Vibe Test"], fixture.home, extra);
  assert.equal(created.status, 0, JSON.stringify(created.json));
  const { worktree } = created.json.session;
  const card = path.join(fixture.root, "card.json");
  writeFileSync(card, JSON.stringify({ version: 1, source: ticket, assumptions: [], openQuestions: [],
    criteria: [{ id: "AC-1", text: "Fix the widget.", source: ticket, evidence: "test" }],
    plan: { summary: "Fix it", ownerFiles: ["widget.txt"] } }));
  const saved = runNode(script("spec-card.mjs"), ["save", "--worktree", worktree, "--stage", "locked", card], fixture.home, extra);
  assert.equal(saved.status, 0, JSON.stringify(saved.json));
  const request = { worktree, ticket, provider: "claude", model: "fixture-model", reservedVersion: "1.2.3", branch: "cloud/widget", repository: "acme/widgets", connectorAllowlist: [],
    placement: { codeOnly: true, needsRunningApp: false, localEvidence: [] } };
  return { fixture, origin, worktree, request };
}

/** The stand-in cloud session: it pushes one operator commit to the branch it was given. */
function cloudCommit({ fixture, origin }, branch, content) {
  const clone = path.join(fixture.root, `cloud-${content}`);
  git(fixture.root, ["clone", "--quiet", origin, clone], fixture.home);
  const existing = git(clone, ["branch", "-r", "--list", `origin/${branch}`], fixture.home);
  git(clone, ["checkout", "--quiet", "-B", branch, ...(existing ? [`origin/${branch}`] : [])], fixture.home);
  writeFileSync(path.join(clone, "widget.txt"), `${content}\n`);
  git(clone, ["add", "."], fixture.home);
  git(clone, ["commit", "--quiet", "-m", content], fixture.home);
  git(clone, ["push", "--quiet", "origin", branch], fixture.home);
}

for (const ticket of REFERENCES) {
  test(`with no tracker connected ${ticket} dispatches, takes a follow-up and imports as the recorded work item`, async t => {
    const made = session(t, ticket);
    const { worktree, fixture } = made;
    assert.equal(readSessionRecord(worktree).liveTicket, null, "the session still names no live tracker ticket");
    const { evidenceSha256 } = recordCloudEvidence(made.request, SOURCE);
    assert.equal(JSON.parse(readFileSync(evidencePath(worktree, evidenceSha256), "utf8")).ticket, ticket);
    const raw = { ...made.request, evidenceSha256 };
    const request = hydrateCloudRequest(raw);
    const brief = generateBrief(request, requireVibeSession(worktree, ticket));
    assert.ok(brief.includes(`Work item: ${ticket}. Repository: acme/widgets.`), brief);
    assert.ok(brief.includes(`- AC-1 (${ticket}): Fix the widget.`));

    let branch;
    const calls = [];
    const options = {
      start(attempt) { calls.push("start"); branch = attempt.branch; cloudCommit(made, branch, "first");
        return { provider: "claude", taskId: "cse_fixture", runId: "cse_fixture", sessionId: "cse_fixture", routineId: "trig_fixture", startedAt: new Date().toISOString() }; },
      poll(saved) { calls.push("poll"); return { ...saved, status: "completed" }; },
      followup(sessionId, message) { calls.push(`followup ${sessionId} ${message}`); cloudCommit(made, branch, "second"); return { status: "sent" }; },
      hasResult: () => true,
    };
    const receipt = await runCloudDispatch("dispatch", request, options);
    assert.equal(receipt.status, "completed");
    assert.deepEqual(await runCloudDispatch("dispatch", hydrateCloudRequest(raw), options), receipt, "the same request finds the same run");
    await runCloudDispatch("followup", request, { ...options, sessionId: "cse_fixture", message: "also fix the label" });
    assert.deepEqual(calls, ["start", "poll", "followup cse_fixture also fix the label"]);

    const receipts = readdirSync(gitDir(worktree)).filter(name => name.startsWith("cloud-worker-") && name.endsWith(".json"));
    assert.deepEqual(receipts, [path.basename(receiptPath(worktree, ticket))]);
    const imported = await importAndSweep(request, readReceipt(worktree, ticket), { home: fixture.home, remote: () => ({ data: [] }), executor: NO_EXECUTOR, stderr: () => {} });
    assert.match(imported.changed, /widget\.txt/);
    assert.equal(readFileSync(path.join(worktree, "widget.txt"), "utf8"), "second\n");
    assert.equal(JSON.parse(readFileSync(importWitnessPath(worktree), "utf8")).ticket, ticket);

    git(worktree, ["commit", "--quiet", "-m", "Fix the widget"], fixture.home);
    const evidence = { gate: () => null, reviews: () => ["codex"] };
    refreshImportWitness(worktree, evidence);
    assert.equal(cloudPrProblem(worktree, evidence), null);
    writeFileSync(path.join(worktree, "widget.txt"), "later\n");
    assert.match(cloudPrProblem(worktree, evidence), /stale for the current source/, "the pull request check reads this run's witness");
  });
}

test("with no tracker connected abandon ends the run its reference names", async t => {
  const { worktree, fixture, request: made } = session(t, "#1");
  const card = path.join(gitDir(worktree), "vibe-spec-card.json");
  for (const ticket of REFERENCES) {
    writeSessionRecord(worktree, { ...readSessionRecord(worktree), ticket });
    writeFileSync(card, JSON.stringify({ ...JSON.parse(readFileSync(card, "utf8")), source: ticket }));
    const request = { ...made, ticket, provider: "codex", codexEnvironment: "11111111-1111-4111-8111-111111111111~asenvcfg_fixture" };
    const raw = { ...request, evidenceSha256: recordCloudEvidence(request, SOURCE).evidenceSha256 };
    await runCloudDispatch("dispatch", hydrateCloudRequest(raw), { startOnly: true,
      start: () => ({ provider: "codex", taskId: "task_fixture", status: "running" }) });
    const abandoned = await abandonDispatch(raw, { confirm: true, home: fixture.home, remote: () => ({ data: [] }) });
    assert.equal(abandoned.status, "abandoned");
    assert.equal(readReceipt(worktree, ticket).taskId, "task_fixture");
  }
});

test("a request must name the reference the session recorded, and the session must have one", t => {
  const { worktree, request } = session(t, "#42");
  for (const ticket of ["#43", "ENG-123", LINK]) {
    assert.throws(() => recordCloudEvidence({ ...request, ticket }, SOURCE), /ticket and ownership provenance do not match/);
  }
  const record = readSessionRecord(worktree);
  for (const [changed, ticket] of [[{ ticket: null }, "#42"], [{ ticket: "two words" }, "two words"], [{ liveTicketCreatedBySession: undefined }, "#42"]]) {
    writeSessionRecord(worktree, { ...record, ...changed });
    assert.throws(() => requireVibeSession(worktree, ticket), /provenance/);
  }
  writeSessionRecord(worktree, { ...record, provider: { state: "unprobed", name: "example" } });
  assert.throws(() => requireVibeSession(worktree, "#42"), /provenance/, "a provider that is not read yet may name a tracker");
  assert.equal(cloudPrProblem(worktree), null, "a session with no cloud run still opens its pull request");
  assert.throws(() => validateRequest({ ...request, ticket: "two words" }, cloudRules(null)), /^Error: the work item this session recorded is required$/);
});

test("with a tracker connected a reference of another form is still refused", t => {
  const bound = home => ({ ...gitEnv(home), ...bindProvider(home) });
  for (const ticket of ["#42", LINK]) {
    const { worktree, fixture, request } = session(t, ticket, { env: bound });
    assert.equal(readSessionRecord(worktree).liveTicket, null);
    const requestFile = path.join(fixture.root, "request.json");
    const evidenceFile = path.join(fixture.root, "evidence.json");
    writeFileSync(requestFile, JSON.stringify(request));
    writeFileSync(evidenceFile, JSON.stringify(SOURCE));
    const refused = spawnSync(process.execPath, [new URL("./cloud-worker.mjs", import.meta.url).pathname,
      "record-evidence", "--request", requestFile, "--evidence-file", evidenceFile], { cwd: worktree, env: bound(fixture.home), encoding: "utf8" });
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /ticket and ownership provenance do not match/);
    assert.equal(existsSync(receiptPath(worktree, ticket)), false);
  }
});

test("each reference has its own safe receipt name and a plain key keeps the name it had", () => {
  assert.equal(dispatchReceiptName("ISS-13804"), "cloud-worker-iss-13804.json");
  assert.equal(dispatchReceiptName("ENG-123"), "cloud-worker-eng-123.json");
  const names = ["ENG-123", "42", "#42", LINK, `${LINK}x`, LINK.toUpperCase(), `https://tracker.example.test/${"a".repeat(270)}`, "a".repeat(300), "a/../../b"].map(dispatchReceiptName);
  assert.equal(new Set(names).size, names.length);
  for (const name of names) {
    assert.match(name, /^cloud-worker-[a-z0-9_-]+\.json$/);
    assert.ok(name.length <= 90, name);
    assert.match(name, RECEIPT_NAME);
  }
});
