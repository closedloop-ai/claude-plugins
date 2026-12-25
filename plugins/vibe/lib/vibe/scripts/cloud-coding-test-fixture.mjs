// Shared fixture for the cloud coding tests: a repository with a local mirror as origin, sessions made by the real
// scripts, and a stand-in cloud that reads its brief and commits under an identity of its own.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cloudRules, dispatchBrief, hydrateCloudRequest, recordCloudEvidence, requireVibeSession, runCloudDispatch } from "./cloud-worker.mjs";
import { sessionBinding } from "./provider.mjs";
import { bindProvider, git, gitEnv, makeCheckout, makeHome } from "../../../skills/vibe/scripts/test-fixtures.mjs";

const sibling = relative => new URL(relative, import.meta.url).pathname;
export const WORKER = sibling("./cloud-worker.mjs");
export const SESSIONS = sibling("../../../skills/vibe/scripts/vibe-sessions.mjs");
const CARD = sibling("../../../skills/vibe/scripts/spec-card.mjs");
export const BOARD = sibling("../../../skills/fleet-orchestrator/scripts/board.mjs");
for (const name of ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"]) delete process.env[name];

export const OPERATOR = { id: "operator", name: "Vibe Test", email: "vibe-test@example.com" };
const CLOUD = { name: "Cloud Sandbox", email: "sandbox@cloud.example.test" };
const ENVIRONMENT = "11111111-1111-4111-8111-111111111111~asenvcfg_fixture";
export const REVIEWED = { gate: () => null, reviews: () => ["codex", { runtime: "claude" }] };
export const FOOTER = "\n\nGenerated with [Claude Code](https://claude.ai/code)\n\nCo-Authored-By: Claude <noreply@anthropic.com>";

/** A repository whose origin is a local mirror, and an environment with no Git identity at all. */
export function repository(t, { bound = false, files = {} } = {}) {
  const fixture = makeHome("cloud-coding-");
  t.after(fixture.cleanup);
  const checkout = path.join(fixture.home, "checkout");
  const { origin } = makeCheckout({ ...fixture, checkout, remoteUrl: "https://github.com/acme/widgets.git",
    files: { "widget.test.mjs": "\n", "parser.txt": "one\n", "writer.txt": "one\n", ...files } });
  const env = { ...gitEnv(fixture.home), CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", ...(bound ? bindProvider(fixture.home) : {}) };
  for (const name of Object.keys(env)) if (/^GIT_(?:AUTHOR|COMMITTER)_/.test(name)) delete env[name];
  const run = (script, args, { fails = false, cwd = fixture.home } = {}) => {
    const result = spawnSync(process.execPath, [script, ...args], { env, cwd, encoding: "utf8" });
    assert.equal(result.status !== 0, fails, `${path.basename(script)} ${args.join(" ")}\n${result.stdout}${result.stderr}`);
    return fails ? result.stdout + result.stderr : result.stdout.trim().startsWith("{") ? JSON.parse(result.stdout) : result.stdout;
  };
  return { ...fixture, checkout, origin, env, run, bound, at: (cwd, ...args) => git(cwd, args, fixture.home) };
}

/** An empty fleet program for the board. */
export function program(repo) {
  const fleet = path.join(repo.root, "fleet"), board = path.join(fleet, "programs", "p1");
  mkdirSync(board, { recursive: true });
  writeFileSync(path.join(fleet, "current"), "p1\n");
  return board;
}

/** Push one commit to `branch` on origin, from `from`, and return it. */
export function push(repo, branch, files, from = "origin/main") {
  const clone = path.join(repo.root, `person-${Math.random().toString(16).slice(2)}`);
  repo.at(repo.root, "clone", "--quiet", repo.origin, clone);
  repo.at(clone, "checkout", "--quiet", "-B", branch, from);
  for (const [file, content] of Object.entries(files)) writeFileSync(path.join(clone, file), content);
  repo.at(clone, "add", ".");
  repo.at(clone, "commit", "--quiet", "-m", `Change ${Object.keys(files).join(", ")}`);
  repo.at(clone, "push", "--quiet", "origin", branch);
  return repo.at(clone, "rev-parse", "HEAD");
}

/** One job: a session `vibe-sessions.mjs new` made, its locked card and its cloud request. */
export function job(repo, slug, { ticket = "ENG-123", provider = "claude", base, summary = "Fix the widget", ...fields } = {}) {
  const { worktree } = repo.run(SESSIONS, ["new", "--repo", repo.checkout, "--slug", slug, "--summary", summary, "--ticket", ticket,
    ...(base ? ["--base", base] : []), "--operator-id", OPERATOR.id, "--operator-email", OPERATOR.email, "--operator-name", OPERATOR.name]).session;
  const card = path.join(repo.root, `${slug}-card.json`);
  writeFileSync(card, JSON.stringify({ version: 1, source: ticket, assumptions: [], openQuestions: [], plan: { summary: "Fix it", ownerFiles: ["parser.txt"] },
    criteria: [{ id: "AC-1", text: `Fix the widget for ${OPERATOR.name} (${OPERATOR.email}).`, source: ticket, evidence: "test" }] }));
  repo.run(CARD, ["save", "--worktree", worktree, "--stage", "locked", card]);
  const request = { worktree, ticket, provider, model: "fixture-model", reservedVersion: "1.2.3", branch: `cloud/${slug}`, repository: "acme/widgets", connectorAllowlist: [],
    placement: { codeOnly: true, needsRunningApp: false, localEvidence: [] }, ...(provider === "codex" ? { codexEnvironment: ENVIRONMENT } : {}), ...fields };
  const tools = repo.bound ? cloudRules(sessionBinding(worktree)).graphTools ?? {} : {};
  const graph = Object.fromEntries(Object.entries(tools).map(([field, tool]) => [field, { tool, query: field, text: "Evidence only", observedAt: new Date().toISOString() }]));
  const { evidenceSha256 } = recordCloudEvidence(request, { graph, validationCommands: ["node --test widget.test.mjs"], validationSources: ["widget.test.mjs"] });
  const raw = { ...request, evidenceSha256 };
  const file = path.join(repo.root, `${slug}-request.json`);
  writeFileSync(file, JSON.stringify(raw));
  return { repo, worktree, raw, file, request: () => hydrateCloudRequest(raw, { requireCurrentSource: false }) };
}

/** What a cloud session does with its brief: check out the commit it names, commit each step, push the branch it names. */
export function cloudWork(repo, brief, steps, { start } = {}) {
  const branch = /Cloud result branch: (\S+)\. /.exec(brief)[1];
  const commit = start ?? /Check out ([0-9a-f]{40})/.exec(brief)[1];
  const clone = path.join(repo.root, `sandbox-${Math.random().toString(16).slice(2)}`);
  repo.at(repo.root, "clone", "--quiet", repo.origin, clone);
  repo.at(clone, "checkout", "--quiet", "-B", branch, commit);
  for (const step of steps) {
    if (typeof step === "function") { step(clone); continue; }
    writeFileSync(path.join(clone, step.file), step.content);
    repo.at(clone, "add", ".");
    repo.at(clone, "-c", "commit.gpgsign=false", "commit", "--quiet", "--author", `${CLOUD.name} <${CLOUD.email}>`, "-m", step.message);
  }
  repo.at(clone, "push", "--quiet", "origin", branch);
  return branch;
}

/** Dispatch a job through the shared receipt path with a stand-in provider; `sent` collects what the provider receives. */
export async function dispatch(made, steps, options) {
  const sent = [];
  const request = made.request();
  const receipt = await runCloudDispatch("dispatch", request, {
    start(attempt) {
      const brief = dispatchBrief(attempt, requireVibeSession(made.worktree, request.ticket));
      sent.push(brief);
      cloudWork(made.repo, brief, steps, options);
      return { provider: request.provider, taskId: "cse_fixture", runId: "cse_fixture", sessionId: "cse_fixture", routineId: "trig_fixture", startedAt: new Date().toISOString() };
    },
    poll: saved => ({ ...saved, status: "completed" }),
  });
  assert.equal(receipt.status, "completed");
  return { receipt, sent, request };
}

export const log = (made, range, format = "%s") => made.repo.at(made.worktree, "log", "--reverse", `--format=${format}`, range).split("\n");
export const step = (file, content, message = `Set ${file} to ${content}`) => ({ file, content: `${content}\n`, message });
