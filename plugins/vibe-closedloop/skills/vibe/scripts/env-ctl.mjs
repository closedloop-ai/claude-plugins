#!/usr/bin/env node
// The mechanical half of `vibe-environment-worker`:
// the flag snapshot, the publish checks and push, the environment request, the
// run polling and the recording, with no model reading `gh` output every 15
// seconds. It wraps `vibe-sessions.mjs` (dispatch-inputs, flag-snapshot,
// main-sync-push, environment-result), `posthog-key.mjs`, `local-plans.mjs`,
// `migration-publish.mjs` and `pr-preflight.mjs`; it re-implements none of
// them. The worker keeps every judgment: it still answers an org choice, writes
// the person's words and updates the ticket. The worker prompt works the same
// without this script.
//
// Usage:
//   env-ctl.mjs flags    --worktree <path> --distinct-id <analytics user id> --org-id <orgId> [--replace]
//   env-ctl.mjs request  --worktree <path> --mode create|flags|desktop|redeploy [--person-email <email>] [--proof-worktree <remote checkout>]
//                        [--keep-flag-snapshot true|false] [--poll-seconds 15] [--find-seconds 600] [--give-up-seconds 2700]
//   env-ctl.mjs publish  --worktree <path> [--since <sha>]       (checks, then main-sync-push; parent context on stdin)
//   env-ctl.mjs redeploy --worktree <path> [--since <sha>] [--person-email <email>]
//       With VIBE_REDEPLOY_UI_ONLY=1 (off by default) the push still happens but the
//       environment is not requested again when every path changed since the session's
//       lastDeployedCommit is one that cannot change a build (`NON_BUILD_PATH`, area-paths.mjs); the result says so in `skippedRedeploy`.
//   env-ctl.mjs desktop  --worktree <path> [--person-email <email>]
//   env-ctl.mjs pr       --worktree <path> --branch <vibe/slug> --commit <sha> --title <text> --body-file <file> --base <sha> [--draft]
//   env-ctl.mjs pr-update --worktree <path> --pr <number> --body-file <file> --title <text>
//
// `identity` (the distinct id and org id) comes from the bound tracker's user
// lookup; this script has no credential of its own and never prints the
// public PostHog key. The repository is the one the worktree's `origin`
// names, and the hosted environment's workflows, artifact and log markers are
// the bound provider's environment recipe (`data.recipes.environment`); with
// none, `request`, `redeploy`, `desktop` and `flags` have nothing to request and
// return BLOCKED, while `publish`, `pr` and `pr-update` work in any repository. Every command prints one JSON object whose `status` is
// DONE, BLOCKED, NEEDS_PERSON, NEEDS_AGENT or a status `main-sync-push`
// returned (such as NEEDS_DESKTOP_STOP), and exits 0 only for DONE.
// NEEDS_AGENT means the run said something only the worker can decide on
// (an org that could not be chosen, an identity refusal): the evidence is in
// the object, and the script wrote no words for the person.

import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";
import { defaultBranchName, GONE_BASE } from "../../../lib/vibe/scripts/fetched-default.mjs";
import { ciSecretRedactor } from "../../../lib/vibe/scripts/secret-redaction.mjs";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { NON_BUILD_PATH } from "./area-paths.mjs";
import { MAIN_SYNC_REQUEST_TIMEOUT_MS } from "./dist/main-sync.mjs";
import { isLocalFix, localFixPaths } from "../../../lib/vibe/scripts/local-fix-paths.mjs";
import { isLocalPlanPath, sessionLocalPlanPrefix } from "./local-plans.mjs";
import { execCommand, parseJson, stdoutOf, tailLines } from "./ws3-exec.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { codeHost, isBitbucketRemote } from "../../../lib/vibe/scripts/code-host.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { decisionTableWarnings } from "../../../lib/handoff/scripts/decision-table-gate.mjs";

const { providerDataOr, sessionBinding } = await vibeCore("lib/vibe/scripts/provider.mjs");
const { githubRepository } = await vibeCore("lib/vibe/scripts/github-remote.mjs");
const { scriptExitCode } = await vibeCore("lib/vibe/scripts/provider.mjs");
const { deliveryPlacementProblem } = await vibeCore("lib/fleet-orchestrator/scripts/delivery-placement.mjs");
const { commandChat } = await vibeCore("lib/fleet-orchestrator/scripts/chat-binding.mjs");
export const REDEPLOY_UI_ONLY_ENV = "VIBE_REDEPLOY_UI_ONLY";
export const RUN_FAILURES = new Set(["failure", "cancelled", "timed_out"]);
// agents/vibe-environment-worker.md, the sentence it returns when no analytics key can be found.
export const NO_ANALYTICS_KEY = "I couldn't find the product's analytics key, so I can't copy your feature flags yet.";
// agents/vibe-environment-worker.md, the sentence it returns when the result artifact is missing or refused.
export const NOT_CONFIRMED_READY = "Your copy of the app could not be confirmed as ready, so I haven't opened it.";
// The files commit-worktree.mjs always leaves out of a commit.
const LEFT_OUT = [/(^|\/)\.env(\.|$)/, /^\.control\//];
// Evidence for the agent, not a sentence for the person: the launcher's grant did not reach this script's stdin intact.
export const MAIN_SYNC_CONTEXT_MISSING = "The parent-issued main-sync context is missing or invalid: expected { \"context\": <operationContext> } on stdin, copied verbatim from the launch envelope (environment.md, Main-sync before publication).";
export const Status = Object.freeze({
  Done: "DONE", Blocked: "BLOCKED", NeedsPerson: "NEEDS_PERSON", NeedsAgent: "NEEDS_AGENT", NeedsCommit: "NEEDS_COMMIT",
});

const here = path.dirname(fileURLToPath(import.meta.url));
const script = (name) => path.join(here, name);
const SESSIONS = script("vibe-sessions.mjs");
const DATABASE_CHECK = fileURLToPath(new URL("../../../lib/handoff/scripts/database-publication.mjs", import.meta.url));

/** The inputs a workflow_dispatch declares: every name, and those with `required: true` and no default. */
export function parseWorkflowInputs(yaml) {
  const lines = yaml.split("\n");
  const start = lines.findIndex((line) => /^\s*workflow_dispatch:\s*$/.test(line));
  const declared = new Set();
  const required = new Set();
  if (start < 0) return { declared, required };
  const indentOf = (line) => line.length - line.trimStart().length;
  const base = indentOf(lines[start]);
  let index = lines.findIndex((line, at) => at > start && /^\s*inputs:\s*$/.test(line));
  if (index < 0 || indentOf(lines[index]) <= base) return { declared, required };
  const inputsIndent = indentOf(lines[index]);
  let current = null;
  let currentIndent = 0;
  let hasDefault = false;
  let isRequired = false;
  const close = () => {
    if (current && isRequired && !hasDefault) required.add(current);
  };
  for (index += 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    const indent = indentOf(line);
    if (indent <= inputsIndent) break;
    const key = /^(\s*)["']?([A-Za-z0-9_-]+)["']?:\s*$/.exec(line);
    if (key && (current === null || indent <= currentIndent)) {
      close();
      current = key[2];
      currentIndent = indent;
      hasDefault = false;
      isRequired = false;
      declared.add(current);
    } else if (current !== null) {
      if (/^\s*required:\s*true\b/.test(line)) isRequired = true;
      if (/^\s*default:/.test(line)) hasDefault = true;
    }
  }
  close();
  return { declared, required };
}

/**
 * What a failed job's log says: its `##[error]` lines and the org lines the worker's steps 5 to 7 read (under the
 * environment recipe's `orgRefusalMarker` and `orgListMarker`; a recipe without them yields none).
 */
export function extractFailure(log, environment = null) {
  const clean = log.replace(/\u001b\[[0-9;]*m/g, "");
  const strip = (line) => line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s*/, "");
  const lines = clean.split("\n").map(strip);
  const errors = lines.filter((line) => line.startsWith("##[error]")).map((line) => line.slice("##[error]".length).trim());
  const refusalMarker = environment?.orgRefusalMarker;
  const listMarker = environment?.orgListMarker;
  const refusal = refusalMarker ? lines.map((line) => markedValue(line, refusalMarker)?.split(/\s/)[0]).find(Boolean) ?? null : null;
  const orgsLine = listMarker ? lines.find((line) => line.includes(listMarker)) : undefined;
  const orgsJson = orgsLine ? markedValue(orgsLine, listMarker).trim() : null;
  const orgs = orgsJson ? parseJson(orgsJson.replace(/^'|'$/g, ""), null) : null;
  const orgLines = lines.filter((line) => /^org:\s/.test(line.trim())).map((line) => line.trim());
  return { errors: errors.slice(0, 8), refusal, orgs, orgLines };
}

/** The run among `runs` whose title carries `(<requestId>)`. */
export function runForRequest(runs, requestId) {
  return (Array.isArray(runs) ? runs : []).find((entry) => typeof entry?.displayTitle === "string" && entry.displayTitle.includes(`(${requestId})`)) ?? null;
}

/** Paths in `porcelain` that a commit would still need to take: everything but local fixes and the always-left-out files. */
export function uncommittedDeliverables(porcelain, localFixes = [], planPrefix = null) {
  return porcelain.split("\n").filter((line) => line.trim() !== "").map((line) => line.slice(3).replace(/^"|"$/g, ""))
    .filter((file) => !isLocalFix(file, localFixes) && !LEFT_OUT.some((pattern) => pattern.test(file)) && !isLocalPlanPath(file, planPrefix));
}

/**
 * Null when `stdin` is JSON holding a `context` object; otherwise the BLOCKED result. Only the shape is checked:
 * the bytes themselves are always forwarded untouched, and every field is judged by main-sync, never here.
 */
export function mainSyncContextProblem(stdin) {
  const blocked = { status: Status.Blocked, code: "MAIN_SYNC_CONTEXT_MISSING", error: MAIN_SYNC_CONTEXT_MISSING };
  if (typeof stdin !== "string" || stdin.trim() === "") return blocked;
  const parsed = parseJson(stdin, null);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.context && typeof parsed.context === "object" && !Array.isArray(parsed.context) ? null : blocked;
}

/** Builds the controller over its commands; tests inject `run`, `sleep` and `now`. */
export function createEnvCtl({
  run = execCommand,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
  fetchFn = globalThis.fetch,
  repo = null,
  environmentFor = (worktree) => providerDataOr(sessionBinding(worktree), "recipes", "environment", null),
  planPrefixFor = sessionLocalPlanPrefix,
  env = process.env,
  write = (file, text) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text); },
  read = (file) => readFileSync(file, "utf8"),
  realpath = realpathSync,
  advisory = policyAdvisory,
} = {}) {
  const node = (name, args, options) => run(process.execPath, [script(name), ...args], options);
  const sessions = (args, options) => run(process.execPath, [SESSIONS, ...args], options);
  const gh = (args, options) => run("gh", args, options);
  const gitDir = (worktree) => stdoutOf(run("git", ["-C", worktree, "rev-parse", "--absolute-git-dir"]), "git rev-parse --absolute-git-dir").trim();
  // The repository each command works in: the injected one, else the worktree's GitHub `origin`.
  let activeRepo = repo;
  let environment = null;
  const useWorktree = (worktree, delivery = false) => {
    environment = environmentFor(worktree);
    if (repo) return;
    const url = stdoutOf(run("git", ["-C", worktree, "config", "--get", "remote.origin.url"]), "git config remote.origin.url").trim();
    const bitbucket = isBitbucketRemote(url);
    if (delivery && bitbucket) {
      const host = codeHost({ worktree, remote: url });
      activeRepo = host.repository;
      return host;
    }
    activeRepo = githubRepository(url);
    if (!activeRepo) {
      const origin = bitbucket ? url.replace(/(?:\/\/|^)[^/\s@]+@/, "//") : url;
      throw new Error(`origin (${origin}) is not a GitHub repository.`);
    }
  };
  const defaultBranch = worktree => {
    let runnerError;
    const branch = defaultBranchName((...args) => {
      try {
        const result = run("git", ["-C", worktree, ...args]);
        return result.status === 0 ? result.stdout : null;
      } catch (error) {
        runnerError ??= error;
        return null;
      }
    });
    if (runnerError) throw runnerError;
    return branch;
  };
  const noEnvironment = () => ({ status: Status.Blocked,
    error: "This session has no hosted environment: no provider recipe names one for the repository." });

  async function flags({ worktree, distinctId, orgId, replace = false }) {
    if (!distinctId || !orgId) return { status: Status.Blocked, error: "--distinct-id and --org-id come from the bound tracker's user lookup." };
    useWorktree(worktree);
    if (!environment) return noEnvironment();
    const repoOut = parseJson(sessions(["repo"]).stdout, {});
    const checkouts = [worktree, repoOut.repo].filter(Boolean).flatMap((checkout) => ["--checkout", checkout]);
    const key = parseJson(node("posthog-key.mjs", checkouts).stdout, {});
    if (key.ok !== true) return { status: Status.Blocked, message: NO_ANALYTICS_KEY, error: key.error ?? "posthog-key.mjs found no key" };
    let body;
    try {
      const response = await fetchFn(`${key.host}/flags?v=2`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ api_key: key.key, distinct_id: distinctId }),
      });
      if (!response.ok) return { status: Status.Blocked, error: `PostHog answered ${response.status}` };
      body = await response.json();
    } catch (error) {
      return { status: Status.Blocked, error: `PostHog request failed: ${error.message}` };
    }
    const evaluated = body?.flags;
    if (!evaluated || typeof evaluated !== "object") return { status: Status.Blocked, error: "PostHog's answer had no flags" };
    const snapshot = {};
    for (const [name, flag] of Object.entries(evaluated)) {
      snapshot[name] = flag?.variant ?? flag?.enabled === true;
    }
    const file = path.join(gitDir(worktree), "vibe-flag-snapshot.new.json");
    write(file, `${JSON.stringify({ takenAt: new Date(now()).toISOString(), distinctId, orgId, flags: snapshot }, null, 2)}\n`);
    const saved = parseJson(sessions(["flag-snapshot", "--worktree", worktree, "--file", file, ...(replace ? ["--replace"] : [])]).stdout, {});
    if (saved.ok !== true) return { status: Status.Blocked, error: saved.error ?? "flag-snapshot refused the snapshot" };
    return { status: Status.Done, flagCount: Object.keys(snapshot).length, replaced: replace };
  }

  async function findRun(workflow, requestId, { pollSeconds, findSeconds }) {
    const deadline = now() + findSeconds * 1000;
    for (;;) {
      const listed = gh(["run", "list", "--repo", activeRepo, "--workflow", workflow, "--limit", "20", "--json", "displayTitle,databaseId,status,conclusion"]);
      const found = runForRequest(parseJson(listed.stdout, []), requestId);
      if (found) return found;
      if (now() >= deadline) return null;
      await sleep(pollSeconds * 1000);
    }
  }

  function failedJobEvidence(job) {
    const log = gh(["api", "--allow-escape-sequences", `repos/${activeRepo}/actions/jobs/${job.databaseId}/logs`]);
    return { job: job.name ?? String(job.databaseId), conclusion: job.conclusion, ...extractFailure(log.stdout, environment), logTail: tailLines(log.stdout, 6) };
  }

  /** Follows one run job by job; returns { ok: true } or { ok: false, failure | giveUp }. */
  async function followRun(id, { pollSeconds, giveUpSeconds }) {
    const deadline = now() + giveUpSeconds * 1000;
    for (;;) {
      const view = parseJson(gh(["run", "view", String(id), "--repo", activeRepo, "--json", "status,conclusion,jobs"]).stdout, null);
      const jobs = Array.isArray(view?.jobs) ? view.jobs : [];
      const failed = jobs.find((job) => RUN_FAILURES.has(job.conclusion));
      if (failed) return { ok: false, failure: failedJobEvidence(failed) };
      if (view?.status === "completed") {
        return view.conclusion === "success" ? { ok: true } : { ok: false, failure: { job: null, conclusion: view.conclusion, errors: [], refusal: null, orgs: null, orgLines: [] } };
      }
      if (now() >= deadline) {
        return { ok: false, giveUp: jobs.filter((job) => job.status !== "completed").map((job) => job.name).slice(0, 3) };
      }
      await sleep(pollSeconds * 1000);
    }
  }

  function failureStatus(failure) {
    if (failure.refusal || failure.orgs || failure.orgLines?.length) return { status: Status.NeedsAgent, reason: "org-or-identity-refusal", ...failure };
    return { status: Status.Blocked, ...failure };
  }

  async function request({ worktree, mode, personEmail, keepFlagSnapshot, pollSeconds = 15, findSeconds = 600, giveUpSeconds = 2700, stdin, proofWorktree }) {
    const noContext = mainSyncContextProblem(stdin);
    if (noContext) return noContext;
    useWorktree(worktree);
    if (!environment?.requestWorkflow || !environment.resultWorkflow) return noEnvironment();
    const yaml = gh(["workflow", "view", environment.requestWorkflow, "--repo", activeRepo, "--yaml"]);
    const workflowInputs = parseWorkflowInputs(yaml.stdout);
    const keep = workflowInputs.declared.has("keep_flag_snapshot") ? (keepFlagSnapshot ?? (mode === "flags" ? "false" : "true")) : undefined;
    const out = path.join(gitDir(worktree), "vibe-dispatch-inputs.json");
    const args = ["dispatch-inputs", "--worktree", worktree, "--out", out, ...(personEmail ? ["--person-email", personEmail] : []), ...(keep ? ["--keep-flag-snapshot", keep] : [])];
    // The child revalidates committed inputs and performs a bounded remote HEAD lookup before it writes request inputs.
    const requestInput = mode === "create" && proofWorktree
      ? JSON.stringify({ ...JSON.parse(stdin), remoteProofWorktree: proofWorktree }) : stdin;
    const prepared = sessions(args, { input: requestInput, timeoutMs: MAIN_SYNC_REQUEST_TIMEOUT_MS });
    const processDetail = tailLines(prepared.stderr ?? "", 3);
    if (prepared.status === 124) return { status: Status.Blocked, code: "DISPATCH_INPUTS_TIMEOUT",
      error: `dispatch-inputs timed out after ${MAIN_SYNC_REQUEST_TIMEOUT_MS / 1000} seconds. The environment workflow was not started.`,
      ...(processDetail ? { detail: processDetail } : {}) };
    if (prepared.status === 127) return { status: Status.Blocked, code: "DISPATCH_INPUTS_SPAWN_FAILED",
      error: processDetail || "dispatch-inputs could not start" };
    const dispatched = parseJson(prepared.stdout, {}) ?? {};
    if (prepared.status === 0 && dispatched.mainSync) return { ...dispatched.mainSync, status: dispatched.mainSync.status ?? Status.Done, requested: false };
    if (prepared.status !== 0 || dispatched.ok !== true) return { status: dispatched.status ?? Status.Blocked,
      error: dispatched.error ?? (processDetail || `dispatch-inputs returned no usable reply (status ${prepared.status})`),
      ...(dispatched.code ? { code: dispatched.code } : {}), ...(dispatched.problems ? { problems: dispatched.problems } : {}) };
    const missing = [...workflowInputs.required].filter((name) => !dispatched.inputNames.includes(name));
    if (missing.length > 0) return { status: Status.Blocked, error: `The request workflow requires inputs the session does not send: ${missing.join(", ")}.` };
    const started = gh(["workflow", "run", dispatched.workflow, "--repo", activeRepo, "--ref", dispatched.ref ?? defaultBranch(worktree), "--json"], { input: read(out) });
    if (started.status !== 0) return { status: Status.Blocked, error: tailLines(started.stderr || started.stdout, 3) };
    const timing = { pollSeconds, findSeconds, giveUpSeconds };
    const requestRun = await findRun(dispatched.workflow, dispatched.requestId, timing);
    if (!requestRun) return { status: Status.Blocked, error: "The request run did not appear.", requestId: dispatched.requestId };
    const requestResult = await followRun(requestRun.databaseId, timing);
    if (!requestResult.ok) return finishFailure(requestResult, requestRun);
    const envRun = await findRun(environment.resultWorkflow, dispatched.requestId, timing);
    if (!envRun) return { status: Status.Blocked, error: "The environment run did not appear.", requestId: dispatched.requestId };
    const envResult = await followRun(envRun.databaseId, timing);
    if (!envResult.ok) return finishFailure(envResult, envRun);
    return recordResult({ worktree, runId: envRun.databaseId, requestId: dispatched.requestId });
  }

  function finishFailure(result, runEntry) {
    if (result.giveUp) return { status: Status.Blocked, error: "Gave up waiting for the run.", stillRunning: result.giveUp, runId: runEntry.databaseId };
    return { ...failureStatus(result.failure), runId: runEntry.databaseId };
  }

  function recordResult({ worktree, runId, requestId }) {
    useWorktree(worktree);
    const artifact = environment?.resultArtifact ?? "vibe-environment-result";
    const target = path.join(gitDir(worktree), artifact);
    const downloaded = gh(["run", "download", String(runId), "--repo", activeRepo, "-n", artifact, "-D", target]);
    if (downloaded.status !== 0) return { status: Status.Blocked, message: NOT_CONFIRMED_READY, error: tailLines(downloaded.stderr, 2) };
    const recorded = parseJson(sessions(["environment-result", "--worktree", worktree, "--file", path.join(target, "vibe-environment-result.json"), "--request-id", requestId]).stdout, {});
    if (recorded.ok !== true) return { status: Status.Blocked, message: NOT_CONFIRMED_READY, error: recorded.error ?? "environment-result refused the file" };
    const { ok, ...result } = recorded;
    return { status: Status.Done, requestId, runId, ...result };
  }

  const advise = (worktree, code, found, suggest) => advisory({ worktree, code, found, suggest });
  /** Pass on the advisories a check printed. False when it printed none. */
  const reportAdvisories = ({ stderr }) => {
    if (!stderr?.includes("VIBE_POLICY_ADVISORY ")) return false;
    process.stderr.write(stderr);
    return true;
  };
  const findings = (worktree, result, code, suggest) => {
    const checked = parseJson(result.stdout, {});
    if (result.status !== 0) {
      return failureStatus({ error: checked.error ?? (tailLines(result.stderr, 2) || `Publication check exited ${result.status}.`) });
    }
    if (checked.ok === true) return null;
    if (checked.ok === false && Array.isArray(checked.problems) && checked.problems.length > 0) {
      if (!reportAdvisories(result)) advise(worktree, code, checked.problems.join("; "), suggest);
      return null;
    }
    return failureStatus({ error: checked.error ?? "The publication check did not return a usable result." });
  };

  /** The publish checks the worker runs before any push, then the exact-SHA push. */
  function publish({ worktree, since, stdin }) {
    const noContext = mainSyncContextProblem(stdin);
    if (noContext) return noContext;
    const record = parseJson(sessions(["show", "--worktree", worktree]).stdout, {});
    const session = record.session ?? record;
    if (session.prBodyStale) advise(worktree, "PR_BODY_STALE", staleBodyMessage(session.prBodyStale), "refresh the pull request body for the recorded scope");
    const plans = parseJson(node("local-plans.mjs", ["--worktree", worktree]).stdout, {});
    if (plans.ok !== true) return { status: Status.Blocked, problems: plans.committedLocalPlans ?? [plans.error ?? "committed local plans"] };
    const baseline = since ?? session.vercel?.lastDeployedCommit ?? session.baseCommit;
    if (!baseline) return { status: Status.Blocked, error: "No --since commit and the record has no lastDeployedCommit or baseCommit." };
    const migrations = node("migration-publish.mjs", ["--worktree", worktree, "--since", baseline]);
    const migrationProblem = findings(worktree, migrations, "MIGRATION_EVIDENCE", "record the migration test and any required scale measurement");
    if (migrationProblem) return migrationProblem;
    const left = uncommittedDeliverables(stdoutOf(run("git", ["-C", worktree, "status", "--porcelain", "--untracked-files=all"]), "git status"), [...localFixPaths(session).keys()], planPrefixFor(worktree));
    if (left.length > 0) return { status: Status.NeedsCommit, files: left };
    const child = sessions(["main-sync-push", "--worktree", worktree], { input: stdin, timeoutMs: MAIN_SYNC_REQUEST_TIMEOUT_MS });
    if (child.status === 124) {
      return failureStatus({ code: "MAIN_SYNC_PUSH_TIMEOUT", exitCode: child.status,
        error: "The push, including the pre-push hook, timed out. Check the branch on the remote before retrying." });
    }
    const pushed = parseJson(child.stdout, {});
    if (pushed?.ok !== true || child.status !== 0) {
      const redact = ciSecretRedactor(env);
      return failureStatus({
        error: redact(pushed?.error ?? "main-sync-push refused"),
        exitCode: child.status, stderrTail: tailLines(redact(child.stderr), 8),
        ...(pushed?.status == null ? {} : { status: pushed.status }),
      });
    }
    const sync = pushed.mainSync ?? {};
    // A push to an open pull request reports the same test and proof gaps as opening it. It never undoes the push.
    if (session.pullRequest && !sync.alreadyPublished) {
      try {
        const checked = node("pr-preflight.mjs", ["--check-change-evidence", "--worktree", worktree, "--base", `refs/remotes/origin/${defaultBranch(worktree)}`]);
        if (!reportAdvisories(checked) && ![0, 1].includes(checked.status)) throw new Error(tailLines(checked.stderr, 2) || `exit ${checked.status}`);
      } catch (error) { advise(worktree, "PR_PROOF_GAPS", `The pushed change could not be checked: ${error.message}`, "run pr-preflight.mjs --check-change-evidence"); }
    }
    return { status: Status.Done, pushed: sync.pushed ?? null, alreadyPublished: sync.alreadyPublished ?? false, ...(sync.sha ? { sha: sync.sha } : {}) };
  }

  /** The commit the last request deployed and the files changed since, when the switch is on and git can say; otherwise null. */
  function changesSinceDeploy(worktree, session) {
    const deployed = session.vercel?.lastDeployedCommit;
    if (env[REDEPLOY_UI_ONLY_ENV] !== "1" || !deployed) return null;
    const diff = run("git", ["-C", worktree, "diff", "--name-only", deployed, "HEAD"]);
    return diff.status === 0 ? { deployed, files: diff.stdout.split("\n").filter(Boolean) } : null;
  }

  async function redeploy({ worktree, since, personEmail, stdin, ...timing }) {
    const published = publish({ worktree, since, stdin });
    if (published.status !== Status.Done) return published;
    if (published.alreadyPublished) return { ...published, requested: false };
    const record = parseJson(sessions(["show", "--worktree", worktree]).stdout, {});
    const session = record.session ?? record;
    if (!session.lastRequestId) return { ...published, requested: false, progress: "pushed",
      reason: "This session has no preview to redeploy. Use create mode to take the flag snapshot and request its first preview." };
    const since_ = changesSinceDeploy(worktree, session);
    if (since_ && since_.files.every((file) => NON_BUILD_PATH.test(file))) {
      return { ...published, requested: false, progress: "pushed", skippedRedeploy: { since: since_.deployed, files: since_.files.length } };
    }
    const requested = await request({ worktree, mode: session.vercel?.mode ?? "create", personEmail, stdin, ...timing });
    return { ...requested, pushed: published.pushed };
  }

  /**
   * The body the handoff gate checked, when its witness names one and `bodyFile` is another file. The witness binds
   * the body by real path, so a copy (a fresh pr-body-<slug>.md) fails the PR guard; this says so before any gh call.
   */
  function gatedBodyMismatch(worktree, bodyFile) {
    let gated;
    try { gated = JSON.parse(read(path.join(gitDir(worktree), "vibe-handoff-gate.json")))?.evidence?.body?.path; }
    catch { return null; }
    if (typeof gated !== "string" || !gated) return null;
    let actual;
    try { actual = realpath(bodyFile); } catch { actual = bodyFile; }
    return actual === gated ? null : gated;
  }

  /** Opens the pull request, or reports the open one. The body and title are the worker's; `draft` is optional. */
  function openPullRequest({ worktree, branch, commit, title, bodyFile, base, draft = false }) {
    const host = useWorktree(worktree, true);
    const remote = host ? host.branchHead(branch)
      : stdoutOf(run("git", ["-C", worktree, "ls-remote", "origin", branch]), "git ls-remote").split(/\s+/)[0];
    if (remote !== commit) return { status: Status.Blocked, error: `origin/${branch} is at ${remote || "nothing"}, not the verified commit; nothing was pushed.` };
    const existing = host ? [host.findOpenPullRequest(branch, commit)].filter(Boolean) : parseJson(gh(["pr", "list", "--repo", activeRepo, "--head", branch, "--state", "open", "--json", "url,number"]).stdout, []);
    if (existing.length > 0) return { status: Status.Done, created: false, url: existing[0].url, number: existing[0].number };
    const tableWarnings = decisionTableWarnings(worktree);
    if (tableWarnings.length) advise(worktree, "PR_DECISION_TABLE", tableWarnings.join("\n"), "record missing decision-table evidence");
    const gatedBody = gatedBodyMismatch(worktree, bodyFile);
    if (gatedBody) advise(worktree, "PR_BODY_EVIDENCE", "The submitted body differs from the one checked at handoff", "verify the submitted body before publication");
    const destination = defaultBranch(worktree);
    const targetRef = `refs/heads/${destination}`;
    const target = host ? host.branchHead(destination)
      : stdoutOf(run("git", ["-C", worktree, "ls-remote", "origin", targetRef]), "git ls-remote").split(/\s+/)[0];
    if (!/^[a-f0-9]{40}$/.test(target ?? "")) return failureStatus({ error: `Could not verify the commit at destination branch ${destination}. If origin no longer has it, ${GONE_BASE}.` });
    const checked = node("pr-preflight.mjs", ["--title", title, "--body-file", bodyFile, "--worktree", worktree,
      ...(base ? ["--base", base] : []), "--check-change-evidence", "--target-ref", targetRef, "--head", commit, "--target-base", target]);
    const preflightProblem = findings(worktree, checked, "PR_PREFLIGHT", "review and address the pull request preflight findings");
    if (preflightProblem) return preflightProblem;
    if (parseJson(checked.stdout, {}).ok) reportAdvisories(checked);
    // The preflight fetched `target`, so the comparison is on this machine.
    const database = run(process.execPath, [DATABASE_CHECK, "check", "--worktree", worktree, "--base", target, "--head", commit]);
    const databaseClear = database.status === 0;
    const { refusals, findings: databaseFindings = [] } = parseJson(database.stdout, {});
    if (!databaseClear && refusals?.length) return { status: Status.Blocked, error: `No pull request was opened. ${refusals.join("\n")}` };
    if (!databaseClear || databaseFindings.length) {
      advise(worktree, "PR_DATABASE_CHECK", databaseFindings.map(finding => finding.evidence).join("; ") || tailLines(database.stderr, 2) || "The database check returned no result",
        "review the database findings");
    }
    const placement = deliveryPlacementProblem({ content: parseJson(sessions(["show", "--worktree", worktree]).stdout, {}).session?.deliveryPlacement, repository: activeRepo, operation: "pull-request", chat: commandChat(env), env, worktree,
      ...(host ? { isOpenPullRequest: (_, number) => {
        try { return host.pullRequest(number).state === "OPEN"; } catch { return null; }
      } } : {}) });
    if (placement) advise(worktree, "PR_DELIVERY_PLACEMENT", placement, "record delivery placement in the session");
    if (host) {
      const currentBranch = stdoutOf(run("git", ["-C", worktree, "branch", "--show-current"]), "git branch").trim();
      const currentHead = stdoutOf(run("git", ["-C", worktree, "rev-parse", "--verify", "HEAD^{commit}"]), "git rev-parse HEAD").trim();
      if (currentBranch !== branch || currentHead !== commit) {
        return { status: Status.Blocked, error: "Run publication from the verified Bitbucket source branch and commit." };
      }
      return { status: Status.Done, created: true, url: host.openPullRequest({ title, bodyFile, source: branch, destination, expectedHead: commit, draft }) };
    }
    const created = gh(["pr", "create", "--repo", activeRepo, "--head", branch, "--base", destination, "--title", title, "--body-file", bodyFile, ...(draft ? ["--draft"] : [])]);
    if (created.status !== 0) return { status: Status.Blocked, error: tailLines(created.stderr, 3) };
    return { status: Status.Done, created: true, url: created.stdout.trim().split("\n").pop() };
  }

  function updatePullRequest({ worktree, pr, bodyFile, title }) {
    if (!title) return { status: Status.Blocked, error: "pr-update needs --title: pr-preflight.mjs checks the title with the body." };
    const host = useWorktree(worktree, true);
    const checked = node("pr-preflight.mjs", ["--title", title, "--body-file", bodyFile, "--worktree", worktree, "--pr", String(pr)]);
    const preflightProblem = findings(worktree, checked, "PR_PREFLIGHT", "review and address the pull request preflight findings");
    if (preflightProblem) return preflightProblem;
    const session = parseJson(sessions(["show", "--worktree", worktree]).stdout, {});
    const stale = (session.session ?? session).prBodyStale;
    let bodyUnchanged = false;
    if (stale) {
      const published = host ? { status: 0, stdout: host.pullRequest(pr).body ?? "" }
        : gh(["pr", "view", String(pr), "--repo", activeRepo, "--json", "body", "--jq", ".body"]);
      if (published.status !== 0) return { status: Status.Blocked, error: `could not read pull request #${pr}'s body to compare it: ${tailLines(published.stderr, 3)}` };
      bodyUnchanged = published.stdout.trim() === read(bodyFile).trim();
      if (bodyUnchanged) advise(worktree, "PR_BODY_STALE", `${staleBodyMessage(stale)} The submitted body matches the published body`,
        "refresh the pull request body for the recorded scope");
    }
    if (host) host.editPullRequest(pr, { title, bodyFile });
    else {
      const edited = gh(["pr", "edit", String(pr), "--repo", activeRepo, "--body-file", bodyFile, "--title", title]);
      if (edited.status !== 0) return { status: Status.Blocked, error: tailLines(edited.stderr, 3) };
    }
    if (stale && !bodyUnchanged) {
      const cleared = sessions(["touch", "--worktree", worktree, "--body-refreshed"]);
      if (cleared.status !== 0) return { status: Status.Blocked, error: `pull request #${pr} was updated, but the stale-body mark was not cleared: ${tailLines(cleared.stderr, 3)}` };
    }
    return { status: Status.Done, pr: Number(pr) };
  }

  return { flags, request, publish, redeploy, openPullRequest, updatePullRequest, followRun, findRun, recordResult };
}

async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      worktree: { type: "string" }, "distinct-id": { type: "string" }, "org-id": { type: "string" }, replace: { type: "boolean", default: false },
      mode: { type: "string" }, "person-email": { type: "string" }, "keep-flag-snapshot": { type: "string" },
      "poll-seconds": { type: "string" }, "find-seconds": { type: "string" }, "give-up-seconds": { type: "string" },
      since: { type: "string" }, branch: { type: "string" }, commit: { type: "string" }, title: { type: "string" },
      "proof-worktree": { type: "string" }, "body-file": { type: "string" }, base: { type: "string" }, pr: { type: "string" }, draft: { type: "boolean", default: false },
    },
  });
  if (!values.worktree) throw new Error("--worktree is required.");
  const controller = createEnvCtl();
  const stdin = process.stdin.isTTY ? undefined : readFileSync(0, "utf8");
  const timing = {
    ...(values["poll-seconds"] ? { pollSeconds: Number(values["poll-seconds"]) } : {}),
    ...(values["find-seconds"] ? { findSeconds: Number(values["find-seconds"]) } : {}),
    ...(values["give-up-seconds"] ? { giveUpSeconds: Number(values["give-up-seconds"]) } : {}),
  };
  const common = { worktree: values.worktree, personEmail: values["person-email"] };
  switch (positionals[0]) {
    case "flags": return controller.flags({ worktree: values.worktree, distinctId: values["distinct-id"], orgId: values["org-id"], replace: values.replace });
    case "request": return controller.request({ ...common, mode: values.mode, keepFlagSnapshot: values["keep-flag-snapshot"], proofWorktree: values["proof-worktree"], stdin, ...timing });
    case "publish": return controller.publish({ worktree: values.worktree, since: values.since, stdin });
    case "redeploy": return controller.redeploy({ ...common, since: values.since, stdin, ...timing });
    case "desktop": return controller.request({ ...common, mode: "desktop", stdin, ...timing });
    case "pr": return controller.openPullRequest({ worktree: values.worktree, branch: values.branch, commit: values.commit, title: values.title, bodyFile: values["body-file"], base: values.base, draft: values.draft });
    case "pr-update": return controller.updatePullRequest({ worktree: values.worktree, pr: values.pr, bodyFile: values["body-file"], title: values.title });
    default: throw new Error("Usage: env-ctl.mjs flags|request|publish|redeploy|desktop|pr|pr-update --worktree <path> ...");
  }
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (result) => {
      process.stdout.write(`${JSON.stringify(result)}\n`);
      process.exitCode = result.status === Status.Done ? 0 : 1;
    },
    (error) => {
      process.stdout.write(`${JSON.stringify({ status: Status.Blocked, error: error instanceof Error ? error.message : String(error) })}\n`);
      process.exitCode = scriptExitCode(error, 2);
    },
  );
}

/** What follows `marker` on `line`, or undefined. */
function markedValue(line, marker) {
  const at = line.indexOf(marker);
  return at === -1 ? undefined : line.slice(at + marker.length);
}

function staleBodyMessage(stale) {
  return `A recorded scope change (${stale.reason}, ${stale.at}) left the pull request body stale: refresh the body file for the new scope and save it with env-ctl pr-update before the next push.`;
}
