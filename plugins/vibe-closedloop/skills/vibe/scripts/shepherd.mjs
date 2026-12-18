#!/usr/bin/env node
// The writer shepherds its own pull request in the final stage (after QA,
// once final-merge mode is set): it polls the pull request every two minutes
// and stops at the first thing it must act on, so a conflict with main is
// merged at once instead of waiting for someone to notice it. A pull request
// that went conflicting once sat for hours with nobody watching it. Armed
// auto-merge is not the end: two approved pull requests once sat blocked for
// hours on new threads while their writers waited for the merge.
// Every unresolved thread goes through the same fix and verification flow.
//
// Usage: shepherd.mjs --pr <number> (--repo <owner/repo> | --worktree <checkout>) [--interval-seconds 120] [--max-polls <n>]
//
// Prints one JSON object when it stops:
//   {"event":"merged"}                         exit 0
//   {"event":"closed"}                         exit 2
//   {"event":"waiting","polls":n}              exit 3  (--max-polls reached)
//   {"event":"conflict","head":sha}            exit 10 (merge main now in final-merge mode, push, run shepherd again)
//   {"event":"checks-failed","failed":[...]}   exit 11 (fix on the branch, push, run shepherd again)
//   {"event":"threads","unresolved":n}         exit 13 (verify the fix or rationale, reply, resolve, then run again)
//   {"event":"unreadable","error":...}         exit 12 (three reads in a row failed)
// `gh` is read from PATH; a single failed read is retried on the next poll.
// A reply leaves the thread actionable until the host records its resolution.

import { capturedJson } from "../../../lib/vibe/scripts/captured-json.mjs";
import { checkoutBitbucket } from "../../../lib/vibe/scripts/code-host.mjs";
import { githubRepository } from "../../../lib/vibe/scripts/github-remote.mjs";
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { readThreads } from "./pr-threads.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const FIELDS = "state,mergeable,headRefOid,statusCheckRollup";
const FAILED = new Set(["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "ERROR", "STARTUP_FAILURE"]);
const MAX_READ_FAILURES = 3;
export const EXIT = { merged: 0, closed: 2, waiting: 3, conflict: 10, "checks-failed": 11, unreadable: 12, threads: 13 };

/** What one pull request read asks the writer to do, or null to keep waiting. */
export function shepherdEvent(pr) {
  if (pr.state === "MERGED") return { event: "merged" };
  if (pr.state === "CLOSED") return { event: "closed" };
  if (pr.mergeable === "CONFLICTING") return { event: "conflict", head: pr.headRefOid };
  const failed = (pr.statusCheckRollup ?? [])
    .filter((check) => FAILED.has(check.conclusion ?? check.state))
    .map((check) => check.name ?? check.context);
  if (failed.length > 0) return { event: "checks-failed", head: pr.headRefOid, failed };
  if (pr.waitingThreads > 0) return { event: "threads", head: pr.headRefOid, unresolved: pr.waitingThreads };
  return null;
}

/** Polls until an event; resolves with it. */
export async function shepherd({ pr, repo, worktree, intervalSeconds = 120, maxPolls = Infinity, read }) {
  let host;
  const readState = read ?? (() => {
    if (host === undefined) host = worktree ? checkoutBitbucket(worktree) : null;
    if (!host) {
      const githubRepo = repo ?? githubRepository(execFileSync("git", ["remote", "get-url", "origin"],
        { cwd: worktree, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
      if (!githubRepo) throw new Error("Pass --repo to identify the GitHub pull request");
      return readPr(pr, githubRepo);
    }
    if (repo && host.repository.toLowerCase() !== repo.toLowerCase()) throw new Error("--repo differs from the checkout origin");
    const view = host.pullRequest(pr, FIELDS);
    if (view.state === "MERGED" || view.state === "CLOSED") return view;
    view.mergeable = host.mergeability(pr);
    view.statusCheckRollup = host.ciStatus({ head: view.headRefOid, branch: view.headRefName });
    return { ...view, waitingThreads: unresolvedCount(host.reviewThreads(pr)) };
  });
  let failures = 0;
  for (let polls = 1; ; polls++) {
    try {
      const event = shepherdEvent(readState(pr, repo));
      failures = 0;
      if (event) return event;
    } catch (error) {
      failures++;
      if (failures >= MAX_READ_FAILURES) {
        return { event: "unreadable", error: String(error?.message ?? error).split("\n")[0] };
      }
    }
    if (polls >= maxPolls) return { event: "waiting", polls };
    await new Promise((resolve) => setTimeout(resolve, intervalSeconds * 1000));
  }
}

function readPr(pr, repo) {
  const options = { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] };
  const view = capturedJson(execFileSync("gh", ["pr", "view", String(pr), "--repo", repo, "--json", FIELDS], options));
  const threads = readThreads(repo, pr);
  if (threads === null) throw new Error("gh could not read the review threads");
  return { ...view, waitingThreads: unresolvedCount(threads) };
}

/** Count work still open on the host, even after a reply. */
function unresolvedCount(threads) {
  return threads.filter(thread => !thread.resolved).length;
}

async function main() {
  const { values } = parseArgs({
    options: { pr: { type: "string" }, repo: { type: "string" }, worktree: { type: "string" }, "interval-seconds": { type: "string" }, "max-polls": { type: "string" } },
  });
  if (!/^\d+$/.test(values.pr ?? "") || (!values.repo && !values.worktree) || (values.repo && !/^[\w.-]+\/[\w.-]+$/.test(values.repo))) {
    process.stdout.write(`${JSON.stringify({ event: "usage", error: "--pr <number> with --worktree <checkout> or --repo <owner/repo>" })}\n`);
    process.exitCode = 64;
    return;
  }
  const interval = Number(values["interval-seconds"] ?? 120);
  const result = await shepherd({
    pr: Number(values.pr),
    repo: values.repo,
    worktree: values.worktree,
    intervalSeconds: Number.isFinite(interval) && interval >= 0 ? interval : 120,
    maxPolls: values["max-polls"] ? Math.max(1, Number(values["max-polls"])) : Infinity,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = EXIT[result.event];
}

if (isEntryPoint(import.meta.url)) {
  await main();
}
