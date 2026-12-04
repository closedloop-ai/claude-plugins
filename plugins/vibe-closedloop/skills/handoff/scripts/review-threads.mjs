#!/usr/bin/env node
// Resolves pull request review threads after a fix pass, and only after the
// verification check below passes in this same process (operator lessons,
// 2026-10-19 and 2026-10-20: threads were resolved while partly fixed, and
// again before their verification had run). A fix requires the full fixing SHA
// and independent verification. A human rationale can resolve with the same
// independent verification when the repository permits resolution. Partial
// answers and rationales without verification stay open. A flag-gated fix
// names the test or missing-tests entry pinning flag-off behavior to main.
// Every unresolved thread from the pull request needs a result.
// Any problem resolves nothing.
// One review round per pull request (operator ruling, 2026-10-22): a thread
// raised after the round-one fixes were pushed (`"round": "later"`) is never
// fixed in it; its result is `followup` (`followupUrl`, the pull request's one
// follow-up ticket, from review-followup.mjs) or `invalid` (`reason`), and it
// is resolved after that reply, so it never blocks the merge. That holds only
// during the delivery phase: once the program's core work is done the ruling
// is retired (operator, 2026-10-22) and every valid finding is fixed here, so
// a `later` result needs `singleReviewRuling` (the ruling in force) in results.json.
// A scheduled review bot posts under a teammate's account and can ask for a fix
// on one pull request and the opposite on the next (2026-10-24). Its thread
// (`"source": "bot"`) is fixed only when the finding reproduces and the fix
// stays contained; otherwise it is answered `reason` with the `evidence` that
// it does not, and resolved.
//
// Usage:
//   review-threads.mjs resolve --results <results.json> --threads <threads.json> [--gh <gh CLI>]
//
// results.json: {"writer": "<writer id>", "threads": [{"threadId", "commentId",
//   "result": "fixed"|"partial"|"reason", "fixingCommit", "remaining", "reason",
//   "round": "later" with "result": "followup"|"invalid" and "followupUrl" or "reason",
//   "verification": {"by", "verdict": "verified"|"not-verified", "evidence"},
//   "flagGated", "flagOffEqualsMain": "test:<path>"|"missing-test:<entry>",
//   "source": "bot"|"human" (default human), "evidence" for a bot thread answered reason}], "singleReviewRuling"}
// threads.json: the environment worker's `reviewThreads: read` list.
// Prints {"ok", "resolved", "replyOnly", "problems"}; exits 1 on any problem.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { checkoutBitbucket } from "../../../lib/vibe/scripts/code-host.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const WRITER_ROLE = "vibe-change-worker";
const COMMIT = /^[0-9a-f]{40}$/;
const FLAG_OFF_EVIDENCE = /^(?:test|missing-test):\S/;
const RESOLVE = "mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}";

/** Splits threads into the ones to resolve and the ones that only get a reply, with every problem found. */
export function checkThreads(results, unresolved) {
  const problems = [];
  const resolve = [];
  const replyOnly = [];
  const writer = typeof results?.writer === "string" ? results.writer : "";
  const threads = Array.isArray(results?.threads) ? results.threads : [];
  if (!writer) problems.push("results name no writer");
  for (const thread of threads) {
    const id = typeof thread?.threadId === "string" && thread.threadId ? thread.threadId : undefined;
    if (!id || !Number.isInteger(thread?.commentId)) {
      problems.push(`a thread result lacks threadId or a numeric commentId: ${JSON.stringify(thread)}`);
      continue;
    }
    const found = problemsFor(thread, writer);
    if (thread.round === "later" && !text(results.singleReviewRuling)) {
      found.push("a later round is deferred only while the single-review ruling is in force (singleReviewRuling); after core work, fix it here");
    }
    problems.push(...found.map((problem) => `${id}: ${problem}`));
    if (!found.length) {
      const ready = thread.round === "later" || thread.result === "fixed"
        || (thread.result === "reason" && (thread.source === "bot" || thread.verification !== undefined));
      (ready ? resolve : replyOnly).push(id);
    }
  }
  const answered = new Set(threads.map((thread) => thread?.threadId));
  for (const thread of unresolved) {
    if (thread?.threadId && !answered.has(thread.threadId)) problems.push(`${thread.threadId}: unresolved thread has no result`);
  }
  return { ok: problems.length === 0, resolve, replyOnly, problems };
}

/** Runs the check, then resolves its threads through `gh`; a failed check makes no call at all. */
export function resolveThreads(results, unresolved, gh = "gh", resolve = null) {
  const checked = checkThreads(results, unresolved);
  if (!checked.ok) return { ok: false, resolved: [], replyOnly: checked.replyOnly, problems: checked.problems };
  const resolved = [];
  for (const id of checked.resolve) {
    if (resolve) {
      try { resolve(id); }
      catch (error) { return { ok: false, resolved, replyOnly: checked.replyOnly, problems: [`${id}: resolve failed: ${error.message}`] }; }
      resolved.push(id);
      continue;
    }
    const call = spawnSync(gh, ["api", "graphql", "-f", `query=${RESOLVE}`, "-f", `id=${id}`], { encoding: "utf8" });
    if (call.error || call.status !== 0) {
      return { ok: false, resolved, replyOnly: checked.replyOnly, problems: [`${id}: resolve failed: ${(call.stderr ?? "").trim().slice(0, 300)}`] };
    }
    resolved.push(id);
  }
  return { ok: true, resolved, replyOnly: checked.replyOnly, problems: [] };
}

function problemsFor(thread, writer) {
  if (thread.round === "later") {
    if (thread.result === "followup") return /^https:\/\/\S+$/.test(thread.followupUrl ?? "") ? [] : ["a later-round finding replies with its follow-up ticket's link (followupUrl)"];
    if (thread.result === "invalid") return text(thread.reason) ? [] : ["an invalid later-round finding carries its reason"];
    return ["a later-round thread is never fixed in this pull request; its result is followup (the one follow-up ticket) or invalid"];
  }
  if (!["fixed", "partial", "reason"].includes(thread.result)) return [`result must be fixed, partial or reason, not ${JSON.stringify(thread.result)}`];
  const problems = [];
  if (thread.result === "partial" && !text(thread.remaining)) problems.push("a partial fix names what remains");
  if (thread.result === "reason" && !text(thread.reason)) problems.push("a reasoned answer carries its reason");
  if (thread.source !== undefined && !["bot", "human"].includes(thread.source)) problems.push(`source must be bot or human, not ${JSON.stringify(thread.source)}`);
  if (thread.source === "bot" && thread.result !== "fixed" && !text(thread.evidence)) {
    problems.push("a bot finding left unfixed carries the evidence that it does not reproduce or would not stay contained");
  }
  if (thread.result === "fixed") {
    if (!COMMIT.test(thread.fixingCommit ?? "")) problems.push("a fixed thread names the full fixing commit SHA");
    problems.push(...verificationProblems(thread.verification, writer, "fix"));
  }
  if (thread.result === "reason" && thread.source !== "bot" && thread.verification !== undefined) {
    problems.push(...verificationProblems(thread.verification, writer, "rationale"));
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
    return [`the reviewer has not verified the ${subject} with evidence; reply and leave it open`];
  }
  return [];
}

function text(value) {
  return typeof value === "string" && value.trim() !== "";
}

function main(argv) {
  const [command, ...rest] = argv;
  if (command !== "resolve") throw new Error("command must be resolve");
  const { values } = parseArgs({ args: rest, options: { results: { type: "string" }, threads: { type: "string" }, gh: { type: "string" }, worktree: { type: "string" }, pr: { type: "string" } } });
  if (!values.results || !values.threads) throw new Error("--results and --threads are required");
  if (Boolean(values.worktree) !== Boolean(values.pr) || (values.pr && !/^\d+$/.test(values.pr))) {
    throw new Error("Pass --worktree and a numeric --pr together to select the code host");
  }
  const host = values.worktree ? checkoutBitbucket(values.worktree) : null;
  const unresolved = JSON.parse(readFileSync(values.threads, "utf8"));
  return resolveThreads(JSON.parse(readFileSync(values.results, "utf8")),
    Array.isArray(unresolved) ? unresolved : unresolved.threads ?? [], values.gh, host ? id => host.resolveThread(values.pr, id) : null);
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
