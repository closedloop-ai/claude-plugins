#!/usr/bin/env node
// Resolves pull request review threads after a fix pass, and only after the
// verification check below passes in this same process (operator lessons,
// 2026-10-19 and 2026-10-20: threads were resolved while partly fixed, and
// again before their verification had run). A fix requires the full fixing SHA
// and independent verification. A human rationale can resolve with the same
// independent verification when the repository permits resolution. Partial
// answers and rationales without verification block the run. A flag-gated fix
// names the test or missing-tests entry pinning flag-off behavior to main.
// Every unresolved thread from the pull request needs a result.
// Validation problems prevent all resolution calls.
// Deferred replies are recorded for the next session before the thread is resolved.
//
// Usage:
//   review-threads.mjs resolve --results <results.json> --threads <threads.json> [--gh <gh CLI>] [--worktree <path> --repo OWNER/REPO --pr NUMBER --ticket SLUG]
//
// results.json: {"writer": "<writer id>", "threads": [{"threadId", "commentId",
//   "result": "fixed"|"partial"|"reason"|"deferred", "fixingCommit", "remaining", "reason",
//   "verification": {"by", "verdict": "verified"|"not-verified", "evidence"},
//   "flagGated", "flagOffEqualsMain": "test:<path>"|"missing-test:<entry>",
//   "source": "bot"|"human" (default human), "evidence" for a bot thread answered reason}]}
// threads.json: the environment worker's `reviewThreads: read` list.
// Prints {"ok", "resolved", "problems"}; exits 1 on any problem.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { checkoutBitbucket } from "../../../lib/vibe/scripts/code-host.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { readReviewHistory } from "../../vibe/scripts/pr-threads.mjs";
import { DEFERRED_REPLY, recordDeferredReview } from "../../../lib/handoff/scripts/deferred-review.mjs";
import { githubRepository } from "../../../lib/vibe/scripts/github-remote.mjs";
import { git, readSessionRecord, sessionLiveTicket } from "../../../lib/vibe/scripts/session-record.mjs";

const WRITER_ROLE = "vibe-change-worker";
const COMMIT = /^[0-9a-f]{40}$/;
const FLAG_OFF_EVIDENCE = /^(?:test|missing-test):\S/;
const RESOLVE = "mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}";

/** Validates all thread results and reports what prevents resolution. */
export function checkThreads(results, unresolved) {
  const problems = [];
  const resolve = [];
  const writer = typeof results?.writer === "string" ? results.writer : "";
  const threads = Array.isArray(results?.threads) ? results.threads : [];
  if (!writer) problems.push("results name no writer");
  for (const thread of threads) {
    const id = typeof thread?.threadId === "string" && thread.threadId ? thread.threadId : undefined;
    if (!id || !Number.isInteger(thread?.commentId)) {
      problems.push(`a thread result lacks threadId or a numeric commentId: ${JSON.stringify(thread)}`);
      continue;
    }
    if (thread.result === "deferred") continue;
    const found = problemsFor(thread, writer);
    problems.push(...found.map((problem) => `${id}: ${problem}`));
    if (!found.length) resolve.push(id);
  }
  const answered = new Set(threads.map((thread) => thread?.threadId));
  for (const thread of unresolved) {
    if (thread?.threadId && !answered.has(thread.threadId)) problems.push(`${thread.threadId}: unresolved thread has no result`);
  }
  return { ok: problems.length === 0, resolve, problems };
}

/** Runs the check, then resolves its threads through `gh`; a failed check makes no call at all. */
export function resolveThreads(results, unresolved, gh = "gh", resolve = null, defer = null) {
  const checked = checkThreads(results, unresolved);
  if (!checked.ok) return { ok: false, resolved: [], problems: checked.problems };
  const resolved = [];
  const deferred = [];
  const warnings = [];
  const publish = resolve ?? (id => {
    const call = spawnSync(gh, ["api", "graphql", "-f", `query=${RESOLVE}`, "-f", `id=${id}`], { encoding: "utf8", timeout: 30_000 });
    if (call.error || call.status !== 0) throw new Error((call.stderr ?? "").trim().slice(0, 300) || "GitHub could not resolve the thread");
  });
  for (const id of checked.resolve) {
    try { publish(id); }
    catch (error) { return { ok: false, resolved, problems: [`${id}: resolve failed: ${error.message}`] }; }
    resolved.push(id);
  }
  for (const result of (Array.isArray(results.threads) ? results.threads : []).filter(thread => thread.result === "deferred")) {
    try {
      if (!defer) throw new Error("Pass --worktree and --pr to record and reply to the deferred thread.");
      const saved = defer(result, publish);
      resolved.push(result.threadId);
      deferred.push(saved);
    } catch (error) { warnings.push(`${result.threadId}: deferral unconfirmed. ${error.message}`); }
  }
  return { ok: true, resolved, problems: [], ...(deferred.length ? { deferred } : {}), ...(warnings.length ? { warnings } : {}) };
}

/** Record a later-round comment, post its exact reply once, and resolve the live thread. */
export function deferReviewThread({ worktree, ticket, repo, pr, thread, result, reply, resolve }) {
  if (!thread || thread.threadId !== result.threadId || thread.commentId !== result.commentId || !(thread.round > 1)) {
    throw new Error("Read the live review history to confirm this thread belongs to a later reviewed head.");
  }
  const saved = recordDeferredReview(worktree, ticket, `${repo}#${pr}`, thread);
  if (!saved) throw new Error("Record the ticket for this PR before deferring its thread.");
  const replied = thread.ownReply === DEFERRED_REPLY;
  if (!replied) reply(thread.commentId, DEFERRED_REPLY);
  if (!thread.resolved || !replied) resolve(thread.threadId);
  return saved;
}

/** Checks whether a single result has the evidence and disposition needed to resolve its thread. */
function problemsFor(thread, writer) {
  if (!["fixed", "partial", "reason"].includes(thread.result)) return [`result must be fixed, partial or reason, not ${JSON.stringify(thread.result)}`];
  const problems = [];
  if (thread.result === "partial") {
    problems.push(text(thread.remaining)
      ? `partial fix is incomplete: ${thread.remaining}`
      : "a partial fix names what remains before the thread can be resolved");
  }
  if (thread.result === "reason" && !text(thread.reason)) problems.push("a reasoned answer carries its reason");
  if (thread.source !== undefined && !["bot", "human"].includes(thread.source)) problems.push(`source must be bot or human, not ${JSON.stringify(thread.source)}`);
  if (thread.source === "bot" && thread.result !== "fixed" && !text(thread.evidence)) {
    problems.push("a bot finding left unfixed carries the evidence that it does not reproduce or would not stay contained");
  }
  if (thread.result === "fixed") {
    if (!COMMIT.test(thread.fixingCommit ?? "")) problems.push("a fixed thread names the full fixing commit SHA");
    problems.push(...verificationProblems(thread.verification, writer, "fix"));
  }
  if (thread.result === "reason" && thread.source !== "bot") {
    if (thread.verification == null) problems.push("rationale not independently verified");
    else problems.push(...verificationProblems(thread.verification, writer, "rationale"));
  }
  if (thread.flagGated === true && !FLAG_OFF_EVIDENCE.test(thread.flagOffEqualsMain ?? "")) {
    problems.push("a flag-gated change names the flag-off-equals-main test or its missing-tests entry");
  }
  return problems;
}

/** A reviewer supplies a verified verdict and concrete evidence independently of the writer. */
function verificationProblems(verification, writer, subject) {
  const { by, verdict, evidence } = verification ?? {};
  if (!text(by) || by === writer || by === WRITER_ROLE) {
    return [`the ${subject} is verified by a reviewer other than the writer`];
  }
  if (verdict !== "verified" || !text(evidence)) {
    return [`the reviewer has not verified the ${subject} with evidence`];
  }
  return [];
}

function text(value) {
  return typeof value === "string" && value.trim() !== "";
}

function main(argv) {
  const [command, ...rest] = argv;
  if (command !== "resolve") throw new Error("command must be resolve");
  const { values } = parseArgs({ args: rest, options: { results: { type: "string" }, threads: { type: "string" }, gh: { type: "string" }, worktree: { type: "string" }, pr: { type: "string" }, repo: { type: "string" }, ticket: { type: "string" } } });
  if (!values.results || !values.threads) throw new Error("--results and --threads are required");
  if (Boolean(values.worktree) !== Boolean(values.pr) || (values.pr && !/^\d+$/.test(values.pr))) {
    throw new Error("Pass --worktree and a numeric --pr together to select the code host");
  }
  const host = values.worktree ? checkoutBitbucket(values.worktree) : null;
  const unresolved = JSON.parse(readFileSync(values.threads, "utf8"));
  const results = JSON.parse(readFileSync(values.results, "utf8"));
  const gh = values.gh ?? "gh";
  let history;
  const defer = values.worktree && !host ? (result, resolve) => {
    const repo = values.repo ?? githubRepository(git(values.worktree, ["remote", "get-url", "origin"]));
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "")) throw new Error("Provide the pull request repository with --repo.");
    const pr = Number(values.pr);
    const session = readSessionRecord(values.worktree) ?? {};
    const ticket = values.ticket ?? sessionLiveTicket(session) ?? session.ticket;
    history ??= readReviewHistory(repo, pr, { gh });
    const thread = history.find(row => row.threadId === result.threadId);
    return deferReviewThread({ worktree: values.worktree, ticket, repo, pr, thread, result, resolve, reply(comment, body) {
      const endpoint = `repos/${repo}/pulls/${pr}/comments/${comment}/replies`;
      const call = spawnSync(gh, ["api", "-X", "POST", endpoint, "--input", "-"], {
        encoding: "utf8", timeout: 30_000, input: JSON.stringify({ body }),
      });
      if (call.error || call.status !== 0) throw new Error("GitHub did not confirm the reply. Re-read the thread before retrying.");
    } });
  } : null;
  return resolveThreads(results, Array.isArray(unresolved) ? unresolved : unresolved.threads ?? [], gh,
    host ? id => host.resolveThread(values.pr, id) : null, defer);

}

if (isEntryPoint(import.meta.url)) {
  try {
    const result = main(process.argv.slice(2));
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: error.message })}\n`);
    process.exitCode = 1;
  }
}
