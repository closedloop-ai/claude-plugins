import { assertPolicyAdvisory } from "./policy-refusal-guard-test-support.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { bindProvider, git, mainSyncAdmission, mainSyncRecipeFiles, makeCheckout, makeHome,
  runNode as runFixtureNode } from "./test-fixtures.mjs";
import { readAssembled } from "./skill-split.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";

const { LoadBasis, loadedSkillEvidence } = await vibeCore("lib/vibe/scripts/loaded-skill.mjs");

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "vibe-sessions.mjs");
const PLUGIN_ROOT = path.resolve(path.dirname(SCRIPT), "..", "..", "..");
const FLAG_KEYS = path.join(path.dirname(fileURLToPath(import.meta.url)), "flag-keys.mjs");
const SPACED_CHECKOUT = ["Documents", "Closedloop.ai - Active Work", "symphony-alpha"];
const OPERATOR_ARGS = ["--operator-id", "user-operator", "--operator-email", "operator@example.com", "--operator-name", "Sample Operator"];

// The fixture runs sessions with the ClosedLoop provider bound; the generic tests pass `GENERIC` to run with none.
const GENERIC = { CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" };
// They run from the home folder, outside every checkout, so the remembered checkout is the one found.
function runNode(script, args, home, extraEnv = {}, input, options = {}) {
  return runFixtureNode(script, args, home, extraEnv, input, { cwd: home, ...options });
}

function rememberRepo(home, repo) {
  const dir = path.join(home, ".codex", "vibe");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "config.json"), `${JSON.stringify({ repo }, null, 2)}\n`);
}

function setup(t) {
  const fixture = makeHome("vibe-sessions-");
  const cleanups = [];
  t.after(() => { try { for (const cleanup of cleanups) cleanup(); } finally { fixture.cleanup(); } });
  const checkout = path.join(fixture.home, ...SPACED_CHECKOUT);
  makeCheckout({ root: fixture.root, home: fixture.home, checkout, files: mainSyncRecipeFiles() });
  return { ...fixture, checkout, beforeCleanup: (cleanup) => cleanups.push(cleanup) };
}

function recordFile(worktree, home) {
  return path.join(git(worktree, ["rev-parse", "--absolute-git-dir"], home), "vibe-session.json");
}

test("repo reports a missing remembered checkout instead of guessing", (t) => {
  const { home } = setup(t);
  const result = runNode(SCRIPT, ["repo"], home);
  assert.equal(result.status, 1);
  assert.equal(result.json.ok, false);
  assert.match(result.json.error, /vibe-preflight\.sh/);
});

test("repo, list, and new use the remembered checkout, including a path with spaces", (t) => {
  const { home, checkout } = setup(t);
  rememberRepo(home, checkout);

  const repo = runNode(SCRIPT, ["repo"], home);
  assert.equal(repo.json.repo, checkout);

  const created = runNode(
    SCRIPT,
    ["new", "--slug", "board-chips", "--summary", "Board chips", "--mode", "seeded", ...OPERATOR_ARGS],
    home
  );
  assert.equal(created.status, 0, created.stderr);
  assert.equal(created.json.session.worktree, path.join(checkout, ".claude", "worktrees", "vibe-board-chips"));
  assert.deepEqual(created.json.session.localFixes, []);

  const listed = runNode(SCRIPT, ["list"], home);
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(
    listed.json.sessions.map((session) => [session.slug, session.localFixes]),
    [["board-chips", []]]
  );
});

test("the working directory's checkout wins over the remembered one, and a worktree names its main checkout", (t) => {
  const { root, home, checkout } = setup(t);
  const other = path.join(root, "elsewhere", "widgets");
  makeCheckout({ root, home, checkout: other });
  rememberRepo(home, checkout);
  assert.equal(runNode(SCRIPT, ["repo"], home, {}, undefined, { cwd: path.join(other) }).json.repo, other);
  const worktree = path.join(other, ".claude", "worktrees", "side");
  git(other, ["worktree", "add", "-q", "-b", "side", worktree], home);
  assert.equal(runNode(SCRIPT, ["repo"], home, {}, undefined, { cwd: worktree }).json.repo, other);
  assert.equal(runNode(SCRIPT, ["repo", "--repo", checkout], home, {}, undefined, { cwd: other }).json.repo, checkout);
  assert.equal(runNode(SCRIPT, ["repo"], home).json.repo, checkout);
});

test("--repo wins over the remembered checkout", (t) => {
  const { root, home, checkout } = setup(t);
  const other = path.join(root, "elsewhere", "symphony-alpha");
  makeCheckout({ root, home, checkout: other });
  rememberRepo(home, checkout);
  const result = runNode(SCRIPT, ["repo", "--repo", other], home);
  assert.equal(result.json.repo, other);
});

test("local-fix records paths per ticket, merges repeats, and list reports them", (t) => {
  const { home, checkout } = setup(t);
  rememberRepo(home, checkout);
  const { json } = runNode(
    SCRIPT,
    ["new", "--slug", "fix-me", "--summary", "Fix me", "--mode", "seeded", ...OPERATOR_ARGS],
    home
  );
  const worktree = json.session.worktree;

  const first = runNode(
    SCRIPT,
    ["local-fix", "--worktree", worktree, "--ticket", "ISS-1", "--path", "scripts/b.sh", "--path", "./apps/app/a.ts"],
    home
  );
  assert.equal(first.status, 0, first.stderr);
  runNode(SCRIPT, ["local-fix", "--worktree", worktree, "--ticket", "ISS-1", "--path", "scripts/b.sh", "--path", "scripts/c.sh"], home);
  runNode(SCRIPT, ["local-fix", "--worktree", worktree, "--ticket", "ISS-2", "--path", "apps/api/d.ts"], home);

  const record = JSON.parse(readFileSync(recordFile(worktree, home), "utf8"));
  assert.deepEqual(
    record.localFixes.map((fix) => [fix.ticket, fix.paths]),
    [
      ["ISS-1", ["apps/app/a.ts", "scripts/b.sh", "scripts/c.sh"]],
      ["ISS-2", ["apps/api/d.ts"]],
    ]
  );
  assert.equal(record.summary, "Fix me");

  // touch keeps the fixes it does not know about.
  runNode(SCRIPT, ["touch", "--worktree", worktree, "--summary", "Renamed"], home);
  const listed = runNode(SCRIPT, ["list"], home);
  assert.deepEqual(
    listed.json.sessions[0].localFixes.map((fix) => fix.ticket),
    ["ISS-1", "ISS-2"]
  );
});

test("local-fix rejects paths outside the worktree and missing inputs", (t) => {
  const { home, checkout } = setup(t);
  rememberRepo(home, checkout);
  const { json } = runNode(
    SCRIPT,
    ["new", "--slug", "guarded", "--summary", "Guarded", "--mode", "seeded", ...OPERATOR_ARGS],
    home
  );
  const worktree = json.session.worktree;
  const cases = [
    [["--ticket", "ISS-1", "--path", "/etc/hosts"], /relative to the worktree/],
    [["--ticket", "ISS-1", "--path", "../outside.ts"], /relative to the worktree/],
    [["--ticket", "ISS-1"], /--path is required/],
    [["--path", "scripts/a.sh"], /--ticket is required/],
    [["--ticket", "not a slug", "--path", "scripts/a.sh"], /tracker slug/],
  ];
  for (const [args, message] of cases) {
    const result = runNode(SCRIPT, ["local-fix", "--worktree", worktree, ...args], home);
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.json.error, message);
  }
  const record = JSON.parse(readFileSync(recordFile(worktree, home), "utf8"));
  assert.deepEqual(record.localFixes, []);
});

function newSession(t, slug, extra = []) {
  const fixture = setup(t);
  rememberRepo(fixture.home, fixture.checkout);
  const created = runNode(
    SCRIPT,
    ["new", "--slug", slug, "--summary", slug, "--mode", "blank", ...OPERATOR_ARGS, ...extra],
    fixture.home
  );
  assert.equal(created.status, 0, created.stderr);
  return { ...fixture, worktree: created.json.session.worktree };
}

/**
 * A `gh` first on PATH that logs each call's arguments and exits with
 * `exitCode`, so discard's schema-drop request is observed without GitHub.
 */
function ghStub(root, exitCode) {
  const dir = path.join(root, `gh-stub-${Math.random().toString(16).slice(2)}`);
  mkdirSync(dir);
  const log = path.join(dir, "calls.log");
  writeFileSync(path.join(dir, "gh"), `#!/bin/sh\necho "$*" >> "${log}"\nexit ${exitCode}\n`, { mode: 0o755 });
  return {
    env: { PATH: `${dir}${path.delimiter}${process.env.PATH}` },
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
  };
}

function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
}

test("new defaults to blank mode and records the branch's Vercel URLs", (t) => {
  const { home, checkout } = setup(t);
  rememberRepo(home, checkout);
  const missing = runNode(SCRIPT, ["new", "--slug", "no-mode", "--summary", "x", ...OPERATOR_ARGS], home);
  assert.equal(missing.status, 0, missing.json.error);
  assert.equal(missing.json.session.mode, "blank");
  const wrong = runNode(
    SCRIPT,
    ["new", "--slug", "wrong-mode", "--summary", "x", "--mode", "local", ...OPERATOR_ARGS],
    home
  );
  assert.equal(wrong.status, 1);
  assert.match(wrong.json.error, /seeded, blank/);

  const created = runNode(
    SCRIPT,
    ["new", "--slug", "tag-edit", "--summary", "Tag edit", "--mode", "seeded", ...OPERATOR_ARGS],
    home
  );
  assert.equal(created.status, 0, created.stderr);
  assert.equal(created.json.session.mode, "seeded");
  assert.deepEqual(created.json.session.vercel, {
    appUrl: "https://app-stage-git-vibe-tag-edit.preview.closedloop-stage.ai",
    apiUrl: "https://api-stage-git-vibe-tag-edit.preview.closedloop-stage.ai",
    storybookUrl: "https://prototypes-git-vibe-tag-edit.preview.closedloop-stage.ai/storybook",
    lastDeployedCommit: null,
    lastDeployedAt: null,
    deploymentIds: null,
    verifiedAt: null,
  });
  const listed = runNode(SCRIPT, ["list"], home);
  assert.equal(listed.json.sessions[0].mode, "seeded");
  assert.equal(listed.json.sessions[0].liveTicket, null);
});

test("a session started from ISS-12820 binds that issue as its live ticket", (t) => {
  const { home, checkout } = setup(t);
  rememberRepo(home, checkout);
  const existing = runNode(
    SCRIPT,
    ["new", "--slug", "destructive-gate", "--summary", "Destructive gate", "--mode", "seeded", "--ticket", "ISS-12820", ...OPERATOR_ARGS],
    home
  );
  assert.equal(existing.status, 0, existing.stderr);
  assert.equal(existing.json.session.ticket, "ISS-12820");
  assert.equal(existing.json.session.liveTicket, "ISS-12820");
  assert.equal(existing.json.session.liveTicketCreatedBySession, false);
  const cannotPromote = runNode(SCRIPT, ["touch", "--worktree", existing.json.session.worktree,
    "--live-ticket", "ISS-12820", "--created-live-ticket"], home);
  assert.equal(cannotPromote.status, 1);
  assert.match(cannotPromote.json.error, /not a bound existing ticket/);

  const prd = runNode(
    SCRIPT,
    ["new", "--slug", "prd-source", "--summary", "PRD source", "--mode", "seeded", "--ticket", "PRD-729", ...OPERATOR_ARGS],
    home
  );
  assert.equal(prd.status, 0, prd.stderr);
  assert.equal(prd.json.session.ticket, "PRD-729");
  assert.equal(prd.json.session.liveTicket, null);

  const skill = readAssembled(path.join(path.dirname(SCRIPT), "..", "SKILL.md"));
  const ticketWorker = readAssembled(path.join(path.dirname(SCRIPT), "..", "..", "..", "agents", "vibe-ticket-worker.md"));
  assert.match(skill, /When the returned\s+`session\.liveTicket` is the originating issue,[\s\S]*do not dispatch\s+`vibe-ticket-worker`[\s\S]*never queue `create` mode/);
  assert.match(skill, /liveTicketCreatedBySession[\s\S]*leave the bound ticket's status and owner untouched/);
  assert.doesNotMatch(skill, /`vibe-ticket-worker` in `bind` mode/);
  assert.doesNotMatch(ticketWorker, /## Bind mode/);
  assert.match(ticketWorker, /--created-live-ticket/);
});

test("new records the person running the session and refuses to start without them", (t) => {
  const { home, checkout } = setup(t);
  rememberRepo(home, checkout);
  const base = ["new", "--summary", "x", "--mode", "blank"];
  const missing = runNode(SCRIPT, [...base, "--slug", "no-operator"], home);
  assert.equal(missing.status, 1);
  assert.match(missing.json.error, /--operator-id and --operator-email are required/);
  const noEmail = runNode(SCRIPT, [...base, "--slug", "no-email", "--operator-id", "user-operator"], home);
  assert.equal(noEmail.status, 1);
  assert.match(noEmail.json.error, /--operator-email/);
  const badId = runNode(
    SCRIPT,
    [...base, "--slug", "bad-id", "--operator-id", "Sample Operator", "--operator-email", "operator@example.com"],
    home
  );
  assert.equal(badId.status, 1);
  assert.match(badId.json.error, /--operator-id/);
  assert.equal(git(checkout, ["branch", "--list", "vibe/no-operator"], home), "");

  const created = runNode(SCRIPT, [...base, "--slug", "with-operator", ...OPERATOR_ARGS], home);
  assert.equal(created.status, 0, created.stderr);
  const expected = { id: "user-operator", email: "operator@example.com", name: "Sample Operator" };
  assert.deepEqual(created.json.session.operator, expected);
  assert.deepEqual(JSON.parse(readFileSync(recordFile(created.json.session.worktree, home), "utf8")).operator, expected);
  const listed = runNode(SCRIPT, ["list"], home);
  assert.deepEqual(listed.json.sessions[0].operator, expected);

  const nameless = runNode(
    SCRIPT,
    [...base, "--slug", "nameless", "--operator-id", "user-second", "--operator-email", "second+08252026@example.com"],
    home
  );
  assert.deepEqual(nameless.json.session.operator, { id: "user-second", email: "second+08252026@example.com", name: null });
});

test("new warns, records and starts while this conversation's plugin check is outdated and unanswered, and records the answer once given", (t) => {
  const { home, checkout } = setup(t);
  rememberRepo(home, checkout);
  const env = { CLAUDE_CODE_SESSION_ID: "conversation-version", CODEX_THREAD_ID: "" };
  const startup = path.join(home, ".codex", "vibe", "plugin-version", "conversation-version.json");
  bindProvider(home, { conversation: "conversation-version" });
  const { provider } = JSON.parse(readFileSync(startup, "utf8"));
  const outdated = { provider, status: "outdated", versions: "vibe: you have 1.0.84, the latest is 1.0.85", outdated: [{ harness: "codex", plugin: "vibe", installed: "1.0.84", latest: "1.0.85" }] };
  writeJson(startup, outdated);
  const args = ["new", "--slug", "version-gate", "--summary", "x", "--mode", "blank", ...OPERATOR_ARGS];
  const unchosen = runNode(SCRIPT, args, home, env);
  assert.equal(unchosen.status, 0, unchosen.stderr);
  assert.match(unchosen.stderr, /^Warning \[SESSION_VERSION_UNCHOSEN\]: session version-gate starts while plugins are outdated \(vibe: you have 1\.0\.84, the latest is 1\.0\.85\) and the person has not chosen to update or to proceed\. Suggested route: ask the person/m);
  assert.match(unchosen.stderr, /^VIBE_POLICY_ADVISORY \{"code":"SESSION_VERSION_UNCHOSEN".*"recorded":true\}$/m);
  assert.notEqual(git(checkout, ["branch", "--list", "vibe/version-gate"], home), "", "the session starts");
  const unchosenRecord = JSON.parse(readFileSync(recordFile(unchosen.json.session.worktree, home), "utf8"));
  assert.equal(unchosenRecord.pluginVersion, undefined, "an unanswered check is never adopted onto the session as its answer");
  assert.equal(unchosenRecord.provider.state, "bound");

  writeJson(startup, { ...outdated, loadedSkill: loadedSkillEvidence("conversation-version", "claude", PLUGIN_ROOT, "vibe", LoadBasis.HookObserved),
    choice: { choice: "proceed", by: "person", acceptedWorseResults: true } });
  const created = runNode(SCRIPT, [...args.slice(0, 2), "version-chosen", ...args.slice(3)], home, env);
  assert.doesNotMatch(created.stderr, /SESSION_VERSION_UNCHOSEN/);
  assert.equal(created.status, 0, created.stderr);
  const record = JSON.parse(readFileSync(recordFile(created.json.session.worktree, home), "utf8"));
  assert.equal(record.pluginVersion.choice.choice, "proceed");
  assert.equal(record.pluginVersion.choice.acceptedWorseResults, true);
});

test("touch records final-merge mode for the publication main-sync and refuses other values", (t) => {
  const { home, worktree } = newSession(t, "final-merge");
  assert.equal(runNode(SCRIPT, ["show", "--worktree", worktree], home).json.session.mainMerge, undefined);
  assert.equal(runNode(SCRIPT, ["touch", "--worktree", worktree, "--main-merge", "final"], home).json.session.mainMerge, "final");
  assert.equal(runNode(SCRIPT, ["touch", "--worktree", worktree, "--summary", "kept"], home).json.session.mainMerge, "final");
  const refused = runNode(SCRIPT, ["touch", "--worktree", worktree, "--main-merge", "now"], home);
  assert.notEqual(refused.status, 0);
});

test("root handoff records a verified PR head outside the retiring worktree", (t) => {
  const { root, home, worktree } = newSession(t, "retire-pr");
  const branch = git(worktree, ["branch", "--show-current"], home);
  git(worktree, ["push", "-q", "-u", "origin", "HEAD"], home);
  const head = git(worktree, ["rev-parse", "HEAD"], home);
  const bin = path.join(root, "gh-retirement-stub");
  mkdirSync(bin);
  const pr = { number: 42, state: "OPEN", head: { sha: head, ref: branch,
    repo: { full_name: "closedloop-ai/symphony-alpha" } }, base: { repo: { full_name: "closedloop-ai/symphony-alpha" } } };
  writeFileSync(path.join(bin, "gh"), `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(pr)}'\n`, { mode: 0o755 });
  const bad = runNode(SCRIPT, ["touch", "--worktree", worktree, "--status", "handed-off",
    "--pr-repo", "closedloop-ai/symphony-alpha", "--pr-number", "42", "--pr-head", "0".repeat(40)], home,
  { PATH: `${bin}${path.delimiter}${process.env.PATH}` });
  assert.equal(bad.status, 1, "wrong head cannot create a retirement witness");
  const sweepLock = path.join(home, '.codex', 'vibe', 'cleanup', 'sweep.lock');
  mkdirSync(sweepLock, { recursive: true });
  const result = runNode(SCRIPT, ["touch", "--worktree", worktree, "--status", "handed-off",
    "--pr-repo", "closedloop-ai/symphony-alpha", "--pr-number", "42", "--pr-head", head], home,
  { PATH: `${bin}${path.delimiter}${process.env.PATH}` });
  assert.equal(result.status, 0, result.json.error);
  assert.deepEqual(result.json.session.pullRequest, { repo: "closedloop-ai/symphony-alpha", number: 42, head });
  assert.match(result.json.session.retirementWarning, /cleanup sweep holds/,
    'session handoff persists even while the cleanup ledger is busy');
  rmSync(sweepLock, { recursive: true });
  const retried = runNode(SCRIPT, ["touch", "--worktree", worktree, "--status", "handed-off",
    "--pr-repo", "closedloop-ai/symphony-alpha", "--pr-number", "42", "--pr-head", head], home,
  { PATH: `${bin}${path.delimiter}${process.env.PATH}` });
  assert.equal(retried.status, 0, retried.json.error);
  const external = path.join(home, ".codex", "vibe", "cleanup", "records");
  assert.equal(existsSync(external), true, "retirement witness survives worktree removal");
});

test("touch sets the operator on a record written before it existed and keeps it otherwise", (t) => {
  const { home, worktree } = newSession(t, "older");
  const file = recordFile(worktree, home);
  const legacy = JSON.parse(readFileSync(file, "utf8"));
  delete legacy.operator;
  writeFileSync(file, JSON.stringify(legacy));
  const shown = runNode(SCRIPT, ["show", "--worktree", worktree], home);
  assert.equal(shown.json.session.operator, null);

  const kept = runNode(SCRIPT, ["touch", "--worktree", worktree, "--summary", "again"], home);
  assert.equal(kept.json.session.operator, null);
  const partial = runNode(SCRIPT, ["touch", "--worktree", worktree, "--operator-email", "operator@example.com"], home);
  assert.equal(partial.status, 1);
  assert.match(partial.json.error, /--operator-id/);
  const set = runNode(
    SCRIPT,
    ["touch", "--worktree", worktree, "--operator-id", "user-operator", "--operator-email", "operator@example.com"],
    home
  );
  assert.deepEqual(set.json.session.operator, { id: "user-operator", email: "operator@example.com", name: null });
  const later = runNode(SCRIPT, ["touch", "--worktree", worktree, "--live-ticket", "ISS-20"], home);
  assert.deepEqual(later.json.session.operator, { id: "user-operator", email: "operator@example.com", name: null });
});

test("touch records the live ticket, accepts the old --handoff-ticket name, and reads old records", (t) => {
  const { home, worktree } = newSession(t, "live-ticket");
  const set = runNode(SCRIPT, ["touch", "--worktree", worktree, "--live-ticket", "ISS-10"], home);
  assert.equal(set.json.session.liveTicket, "ISS-10");
  const alias = runNode(SCRIPT, ["touch", "--worktree", worktree, "--handoff-ticket", "ISS-11"], home);
  assert.equal(alias.json.session.liveTicket, "ISS-11");
  const bad = runNode(SCRIPT, ["touch", "--worktree", worktree, "--live-ticket", "ticket 11"], home);
  assert.equal(bad.status, 1);
  let listed = runNode(SCRIPT, ["list"], home);
  assert.equal(listed.json.sessions[0].vercel.appUrl, "https://app-stage-git-vibe-live-ticket.preview.closedloop-stage.ai");
  const file = recordFile(worktree, home);
  const legacy = JSON.parse(readFileSync(file, "utf8"));
  for (const key of ["liveTicket", "mode", "vercel", "flagSnapshot", "codexSessions"]) {
    delete legacy[key];
  }
  legacy.handoffTicket = "ISS-12";
  writeFileSync(file, JSON.stringify(legacy));
  listed = runNode(SCRIPT, ["list"], home);
  assert.equal(listed.json.sessions[0].liveTicket, "ISS-12");
  assert.deepEqual([listed.json.sessions[0].mode, listed.json.sessions[0].vercel], [null, null]);
  const touched = runNode(SCRIPT, ["touch", "--worktree", worktree, "--summary", "again"], home);
  assert.equal(touched.json.session.liveTicket, "ISS-12");
  assert.equal("handoffTicket" in JSON.parse(readFileSync(file, "utf8")), false);
});

test("the session plan's PLN and its status sit next to the live ticket, and old records read as none", (t) => {
  const { home, worktree } = newSession(t, "live-plan");
  const created = runNode(SCRIPT, ["show", "--worktree", worktree], home);
  assert.equal(created.json.session.livePlan, null);
  assert.equal(created.json.session.livePlanStatus, null);
  const noPlan = runNode(SCRIPT, ["touch", "--worktree", worktree, "--live-plan-status", "DRAFT"], home);
  assert.equal(noPlan.status, 1);
  const set = runNode(SCRIPT, ["touch", "--worktree", worktree, "--live-ticket", "ISS-40", "--live-plan", "PLN-7",
    "--live-plan-status", "DRAFT"], home);
  assert.equal(set.json.session.liveTicket, "ISS-40");
  assert.equal(set.json.session.livePlan, "PLN-7");
  assert.equal(set.json.session.livePlanStatus, "DRAFT");
  const approved = runNode(SCRIPT, ["touch", "--worktree", worktree, "--live-plan-status", "APPROVED"], home);
  assert.equal(approved.json.session.livePlan, "PLN-7");
  assert.equal(approved.json.session.livePlanStatus, "APPROVED");
  assert.equal(runNode(SCRIPT, ["touch", "--worktree", worktree, "--live-plan", "ISS-41"], home).status, 1);
  assert.equal(runNode(SCRIPT, ["touch", "--worktree", worktree, "--live-plan-status", "IN_REVIEW"], home).status, 1);
  const listed = runNode(SCRIPT, ["list"], home);
  assert.equal(listed.json.sessions[0].livePlan, "PLN-7");
  assert.equal(listed.json.sessions[0].livePlanStatus, "APPROVED");

  const file = recordFile(worktree, home);
  const legacy = JSON.parse(readFileSync(file, "utf8"));
  delete legacy.livePlan;
  delete legacy.livePlanStatus;
  writeFileSync(file, JSON.stringify(legacy));
  const old = runNode(SCRIPT, ["show", "--worktree", worktree], home);
  assert.equal(old.json.session.livePlan, null);
  assert.equal(old.json.session.livePlanStatus, null);
});

function environmentResult(worktree, home, overrides = {}) {
  return {
    requestId: "req-12345678",
    branch: git(worktree, ["rev-parse", "--abbrev-ref", "HEAD"], home),
    mode: "blank",
    headSha: git(worktree, ["rev-parse", "HEAD"], home),
    appUrl: "https://app-stage-git-vibe-deploys.preview.closedloop-stage.ai",
    apiUrl: "https://api-stage-git-vibe-deploys.preview.closedloop-stage.ai",
    storybookUrl: "https://prototypes-git-vibe-deploys.preview.closedloop-stage.ai/storybook/",
    deploymentIds: { app: "dpl_app", api: "dpl_api", storybook: "dpl_sb" },
    verifiedAt: "2026-10-07T03:00:00Z",
    ...overrides,
  };
}

test("environment-result records only a result verified for this request, branch, mode, and HEAD", (t) => {
  const { root, home, worktree } = newSession(t, "deploys");
  const file = path.join(root, "vibe-environment-result.json");
  const record = (extra = []) =>
    runNode(SCRIPT, ["environment-result", "--worktree", worktree, "--file", file, "--request-id", "req-12345678", ...extra], home);

  const head = git(worktree, ["rev-parse", "HEAD"], home);
  const cases = [
    [{ requestId: "req-other-0001" }, /requestId is "req-other-0001", expected "req-12345678"/],
    [{ branch: "vibe/someone-else" }, /branch is/],
    [{ mode: "seeded" }, /mode is "seeded", expected "blank"/],
    [{ headSha: "0".repeat(40) }, new RegExp(`headSha is "${"0".repeat(40)}", expected "${head}"`)],
    [{ appUrl: "http://app.example" }, /appUrl must be an https URL/],
    [{ storybookUrl: undefined }, /storybookUrl must be an https URL/],
    [{ deploymentIds: { app: "dpl_app", api: "dpl_api" } }, /deploymentIds\.storybook/],
    [{ deploymentIds: undefined }, /deploymentIds must name/],
    [{ verifiedAt: "yesterday" }, /verifiedAt must be an ISO/],
    [{ extra: true }, /unknown field "extra"/],
  ];
  for (const [overrides, message] of cases) {
    writeJson(file, environmentResult(worktree, home, overrides));
    const refused = record();
    assert.equal(refused.status, 1, JSON.stringify(overrides));
    assert.match(refused.json.error, message);
  }
  const unchanged = runNode(SCRIPT, ["show", "--worktree", worktree], home);
  assert.equal(unchanged.json.session.vercel.verifiedAt, null);
  assert.equal(unchanged.json.session.vercel.lastDeployedCommit, null);

  writeJson(file, "not json");
  assert.match(record().json.error, /Could not read a JSON environment result/);
  writeJson(file, environmentResult(worktree, home));
  assert.match(
    runNode(SCRIPT, ["environment-result", "--worktree", worktree, "--file", file], home).json.error,
    /--request-id is required/
  );

  const saved = record();
  assert.equal(saved.status, 0, saved.stderr);
  const vercel = saved.json.session.vercel;
  assert.equal(vercel.storybookUrl, "https://prototypes-git-vibe-deploys.preview.closedloop-stage.ai/storybook");
  assert.equal(vercel.appUrl, "https://app-stage-git-vibe-deploys.preview.closedloop-stage.ai");
  assert.equal(vercel.lastDeployedCommit, head);
  assert.ok(Date.parse(vercel.lastDeployedAt));
  assert.deepEqual(vercel.deploymentIds, { app: "dpl_app", api: "dpl_api", storybook: "dpl_sb" });
  assert.equal(vercel.verifiedAt, "2026-10-07T03:00:00Z");
});

test("flag-snapshot saves a snapshot that matches the contract and refuses one that does not", (t) => {
  const { root, home, worktree } = newSession(t, "flags");
  const file = path.join(root, "snapshot.json");
  writeJson(file, {
    takenAt: "2026-10-06T15:00:00.000Z",
    distinctId: "user_abc",
    orgId: "org-1",
    flags: { "zeta-flag": false, "alpha-flag": true, "beta-test": "variant-b" },
  });
  const saved = runNode(SCRIPT, ["flag-snapshot", "--worktree", worktree, "--file", file], home);
  assert.equal(saved.status, 0, saved.stderr);
  assert.deepEqual(
    { ...saved.json.session.flagSnapshot, file: undefined },
    { takenAt: "2026-10-06T15:00:00.000Z", distinctId: "user_abc", orgId: "org-1", flagCount: 3, file: undefined }
  );
  const stored = JSON.parse(readFileSync(saved.json.session.flagSnapshot.file, "utf8"));
  assert.deepEqual(Object.keys(stored.flags), ["alpha-flag", "beta-test", "zeta-flag"]);
  const listed = runNode(SCRIPT, ["list"], home);
  assert.equal(listed.json.sessions[0].flagSnapshotTakenAt, "2026-10-06T15:00:00.000Z");

  const tooMany = Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [`flag-${i}`, true]));
  const invalid = [
    [{ takenAt: "yesterday", distinctId: "u", flags: {} }, /takenAt/],
    [{ takenAt: "2026-10-06T15:00:00Z", distinctId: "", flags: {} }, /distinctId/],
    [{ takenAt: "2026-10-06T15:00:00Z", distinctId: "u", flags: { a: 1 } }, /flag "a"/],
    [{ takenAt: "2026-10-06T15:00:00Z", distinctId: "u", flags: {}, extra: 1 }, /unknown field "extra"/],
    [{ takenAt: "2026-10-06T15:00:00Z", distinctId: "u", flags: tooMany }, /at most 1000/],
    [{ takenAt: "2026-10-06T15:00:00Z", distinctId: "u", flags: { [`k${"x".repeat(150)}`]: "v".repeat(200), ...Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`${"y".repeat(150)}${i}`, "v".repeat(200)])) } }, /under 65536/],
    ["not json", /Could not read/],
  ];
  for (const [value, message] of invalid) {
    writeJson(file, value);
    const result = runNode(SCRIPT, ["flag-snapshot", "--worktree", worktree, "--file", file], home);
    assert.equal(result.status, 1, String(message));
    assert.match(result.json.error, message);
  }
  const unchanged = runNode(SCRIPT, ["show", "--worktree", worktree], home);
  assert.equal(unchanged.json.session.flagSnapshot.flagCount, 3);

  // ISS-12135 bug 43: taken once; only a flag refresh (--replace) retakes it.
  writeJson(file, { takenAt: "2026-10-07T07:45:00.000Z", distinctId: "user_abc", flags: { "only-flag": true } });
  const retaken = runNode(SCRIPT, ["flag-snapshot", "--worktree", worktree, "--file", file], home);
  assert.equal(retaken.status, 1);
  assert.match(retaken.json.error, /already has a flag snapshot \(taken 2026-10-06T15:00:00\.000Z\)/);
  const kept = runNode(SCRIPT, ["show", "--worktree", worktree], home);
  assert.equal(kept.json.session.flagSnapshot.takenAt, "2026-10-06T15:00:00.000Z");
  const refreshed = runNode(SCRIPT, ["flag-snapshot", "--worktree", worktree, "--file", file, "--replace"], home);
  assert.equal(refreshed.status, 0, refreshed.stderr);
  assert.equal(refreshed.json.session.flagSnapshot.takenAt, "2026-10-07T07:45:00.000Z");
  assert.equal(refreshed.json.session.flagSnapshot.flagCount, 1);
});

function writeRollout(codexHome, day, id, meta) {
  const [year, month, date] = day.split("-");
  const file = path.join(codexHome, "sessions", year, month, date, `rollout-${day}T10-00-00-${id}.jsonl`);
  const payload = { id, session_id: meta.root ?? id, timestamp: `${day}T10:00:00.000Z`, base_instructions: { text: "x".repeat(70_000) }, ...meta.payload };
  writeJson(file, `${JSON.stringify({ type: "session_meta", payload })}\n${JSON.stringify({ type: "event" })}\n`);
}

test("list shows each session's flag keys per surface and the person's approval of each proposed key", (t) => {
  const { root, home, worktree } = newSession(t, "flag-keys");
  const file = path.join(root, "flag-keys.json");
  writeJson(file, { surfaces: [{ surface: "Branches list", hosts: ["web"], keys: [
    { key: "labs-nav-section", origin: "existing", readAt: ["apps/app/page.tsx"] },
    { key: "branches-list-v2", origin: "new", reason: "net-new-screen", repoRule: "A flag is required for a net-new screen.", source: "PRD-729: a new screen" },
  ] }] });
  const saved = runNode(FLAG_KEYS, ["record", "--worktree", worktree, "--file", file], home);
  assert.equal(saved.status, 0, saved.stderr);
  const listed = runNode(SCRIPT, ["list"], home);
  assert.deepEqual(listed.json.sessions.find((session) => session.slug === "flag-keys").flagKeys, [
    { surface: "Branches list", hosts: ["web"], keys: [
      { key: "labs-nav-section", origin: "existing" },
      { key: "branches-list-v2", origin: "new", approval: "pending" },
    ] },
  ]);
});

test("codex-sessions records this thread and every subagent it spawned, nested ones included", (t) => {
  const { root, home, worktree } = newSession(t, "sessions");
  const codexHome = path.join(root, "codex-home");
  const today = new Date().toISOString().slice(0, 10);
  const orchestrator = "01a11209-54a0-72c0-8255-68692884c10f";
  writeRollout(codexHome, today, orchestrator, { payload: { source: "vscode" } });
  writeRollout(codexHome, today, "child-aaaaaaaa", {
    root: orchestrator,
    payload: { parent_thread_id: orchestrator, agent_role: "vibe-change-worker", agent_nickname: "Change" },
  });
  writeRollout(codexHome, today, "grandchild-bbbbbbbb", {
    root: orchestrator,
    payload: { source: { subagent: { thread_spawn: { parent_thread_id: "child-aaaaaaaa", agent_role: "design-system-steward" } } } },
  });
  writeRollout(codexHome, today, "stranger-cccccccc", { payload: { parent_thread_id: "someone-else-1234" } });
  writeRollout(codexHome, "2020-01-01", "ancient-dddddddd", { payload: { parent_thread_id: orchestrator } });

  const env = { CODEX_HOME: codexHome, CODEX_THREAD_ID: orchestrator };
  const result = runNode(SCRIPT, ["codex-sessions", "--worktree", worktree], home, env);
  assert.equal(result.status, 0, result.stderr);
  const sessions = result.json.session.codexSessions;
  assert.deepEqual(sessions.orchestrators.map((entry) => entry.id), [orchestrator]);
  assert.deepEqual(
    sessions.subagents.map((entry) => [entry.id, entry.parentId, entry.role]),
    [
      ["child-aaaaaaaa", orchestrator, "vibe-change-worker"],
      ["grandchild-bbbbbbbb", "child-aaaaaaaa", "design-system-steward"],
    ]
  );

  // A resumed session in a second thread adds an orchestrator, keeping the first.
  const again = runNode(SCRIPT, ["codex-sessions", "--worktree", worktree, "--thread", "second-thread-1234"], home, env);
  assert.deepEqual(again.json.session.codexSessions.orchestrators.map((entry) => entry.id), [orchestrator, "second-thread-1234"]);

  const missing = runNode(SCRIPT, ["codex-sessions", "--worktree", worktree], home, { CODEX_HOME: codexHome, CODEX_THREAD_ID: "" });
  assert.equal(missing.status, 1);
  assert.match(missing.json.error, /CODEX_THREAD_ID/);
});

test("a Claude orchestrator records its actual transcript identity without inventing a Codex thread", (t) => {
  const { home, worktree } = newSession(t, "claude-orchestrator");
  const id = "36ee02c3-2de3-45a8-8c33-ae3e5302f554";
  const transcriptDir = path.join(home, ".claude", "projects", "-tmp-vibe-orchestrator");
  mkdirSync(transcriptDir, { recursive: true });
  const transcript = path.join(transcriptDir, `${id}.jsonl`);
  writeFileSync(transcript, `${JSON.stringify({ type: "user", sessionId: id, message: "start" })}\n`);
  const saved = runNode(SCRIPT, ["claude-sessions", "--worktree", worktree, "--transcript", transcript], home);
  assert.equal(saved.status, 0, saved.stderr);
  assert.deepEqual(saved.json.session.claudeSessions.orchestrators.map((entry) => entry.id), [id]);
  assert.deepEqual(saved.json.session.codexSessions.orchestrators, []);
  const rendered = runNode(SCRIPT, ["ticket-sections", "--worktree", worktree], home);
  assert.ok(rendered.json.markdown.includes(`Claude Code session (orchestrator): ` + "`" + id + "`"));

  const wrong = path.join(transcriptDir, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl");
  writeFileSync(wrong, `${JSON.stringify({ type: "user", sessionId: id })}\n`);
  const rejected = runNode(SCRIPT, ["claude-sessions", "--worktree", worktree, "--transcript", wrong], home);
  assert.equal(rejected.status, 1);
  assert.deepEqual(runNode(SCRIPT, ["show", "--worktree", worktree], home).json.session.claudeSessions.orchestrators.map((entry) => entry.id), [id]);
});

test("ticket-sections renders the record's sections and marks what is still pending", (t) => {
  const { root, home, worktree } = newSession(t, "sections");
  const pending = runNode(SCRIPT, ["ticket-sections", "--worktree", worktree], home);
  assert.equal(pending.status, 0, pending.stderr);
  assert.match(pending.json.markdown, /## Environment\n/);
  assert.match(pending.json.markdown, /- Data: blank \(no data\)/);
  assert.match(pending.json.markdown, /- Last deployed: Pending\./);
  assert.match(pending.json.markdown, /## Production flag snapshot\n\nPending\./);
  assert.match(pending.json.markdown, /## Sessions\n\nPending\./);

  const file = path.join(root, "snapshot.json");
  writeJson(file, { takenAt: "2026-10-06T15:00:00Z", distinctId: "user_abc", flags: { "b-flag": "test", "a-flag": false } });
  runNode(SCRIPT, ["flag-snapshot", "--worktree", worktree, "--file", file], home);
  runNode(SCRIPT, ["codex-sessions", "--worktree", worktree, "--thread", "thread-12345678"], home, { CODEX_HOME: path.join(root, "none") });
  const unverified = runNode(SCRIPT, ["ticket-sections", "--worktree", worktree], home);
  assert.match(unverified.json.markdown, /- App: Pending\.\n- API: Pending\.\n- Storybook: Pending\./);
  assert.doesNotMatch(unverified.json.markdown, /preview\.closedloop-stage\.ai/);

  const resultFile = path.join(root, "vibe-environment-result.json");
  writeJson(resultFile, environmentResult(worktree, home, {
    appUrl: "https://app-stage-git-vibe-sections.preview.closedloop-stage.ai",
  }));
  const recorded = runNode(
    SCRIPT,
    ["environment-result", "--worktree", worktree, "--file", resultFile, "--request-id", "req-12345678"],
    home
  );
  assert.equal(recorded.status, 0, recorded.stderr);
  const keysPending = runNode(SCRIPT, ["ticket-sections", "--worktree", worktree], home);
  assert.match(keysPending.json.markdown, /### Keys to see this work\n\nPending\./);
  const keysFile = path.join(root, "flag-keys.json");
  writeJson(keysFile, { surfaces: [{ surface: "Sections", hosts: ["web"], keys: [{ key: "a-flag", origin: "existing", readAt: ["apps/app/a.tsx"] }] }] });
  runNode(FLAG_KEYS, ["record", "--worktree", worktree, "--file", keysFile], home);
  const filled = runNode(SCRIPT, ["ticket-sections", "--worktree", worktree], home);
  assert.doesNotMatch(filled.json.markdown, /Pending\./);
  assert.match(filled.json.markdown, /\| Sections \| web \| `a-flag` \| existing key \| on main \| false \|/);
  assert.match(filled.json.markdown, /\| `a-flag` \| false \|\n\| `b-flag` \| `test` \|/);
  assert.match(filled.json.markdown, /as PostHog user `user_abc`\. 2 flags\./);
  assert.match(filled.json.markdown, /- Codex session \(orchestrator\): `thread-12345678`/);
  assert.match(filled.json.markdown, /- App: https:\/\/app-stage-git-vibe-sections\.preview\.closedloop-stage\.ai\/sign-in\n/);
  assert.match(filled.json.markdown, new RegExp(`- Last deployed: \`${git(worktree, ["rev-parse", "HEAD"], home).slice(0, 10)}\``));
});

test("ticket-sections names the branch's current base after the session merges main", (t) => {
  const { home, checkout, worktree } = newSession(t, "merged");
  const started = git(worktree, ["rev-parse", "HEAD"], home);
  const before = runNode(SCRIPT, ["ticket-sections", "--worktree", worktree], home);
  assert.match(before.json.markdown, new RegExp(`\\(base: origin/main at \`${started.slice(0, 10)}\`\\)`));

  // Main moves on, and the session merges it (ISS-12135).
  writeFileSync(path.join(checkout, "later.md"), "later\n");
  git(checkout, ["add", "-A"], home);
  git(checkout, ["commit", "--quiet", "-m", "later on main"], home);
  git(checkout, ["push", "--quiet", "origin", "main"], home);
  const moved = git(checkout, ["rev-parse", "HEAD"], home);
  git(worktree, ["fetch", "--quiet", "origin", "main"], home);
  git(worktree, ["merge", "--quiet", "--no-edit", "origin/main"], home);

  const after = runNode(SCRIPT, ["ticket-sections", "--worktree", worktree], home);
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.json.markdown, new RegExp(`\\(base: origin/main at \`${moved.slice(0, 10)}\`\\)`));
  assert.notEqual(moved, started);
});

test("dispatch-inputs writes the request workflow's inputs with a fresh request id", (t) => {
  const { root, home, worktree, beforeCleanup } = newSession(t, "dispatch");
  const out = path.join(root, "out", "inputs.json");
  const noSnapshot = runNode(SCRIPT, ["dispatch-inputs", "--worktree", worktree, "--out", out], home);
  assert.equal(noSnapshot.status, 1);
  assert.match(noSnapshot.json.error, /no flag snapshot/);

  const snapshotFile = path.join(root, "snapshot.json");
  writeJson(snapshotFile, { takenAt: "2026-10-06T15:00:00Z", distinctId: "user_abc", flags: { "it's-quoted": true } });
  runNode(SCRIPT, ["flag-snapshot", "--worktree", worktree, "--file", snapshotFile], home);
  const admission = mainSyncAdmission(worktree, home, root);
  beforeCleanup(admission.finish);
  const request = (extra = []) => admission.run(["dispatch-inputs", "--worktree", worktree, "--out", out, ...extra]);

  const blank = request();
  assert.equal(blank.status, 0, blank.stderr);
  assert.equal(blank.json.workflow, "vibe-environment-dispatch.yml");
  assert.equal(blank.json.ref, "main");
  assert.match(blank.json.requestId, /^[A-Za-z0-9-]{8,64}$/);
  assert.equal(blank.json.runTitle, `Vibe environment vibe/dispatch (${blank.json.requestId})`);
  const blankInputs = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual(Object.keys(blankInputs).sort(), ["branch", "flag_snapshot", "mode", "request_id"]);
  assert.equal(blankInputs.branch, "vibe/dispatch");
  assert.equal(blankInputs.mode, "blank");
  assert.equal(blankInputs.request_id, blank.json.requestId);
  assert.deepEqual(JSON.parse(blankInputs.flag_snapshot).flags, { "it's-quoted": true });

  const again = request();
  assert.notEqual(again.json.requestId, blank.json.requestId);

  // ISS-12135 bug 43: keep_flag_snapshot only when asked for, as a string,
  // and "true" only after the previous request published a verified result.
  const keepInput = (keep) => {
    const result = request(["--keep-flag-snapshot", keep]);
    assert.equal(result.status, 0, result.stderr);
    return { requestId: result.json.requestId, sent: JSON.parse(readFileSync(out, "utf8")).keep_flag_snapshot };
  };
  assert.equal(keepInput("false").sent, "false");
  const unverified = keepInput("true");
  assert.equal(unverified.sent, "false", "no request has published a result yet");
  const resultFile = path.join(root, "result.json");
  writeJson(resultFile, environmentResult(worktree, home, { requestId: unverified.requestId, branch: "vibe/dispatch" }));
  const recorded = runNode(
    SCRIPT,
    ["environment-result", "--worktree", worktree, "--file", resultFile, "--request-id", unverified.requestId],
    home
  );
  assert.equal(recorded.status, 0, recorded.stderr);
  const afterVerified = keepInput("true");
  assert.equal(afterVerified.sent, "true");
  assert.equal(keepInput("true").sent, "false", "the previous request has not published a result");
  const badKeep = request(["--keep-flag-snapshot", "yes"]);
  assert.equal(badKeep.status, 1);
  assert.match(badKeep.json.error, /--keep-flag-snapshot must be true or false/);

  const blankWithEmail = request(["--person-email", "operator@example.com"]);
  assert.equal(blankWithEmail.status, 1);
  assert.match(blankWithEmail.json.error, /only with a Desktop auth claim/);

  runNode(SCRIPT, ["touch", "--worktree", worktree, "--mode", "seeded", ...OPERATOR_ARGS], home);
  const noEmail = request();
  assert.equal(noEmail.status, 1);
  assert.match(noEmail.json.error, /--person-email/);

  const seeded = request(["--person-email", "operator@example.com"]);
  assert.equal(seeded.status, 0, seeded.stderr);
  const seededInputs = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(seededInputs.mode, "seeded");
  assert.equal(seededInputs.person_email, "operator@example.com");
  assert.equal("clerk_org_id" in seededInputs, false);

  const badOrgChoice = runNode(SCRIPT, ["touch", "--worktree", worktree, "--environment-org", "Acme"], home);
  assert.equal(badOrgChoice.status, 1);
  assert.match(badOrgChoice.json.error, /org_/);
  runNode(SCRIPT, ["touch", "--worktree", worktree, "--environment-org", "org_2abc"], home);
  const chosenOrg = request(["--person-email", "operator@example.com"]);
  assert.equal(chosenOrg.status, 0, chosenOrg.stderr);
  const chosenInputs = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(chosenInputs.clerk_org_id, "org_2abc");
  assert.ok(Object.values(chosenInputs).every((value) => typeof value === "string"));
});

test("desktop-auth saves the profile's auth claim and every later request sends it", (t) => {
  const { root, home, worktree, beforeCleanup } = newSession(t, "desktop");
  const snapshotFile = path.join(root, "snapshot.json");
  writeJson(snapshotFile, { takenAt: "2026-10-06T15:00:00Z", distinctId: "user_abc", flags: {} });
  runNode(SCRIPT, ["flag-snapshot", "--worktree", worktree, "--file", snapshotFile], home);
  const out = path.join(root, "inputs.json");
  const admission = mainSyncAdmission(worktree, home, root);
  beforeCleanup(admission.finish);
  const request = (extra = []) => admission.run(["dispatch-inputs", "--worktree", worktree, "--out", out, ...extra]);
  request();
  assert.equal("desktop_auth" in JSON.parse(readFileSync(out, "utf8")), false);

  const claimFile = path.join(root, "claim.json");
  for (const [claim, message] of [
    [{ refreshTokenHash: "h", publicKeySpki: "k" }, /gatewayId/],
    [{ refreshTokenHash: "h", publicKeySpki: "k", gatewayId: "g", refreshToken: "secret" }, /unknown field "refreshToken"/],
  ]) {
    writeJson(claimFile, claim);
    const refused = runNode(SCRIPT, ["desktop-auth", "--worktree", worktree, "--file", claimFile], home);
    assert.equal(refused.status, 1);
    assert.match(refused.json.error, message);
  }

  writeJson(claimFile, { gatewayId: "gw-1", publicKeySpki: "MIIB", refreshTokenHash: "abc123" });
  const saved = runNode(SCRIPT, ["desktop-auth", "--worktree", worktree, "--file", claimFile], home);
  assert.equal(saved.status, 0, saved.stderr);
  assert.ok(Date.parse(saved.json.session.desktopAuthSavedAt));

  const blankNoEmail = request();
  assert.equal(blankNoEmail.status, 1);
  assert.match(blankNoEmail.json.error, /Desktop auth claim needs --person-email/);

  const blank = request(["--person-email", "operator@example.com"]);
  assert.equal(blank.status, 0, blank.stderr);
  const blankInputs = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual(Object.keys(blankInputs).sort(), [
    "branch",
    "desktop_auth",
    "flag_snapshot",
    "mode",
    "person_email",
    "request_id",
  ]);
  assert.equal(blankInputs.mode, "blank");
  assert.equal(blankInputs.person_email, "operator@example.com");
  assert.deepEqual(JSON.parse(blankInputs.desktop_auth), {
    refreshTokenHash: "abc123",
    publicKeySpki: "MIIB",
    gatewayId: "gw-1",
  });

  // The option's earlier name still records the org.
  runNode(SCRIPT, ["touch", "--worktree", worktree, "--clerk-org-id", "org_2abc"], home);
  const stored = JSON.parse(readFileSync(path.join(git(worktree, ["rev-parse", "--absolute-git-dir"], home), "vibe-session.json"), "utf8"));
  assert.deepEqual([stored.environmentOrgId, stored.clerkOrgId], ["org_2abc", "org_2abc"], "an older vibe still reads the org under its earlier field");
  const blankOrg = request(["--person-email", "operator@example.com"]);
  assert.equal(blankOrg.status, 1);
  assert.match(blankOrg.json.error, /environment org is only sent for a seeded session/);

  runNode(SCRIPT, ["touch", "--worktree", worktree, "--mode", "seeded"], home);
  const seeded = request(["--person-email", "operator@example.com"]);
  assert.equal(seeded.status, 0, seeded.stderr);
  const seededInputs = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(seededInputs.person_email, "operator@example.com");
  assert.equal(seededInputs.clerk_org_id, "org_2abc");
  assert.ok("desktop_auth" in seededInputs);
});

test("discard reports what would be lost, then requests the schema drop and deletes the pushed branch everywhere so the slug can be reused", (t) => {
  const { checkout, home, root, worktree } = newSession(t, "throw-away");
  const gh = ghStub(root, 0);
  runNode(SCRIPT, ["touch", "--worktree", worktree, "--live-ticket", "ISS-30", "--created-live-ticket"], home);
  git(worktree, ["push", "--quiet", "-u", "origin", "vibe/throw-away"], home);
  writeFileSync(path.join(worktree, "draft.txt"), "unsaved\n");

  const preview = runNode(SCRIPT, ["discard", "--worktree", worktree], home, gh.env);
  assert.equal(preview.status, 0, preview.stderr);
  assert.deepEqual(gh.calls(), []);
  assert.equal(preview.json.discarded, false);
  assert.equal(preview.json.wouldLose.pushed, true);
  assert.equal(preview.json.wouldLose.liveTicket, "ISS-30");
  assert.deepEqual(preview.json.wouldLose.operator, { id: "user-operator", email: "operator@example.com", name: "Sample Operator" });
  assert.deepEqual(preview.json.wouldLose.uncommittedFiles, ["draft.txt"]);
  assert.notEqual(git(checkout, ["ls-remote", "--heads", "origin", "vibe/throw-away"], home), "");

  const done = runNode(SCRIPT, ["discard", "--worktree", worktree, "--confirm"], home, gh.env);
  assert.equal(done.status, 0, done.stderr);
  assert.equal(done.json.discarded, true);
  assert.equal(done.json.remoteBranchDeleted, true);
  assert.equal(done.json.schemaCleanupRequested, true);
  assert.deepEqual(gh.calls(), [
    "workflow run cleanup-preview-schemas.yml --repo closedloop-ai/symphony-alpha --ref main -f branch=vibe/throw-away",
  ]);
  assert.equal(done.json.wouldLose.liveTicket, "ISS-30");
  assert.deepEqual(done.json.cancelEvidence, { discarded: true, branch: "vibe/throw-away", liveTicket: "ISS-30",
    liveTicketCreatedBySession: true, operatorId: "user-operator", operatorEmail: "operator@example.com" });
  assert.equal(git(checkout, ["ls-remote", "--heads", "origin", "vibe/throw-away"], home), "");
  assert.equal(git(checkout, ["branch", "--list", "vibe/throw-away"], home), "");
  assert.deepEqual(runNode(SCRIPT, ["list"], home).json.sessions, []);

  const again = runNode(
    SCRIPT,
    ["new", "--slug", "throw-away", "--summary", "again", "--mode", "blank", ...OPERATOR_ARGS],
    home
  );
  assert.equal(again.status, 0, again.stderr);
});

test("discard leaves a pre-existing bound ticket untouched", (t) => {
  const { checkout, home, root, worktree } = newSession(t, "bound-ticket", ["--ticket", "ISS-12820"]);
  const gh = ghStub(root, 0);
  const preview = runNode(SCRIPT, ["discard", "--worktree", worktree], home, gh.env);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(preview.json.wouldLose.liveTicket, "ISS-12820");
  assert.equal(preview.json.wouldLose.liveTicketCreatedBySession, false);
  const done = runNode(SCRIPT, ["discard", "--worktree", worktree, "--confirm"], home, gh.env);
  assert.equal(done.status, 0, done.stderr);
  assert.equal(done.json.discarded, true);
  assert.equal("cancelEvidence" in done.json, false);
  assert.deepEqual(gh.calls(), []);
  assert.equal(git(checkout, ["branch", "--list", "vibe/bound-ticket"], home), "");
});

test("discard keeps the session when the schema drop cannot be requested", (t) => {
  const { checkout, home, root, worktree } = newSession(t, "kept");
  git(worktree, ["push", "--quiet", "-u", "origin", "vibe/kept"], home);
  const gh = ghStub(root, 1);

  const failed = runNode(SCRIPT, ["discard", "--worktree", worktree, "--confirm"], home, gh.env);
  assert.equal(failed.status, 1);
  assert.equal(gh.calls().length, 1);
  assert.notEqual(git(checkout, ["ls-remote", "--heads", "origin", "vibe/kept"], home), "");
  assert.notEqual(git(checkout, ["branch", "--list", "vibe/kept"], home), "");
  assert.ok(existsSync(worktree));
  assert.equal("cancelEvidence" in failed.json, false);
});

test("discard independently refuses a missing private record, wrong branch or deleting its execution root", (t) => {
  const { home, worktree } = newSession(t, "discard-owned");
  const file = recordFile(worktree, home);
  const record = readFileSync(file, "utf8");
  rmSync(file);
  const missing = runNode(SCRIPT, ["discard", "--worktree", worktree, "--confirm"], home);
  assert.equal(missing.status, 1);
  assert.match(missing.json.error, /No vibe session record/);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(record), branch: "vibe/other" }));
  const wrong = runNode(SCRIPT, ["discard", "--worktree", worktree, "--confirm"], home);
  assert.equal(wrong.status, 1);
  assert.match(wrong.json.error, /matching private branch record/);
  writeFileSync(file, record);
  const ownRoot = spawnSync(process.execPath, [SCRIPT, "discard", "--worktree", worktree, "--confirm"],
    { cwd: worktree, env: { ...process.env, HOME: home }, encoding: "utf8" });
  assert.equal(ownRoot.status, 1);
  assert.match(JSON.parse(ownRoot.stdout).error, /retained checkout/);
  assert.ok(existsSync(worktree));
});

test("discard deletes an unpushed session's local branch and never discards a handed-off one", (t) => {
  const { checkout, home, root, worktree } = newSession(t, "local-only");
  const gh = ghStub(root, 0);
  const done = runNode(SCRIPT, ["discard", "--worktree", worktree, "--confirm"], home, gh.env);
  assert.equal(done.status, 0, done.stderr);
  assert.equal(done.json.remoteBranchDeleted, false);
  assert.equal(done.json.schemaCleanupRequested, false);
  assert.deepEqual(gh.calls(), []);
  assert.equal(git(checkout, ["branch", "--list", "vibe/local-only"], home), "");

  const created = runNode(
    SCRIPT,
    ["new", "--slug", "handed", "--summary", "handed", "--mode", "blank", ...OPERATOR_ARGS],
    home
  );
  const handed = created.json.session.worktree;
  runNode(SCRIPT, ["touch", "--worktree", handed, "--status", "handed-off"], home);
  for (const args of [[], ["--confirm"]]) {
    const refused = runNode(SCRIPT, ["discard", "--worktree", handed, ...args], home);
    assert.equal(refused.status, 1);
    assert.match(refused.json.error, /handed off/);
  }
  assert.notEqual(git(checkout, ["branch", "--list", "vibe/handed"], home), "");
});

const BRIDGE_TOKEN_A = "A".repeat(43);
const BRIDGE_TOKEN_B = "b-_9".repeat(11);
const bridgeUrl = (port, token) =>
  `http://127.0.0.1:${port}/design-system/browser.html?closedloopBridgeToken=${token}`;

function exitedPid() {
  const child = spawnSync(process.execPath, ["-e", ""]);
  return child.pid;
}

test("desktop-launched records the running launch and its Desktop tab URL, and desktop-tab hands it out only while it runs", (t) => {
  const { root, home, worktree } = newSession(t, "desktop-tab");
  const before = runNode(SCRIPT, ["desktop-tab", "--worktree", worktree], home);
  assert.equal(before.status, 0, before.stderr);
  assert.deepEqual([before.json.running, before.json.url], [false, null]);

  runNode(SCRIPT, ["touch", "--worktree", worktree, "--stack", JSON.stringify({ storybookUrl: "http://localhost:6100", storybookPid: 42 })], home);
  const log = path.join(root, "vibe-desktop.log");
  writeFileSync(
    log,
    [
      "[vibe-profile] launching Desktop against https://api-stage-git-vibe-desktop-tab.preview.closedloop-stage.ai",
      `Desktop browser URL: ${bridgeUrl(50425, BRIDGE_TOKEN_A)}`,
      "[ELIFECYCLE] Command failed with exit code 143.",
      `Desktop browser URL: ${bridgeUrl(51229, BRIDGE_TOKEN_B)}`,
      "[startup][11:00:28.789] Desktop window visible reason=app-mounted",
      "",
    ].join("\n")
  );
  const launched = runNode(SCRIPT, ["desktop-launched", "--worktree", worktree, "--pid", String(process.pid), "--log", log], home);
  assert.equal(launched.status, 0, launched.stderr);
  assert.deepEqual(launched.json.session.stack, {
    storybookUrl: "http://localhost:6100",
    storybookPid: 42,
    desktopPid: process.pid,
    desktopLog: log,
    desktopBrowserUrl: bridgeUrl(51229, BRIDGE_TOKEN_B),
  });
  assert.equal(statSync(recordFile(worktree, home)).mode & 0o777, 0o600);

  const open = runNode(SCRIPT, ["desktop-tab", "--worktree", worktree], home);
  assert.deepEqual([open.json.running, open.json.url], [true, bridgeUrl(51229, BRIDGE_TOKEN_B)]);

  const sections = runNode(SCRIPT, ["ticket-sections", "--worktree", worktree], home);
  assert.equal(sections.status, 0, JSON.stringify(sections.json));
  assert.equal(sections.json.markdown.includes(BRIDGE_TOKEN_B), false);

  runNode(SCRIPT, ["desktop-launched", "--worktree", worktree, "--pid", String(exitedPid()), "--log", log], home);
  const quit = runNode(SCRIPT, ["desktop-tab", "--worktree", worktree], home);
  assert.deepEqual([quit.json.running, quit.json.url], [false, null]);

  runNode(SCRIPT, ["desktop-launched", "--worktree", worktree, "--pid", String(process.pid), "--log", log], home);
  runNode(SCRIPT, ["touch", "--worktree", worktree, "--stack", "{}"], home);
  const stopped = runNode(SCRIPT, ["desktop-tab", "--worktree", worktree], home);
  assert.deepEqual([stopped.json.running, stopped.json.url], [false, null]);
});

test("desktop-launched refuses a log that is not a started launch or has a bad tab URL, and a bad pid, and keeps the stack", (t) => {
  const { root, home, worktree } = newSession(t, "desktop-refused");
  runNode(SCRIPT, ["touch", "--worktree", worktree, "--stack", JSON.stringify({ storybookPid: 7 })], home);
  const log = path.join(root, "vibe-desktop.log");
  for (const [text, message] of [
    ["[vibe-profile] launching Desktop against https://api.example\n", /neither a "Desktop browser URL:" line nor "Desktop window visible"/],
    [`Desktop browser URL: ${bridgeUrl(5173, BRIDGE_TOKEN_A).replace("127.0.0.1", "example.com")}\n`, /not a loopback/],
    [`Desktop browser URL: ${bridgeUrl(5173, "short")}\n`, /not a loopback/],
    [`Desktop browser URL: ${bridgeUrl(5173, BRIDGE_TOKEN_A).replace("browser.html", "index.html")}\n`, /not a loopback/],
    [`Desktop browser URL: ${bridgeUrl(5173, BRIDGE_TOKEN_A).replace("http:", "https:")}\n`, /not a loopback/],
    ["Desktop browser URL: not-a-url\n", /is not a URL/],
  ]) {
    writeFileSync(log, text);
    const refused = runNode(SCRIPT, ["desktop-launched", "--worktree", worktree, "--pid", "123", "--log", log], home);
    assert.equal(refused.status, 1);
    assert.match(refused.json.error, message);
  }
  writeFileSync(log, `Desktop browser URL: ${bridgeUrl(5173, BRIDGE_TOKEN_A)}\n`);
  for (const pid of ["0", "12.5", "abc"]) {
    const refused = runNode(SCRIPT, ["desktop-launched", "--worktree", worktree, "--pid", pid, "--log", log], home);
    assert.equal(refused.status, 1);
    assert.match(refused.json.error, /--pid must be/);
  }
  const missing = runNode(SCRIPT, ["desktop-launched", "--worktree", worktree, "--pid", "123", "--log", path.join(root, "nope.log")], home);
  assert.equal(missing.status, 1);
  assert.match(missing.json.error, /Could not read the Desktop launch log/);
  const shown = runNode(SCRIPT, ["show", "--worktree", worktree], home);
  assert.deepEqual(shown.json.session.stack, { storybookPid: 7 });
});

test("desktop-launched records a launch that predates the tab as a running window with no URL", (t) => {
  const { root, home, worktree } = newSession(t, "desktop-window");
  const log = path.join(root, "vibe-desktop.log");
  writeFileSync(log, `Desktop browser URL: ${bridgeUrl(50425, BRIDGE_TOKEN_A)}\n`);
  runNode(SCRIPT, ["desktop-launched", "--worktree", worktree, "--pid", String(process.pid), "--log", log], home);

  writeFileSync(log, "[vibe-profile] launching Desktop\n[startup][10:00:00.000] Desktop window visible reason=app-mounted\n");
  const launched = runNode(SCRIPT, ["desktop-launched", "--worktree", worktree, "--pid", String(process.pid), "--log", log], home);
  assert.equal(launched.status, 0, launched.stderr);
  assert.deepEqual(launched.json.session.stack, { desktopPid: process.pid, desktopLog: log, desktopBrowserUrl: null });

  const tab = runNode(SCRIPT, ["desktop-tab", "--worktree", worktree], home);
  assert.deepEqual([tab.json.running, tab.json.url], [true, null]);

  runNode(SCRIPT, ["desktop-launched", "--worktree", worktree, "--pid", String(exitedPid()), "--log", log], home);
  const quit = runNode(SCRIPT, ["desktop-tab", "--worktree", worktree], home);
  assert.deepEqual([quit.json.running, quit.json.url], [false, null]);
});

test("sessions carry no scope, and a record written with the retired draft scope drops it", (t) => {
  const { home, worktree } = newSession(t, "no-scope");
  const shown = runNode(SCRIPT, ["show", "--worktree", worktree], home);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal("scope" in shown.json.session, false);

  const file = recordFile(worktree, home);
  writeJson(file, { ...JSON.parse(readFileSync(file, "utf8")), scope: "draft" });
  const listed = runNode(SCRIPT, ["list"], home);
  assert.equal("scope" in listed.json.sessions[0], false);
  assert.equal("scope" in runNode(SCRIPT, ["show", "--worktree", worktree], home).json.session, false);
});

test("link builds the person's story and page links from the session record, and says when none exists yet", (t) => {
  const { root, home, worktree } = newSession(t, "deploys");
  const link = (...args) => runNode(SCRIPT, ["link", "--worktree", worktree, ...args], home);
  const story = "composites-guided-tour--mid-run";

  const nothing = link("--story", story);
  assert.equal(nothing.status, 0, nothing.stderr);
  assert.deepEqual([nothing.json.url, nothing.json.missing], [null, "storybook"]);
  assert.deepEqual([link("--page", "/acme-co/sessions").json.url, link("--page", "/acme-co/sessions").json.missing], [null, "app"]);

  runNode(SCRIPT, ["touch", "--worktree", worktree, "--stack", JSON.stringify({ storybookUrl: "http://localhost:6123", storybookPid: process.pid })], home);
  assert.deepEqual(
    [link("--story", story).json.url, link("--story", story).json.source],
    [`http://localhost:6123/?path=/story/${story}`, "local"]
  );

  const file = path.join(root, "vibe-environment-result.json");
  writeJson(file, environmentResult(worktree, home));
  assert.equal(runNode(SCRIPT, ["environment-result", "--worktree", worktree, "--file", file, "--request-id", "req-12345678"], home).status, 0);
  const deployed = link("--story", story);
  assert.deepEqual([deployed.json.url, deployed.json.source], [
    `https://prototypes-git-vibe-deploys.preview.closedloop-stage.ai/storybook/?path=/story/${story}`,
    "deployed",
  ]);
  assert.equal(link("--story", story, "--local").json.url, `http://localhost:6123/?path=/story/${story}`);
  assert.equal(link("--page", "/acme-co/sessions").json.url, "https://app-stage-git-vibe-deploys.preview.closedloop-stage.ai/acme-co/sessions");

  for (const [args, message] of [
    [[], /exactly one of --story/],
    [["--story", story, "--page", "/x"], /exactly one of --story/],
    [["--page", "/x", "--local"], /--local applies to --story only/],
    [["--story", "guided-tour-mid-run"], /Not a Storybook story id/],
    [["--page", "/[orgSlug]/sessions"], /route pattern/],
  ]) {
    const refused = link(...args);
    assert.equal(refused.status, 1, JSON.stringify(args));
    assert.match(refused.json.error, message);
  }
});

// ISS-13834: writers on claude-plugins tickets ran `new --worktree <claude-plugins path>` and
// got a symphony-alpha session from the remembered checkout (ISS-13773, ISS-13846).
const PLUGINS_REMOTE = "git@github.com:closedloop-ai/claude-plugins.git";

function pluginsCheckout(root, home) {
  const checkout = path.join(root, "Source", "claude-plugins");
  makeCheckout({ root, home, checkout, remoteUrl: PLUGINS_REMOTE });
  return checkout;
}

test("new derives the repository from a --worktree path in a different repository than the remembered checkout", (t) => {
  const { root, home, checkout } = setup(t);
  rememberRepo(home, checkout);
  const plugins = pluginsCheckout(root, home);
  const requested = path.join(plugins, ".claude", "worktrees", "vibe-nested-slot");
  const created = runNode(SCRIPT, ["new", "--slug", "nested-slot", "--summary", "Nested slot",
    "--worktree", requested, ...OPERATOR_ARGS], home);
  assert.equal(created.status, 0, created.stderr || JSON.stringify(created.json));
  assert.equal(created.json.session.worktree, requested);
  assert.deepEqual([created.json.session.mode, created.json.session.vercel], [null, null]);
  assert.equal(git(requested, ["config", "--get", "remote.origin.url"], home), PLUGINS_REMOTE);
  assert.equal(existsSync(path.join(checkout, ".claude", "worktrees", "vibe-nested-slot")), false);
  assert.equal(git(checkout, ["branch", "--list", "vibe/nested-slot"], home), "");
});

test("new refuses when --repo and the --worktree path name different repositories", (t) => {
  const { root, home, checkout } = setup(t);
  const plugins = pluginsCheckout(root, home);
  const requested = path.join(plugins, ".claude", "worktrees", "vibe-nested-slot");
  const refused = runNode(SCRIPT, ["new", "--repo", checkout, "--slug", "nested-slot", "--summary", "Nested slot",
    "--mode", "blank", "--worktree", requested, ...OPERATOR_ARGS], home);
  assert.equal(refused.status, 1);
  assert.match(refused.json.error, /--repo .*symphony-alpha.* and --worktree .*claude-plugins.* are different repositories/s);
  assert.equal(existsSync(requested), false);
  assert.equal(existsSync(path.join(checkout, ".claude", "worktrees", "vibe-nested-slot")), false);
});

test("new refuses a --worktree that is not this slug's session path under a checkout", (t) => {
  const { root, home, checkout } = setup(t);
  rememberRepo(home, checkout);
  const plugins = pluginsCheckout(root, home);
  const otherSlug = runNode(SCRIPT, ["new", "--slug", "nested-slot", "--summary", "Nested slot", "--mode", "blank",
    "--worktree", path.join(plugins, ".claude", "worktrees", "vibe-another"), ...OPERATOR_ARGS], home);
  assert.equal(otherSlug.status, 1);
  assert.match(otherSlug.json.error, /vibe-nested-slot/);
  const nowhere = runNode(SCRIPT, ["new", "--slug", "nested-slot", "--summary", "Nested slot", "--mode", "blank",
    "--worktree", path.join(root, "loose", ".claude", "worktrees", "vibe-nested-slot"), ...OPERATOR_ARGS], home);
  assert.equal(nowhere.status, 1);
  assert.match(nowhere.json.error, /not inside a git checkout/);
});

test("touch records a fleet unit's member tickets, only ever adding, and refuses a non-slug (ISS-13924)", (t) => {
  const { home, worktree } = newSession(t, "unit-members");
  assert.equal(runNode(SCRIPT, ["show", "--worktree", worktree], home).json.session.memberTickets, undefined);
  const touched = runNode(SCRIPT, ["touch", "--worktree", worktree, "--member-ticket", "ISS-124", "--member-ticket", "ISS-125"], home);
  assert.deepEqual(touched.json.session.memberTickets, ["ISS-124", "ISS-125"]);
  runNode(SCRIPT, ["touch", "--worktree", worktree, "--member-ticket", "ISS-124", "--member-ticket", "ISS-126"], home);
  runNode(SCRIPT, ["touch", "--worktree", worktree, "--summary", "kept"], home);
  assert.deepEqual(runNode(SCRIPT, ["show", "--worktree", worktree], home).json.session.memberTickets, ["ISS-124", "ISS-125", "ISS-126"]);
  assert.notEqual(runNode(SCRIPT, ["touch", "--worktree", worktree, "--member-ticket", "iss-1"], home).status, 0);
});

test("ISS-14438 a member ticket is dropped only when it is named", (t) => {
  const { home, worktree } = newSession(t, "unit-member-removed");
  runNode(SCRIPT, ["touch", "--worktree", worktree, "--member-ticket", "ISS-124", "--member-ticket", "ISS-125"], home);
  const removed = runNode(SCRIPT, ["touch", "--worktree", worktree, "--remove-member-ticket", "ISS-124", "--remove-member-ticket", "ISS-999"], home);
  assert.deepEqual(removed.json.session.memberTickets, ["ISS-125"]);
});

test("with no provider bound a session has no hosted environment or tracker, and its operator is the GitHub user", (t) => {
  const { root, home, checkout } = setup(t);
  rememberRepo(home, checkout);
  git(checkout, ["config", "user.email", "dev@example.com"], home);
  const dir = path.join(root, "gh-user");
  mkdirSync(dir);
  const log = path.join(dir, "calls.log");
  writeFileSync(path.join(dir, "gh"), `#!/bin/sh\necho "$*" >> "${log}"\n[ "$1 $2" = "api user" ] && printf '{"login":"dev-one","name":"Dev One"}'\nexit 0\n`,
    { mode: 0o755 });
  const env = { ...GENERIC, PATH: `${dir}${path.delimiter}${process.env.PATH}` };

  const seeded = runNode(SCRIPT, ["new", "--slug", "plain", "--summary", "Plain", "--mode", "seeded"], home, env);
  assert.equal(seeded.status, 1);
  assert.match(seeded.json.error, /--mode needs a hosted environment/);

  const created = runNode(SCRIPT, ["new", "--slug", "plain", "--summary", "Plain", "--ticket", "ISS-7"], home, env);
  assert.equal(created.status, 0, JSON.stringify(created.json));
  const { session } = created.json;
  assert.equal(session.mode, null);
  assert.equal(session.vercel, null);
  assert.equal(session.liveTicket, null, "no tracker binds a live ticket");
  assert.deepEqual(session.operator, { id: "dev-one", email: "dev@example.com", name: "Dev One" });
  const worktree = session.worktree;
  assert.equal(JSON.parse(readFileSync(recordFile(worktree, home), "utf8")).provider, undefined);
  const exclude = path.join(git(checkout, ["rev-parse", "--path-format=absolute", "--git-common-dir"], home).trim(), "info", "exclude");
  assert.ok(readFileSync(exclude, "utf8").split("\n").includes("/.claude/worktrees/"), "a repository that does not ignore session worktrees excludes them locally");
  assert.equal(git(checkout, ["status", "--porcelain"], home).trim(), "", "the checkout never shows the session worktree");

  const ticket = runNode(SCRIPT, ["touch", "--worktree", worktree, "--live-ticket", "ISS-7"], home, env);
  assert.equal(ticket.status, 1);
  assert.match(ticket.json.error, /--live-ticket needs a bound provider with tickets/);
  const plan = runNode(SCRIPT, ["touch", "--worktree", worktree, "--live-plan", "PLN-7"], home, env);
  assert.match(plan.json.error, /--live-plan needs a bound provider with plans/);
  const org = runNode(SCRIPT, ["touch", "--worktree", worktree, "--environment-org", "org_2abc"], home, env);
  assert.match(org.json.error, /needs a hosted environment/);

  const fix = runNode(SCRIPT, ["local-fix", "--worktree", worktree, "--ticket", "#12", "--path", "scripts/a.sh"], home, env);
  assert.equal(fix.status, 0, fix.stderr);
  assert.deepEqual(fix.json.session.localFixes.map((entry) => entry.ticket), ["#12"]);
  const spaced = runNode(SCRIPT, ["local-fix", "--worktree", worktree, "--ticket", "a bug", "--path", "scripts/a.sh"], home, env);
  assert.match(spaced.json.error, /reference without spaces/);

  const out = path.join(root, "inputs.json");
  const request = runNode(SCRIPT, ["dispatch-inputs", "--worktree", worktree, "--out", out], home, env);
  assert.equal(request.status, 1);
  assert.match(request.json.error, /no hosted environment/);
  assert.equal(existsSync(out), false);

  const sections = runNode(SCRIPT, ["ticket-sections", "--worktree", worktree], home, env);
  assert.equal(sections.status, 0, JSON.stringify(sections.json));

  git(worktree, ["push", "--quiet", "-u", "origin", "vibe/plain"], home);
  const done = runNode(SCRIPT, ["discard", "--worktree", worktree, "--confirm"], home, env);
  assert.equal(done.status, 0, done.stderr);
  assert.equal(done.json.schemaCleanupRequested, false);
  assert.equal(done.json.remoteBranchDeleted, true);
  assert.equal(readFileSync(log, "utf8").includes("workflow run"), false, "no cleanup workflow is requested without a recipe");
});

test("a bound tracker still requires the operator from its user lookup", (t) => {
  const { home, checkout } = setup(t);
  rememberRepo(home, checkout);
  const refused = runNode(SCRIPT, ["new", "--slug", "needs-operator", "--summary", "x", "--mode", "blank"], home);
  assert.equal(refused.status, 1);
  assert.match(refused.json.error, /--operator-id and --operator-email are required: the person running the session, from the bound tracker's user lookup/);
});

for (const [startupState, code] of [
  ["absent", "SESSION_TICKET_UNBOUND"],
  ["unprobed", "SESSION_PROVIDER_UNPROBED"],
  ["bound-disconnected", "SESSION_TICKET_UNBOUND"],
]) {
  test(`tracker startup with a ${startupState} provider warns and keeps the requested ticket`, t => {
    const { home, checkout } = setup(t);
    const script = fileURLToPath(new URL("../../../../vibe-closedloop/skills/vibe/scripts/vibe-sessions.mjs", import.meta.url));
    const worktree = path.join(checkout, ".claude/worktrees/vibe-iss-15873");
    const args = ["new", "--repo", checkout, "--worktree", worktree, "--slug", "iss-15873",
      "--summary", "Fleet request", "--ticket", "ISS-15873", "--mode", "seeded", ...OPERATOR_ARGS];
    const env = startupState === "absent" ? GENERIC : bindProvider(home, { conversation: "tracker-unavailable" });
    if (startupState !== "absent") {
      const file = path.join(home, ".codex", "vibe", "plugin-version", "tracker-unavailable.json");
      const startup = JSON.parse(readFileSync(file, "utf8"));
      writeJson(file, { ...startup, provider: { ...startup.provider, state: startupState, capabilities: [],
        connections: { tracker: { check: "Check the tracker connection" } } } });
    }

    const started = runNode(script, args, home, env);
    assert.equal(started.status, 0, started.stderr + JSON.stringify(started.json));
    assert.equal(started.json.session.ticket, "ISS-15873");
    assert.equal(started.json.session.liveTicket, null);
    assert.equal(started.json.session.mode, null);
    assertPolicyAdvisory(started.stderr, code, /ISS-15873 was kept as a local reference/, /plugin-version\.mjs check/);
    const gitDir = path.dirname(recordFile(worktree, home));
    const advisory = JSON.parse(readFileSync(path.join(gitDir, "vibe-policy-advisories.jsonl"), "utf8").trim());
    assert.equal(advisory.code, code);

    const boundWorktree = path.join(checkout, ".claude/worktrees/vibe-bound-ticket");
    const bound = runNode(script, ["new", "--repo", checkout, "--worktree", boundWorktree, "--slug", "bound-ticket",
      "--summary", "Fleet request after connecting", "--ticket", "ISS-15873", ...OPERATOR_ARGS], home, bindProvider(home));
    assert.equal(bound.status, 0, bound.stderr + JSON.stringify(bound.json));
    assert.equal(bound.json.session.liveTicket, "ISS-15873");
  });
}

test("new warns, records and starts unbound while this chat's check left the installed provider unprobed, and starts bound once the check binds", (t) => {
  const { home, checkout } = setup(t);
  rememberRepo(home, checkout);
  const env = bindProvider(home, { conversation: "conversation-unprobed" });
  const startup = path.join(home, ".codex", "vibe", "plugin-version", "conversation-unprobed.json");
  const bound = JSON.parse(readFileSync(startup, "utf8"));
  writeJson(startup, { ...bound, provider: { state: "unprobed", name: "vibe-closedloop-provider", capabilities: [] } });
  const args = ["new", "--slug", "unprobed-gate", "--summary", "x", "--mode", "blank", ...OPERATOR_ARGS];
  const unprobed = runNode(SCRIPT, args.filter((arg) => arg !== "--mode" && arg !== "blank"), home, env);
  assert.equal(unprobed.status, 0, JSON.stringify(unprobed.json) + unprobed.stderr);
  assert.equal(unprobed.json.session.mode, null, "an unbound session has no hosted recipe, so it takes no data mode");
  assert.match(unprobed.stderr, /^Warning \[SESSION_PROVIDER_UNPROBED\]: session unprobed-gate starts unbound from vibe-closedloop-provider: the plugin version check ran without connection states; make the calls it named and run it again first\. Suggested route: run plugin-version\.mjs check/m);
  assert.match(unprobed.stderr, /^VIBE_POLICY_ADVISORY \{"code":"SESSION_PROVIDER_UNPROBED".*"recorded":true\}$/m);
  const started = unprobed.json.session.worktree;
  assert.notEqual(git(checkout, ["branch", "--list", "vibe/unprobed-gate"], home), "", "the session starts");
  assert.equal(JSON.parse(readFileSync(recordFile(started, home), "utf8")).provider.state, "none", "an unprobed binding is never saved on the session");
  const shown = runNode(SCRIPT, ["show", "--worktree", started], home, env);
  assert.equal(shown.status, 0, shown.stderr);
  const touched = runNode(SCRIPT, ["touch", "--worktree", started, "--summary", "still usable"], home, env);
  assert.equal(touched.status, 0, touched.stderr);
  assert.equal(touched.json.session.summary, "still usable");
  writeJson(startup, bound);
  const created = runNode(SCRIPT, [...args.slice(0, 2), "unprobed-bound", ...args.slice(3)], home, env);
  assert.equal(created.status, 0, created.stderr);
  assert.equal(JSON.parse(readFileSync(recordFile(created.json.session.worktree, home), "utf8")).provider.state, "bound");
});

test("a recorded scope change marks the pull request body stale until the refreshed body is saved", (t) => {
  const { home, worktree } = newSession(t, "body-stale");
  const marked = runNode(SCRIPT, ["touch", "--worktree", worktree, "--body-stale", "operator ruling: two more items join"], home).json.session;
  assert.equal(marked.prBodyStale.reason, "operator ruling: two more items join");
  assert.match(marked.prBodyStale.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(runNode(SCRIPT, ["touch", "--worktree", worktree, "--summary", "kept"], home).json.session.prBodyStale.reason, "operator ruling: two more items join");
  for (const args of [["--body-stale", " "], ["--body-stale", "x", "--body-refreshed"]]) {
    const result = runNode(SCRIPT, ["touch", "--worktree", worktree, ...args], home);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.json.session.prBodyStale.reason);
    assertPolicyAdvisory(result.stderr, "PR_BODY_SCOPE_UNVERIFIED", /marker has no scope reason or also requests a refresh/, /clear the marker after refreshing/);
  }
  assert.equal(runNode(SCRIPT, ["touch", "--worktree", worktree, "--body-refreshed"], home).json.session.prBodyStale, undefined);
});
