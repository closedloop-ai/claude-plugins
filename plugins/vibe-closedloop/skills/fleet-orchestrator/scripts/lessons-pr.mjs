#!/usr/bin/env node
// Is a lessons PR already open? Lessons ship as one combined PR per plugin
// repo, added to until it merges; four stacked lessons PRs once conflicted
// with main and had to be restacked. Run it before opening a lessons PR.
//
// Usage: lessons-pr.mjs --repo <owner/repo> [--match <regex, default "lesson">]
//
// Lists your open PRs in the repo whose title or branch matches. Prints
// `OPEN <url> <branch>: push this batch onto that branch` for each and records the suggested route;
// prints `no open lessons PR` and exits 0 when none matches, and exits 2 when
// gh cannot answer. `LESSONS_GH` overrides the gh binary.

import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";
import { capturedJson } from "../../../lib/vibe/scripts/captured-json.mjs";
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

/** Open PRs whose title or branch matches `pattern`. */
export function openLessonsPrs(prs, pattern) {
  return prs.filter((pr) => pattern.test(pr?.title ?? "") || pattern.test(pr?.headRefName ?? ""));
}

/** Discover the current author's open lessons PRs using the same repository and pattern as the CLI. */
export function findOpenLessonsPrs(repo, pattern = /lesson/i) {
  const out = execFileSync(process.env.LESSONS_GH || "gh", ["pr", "list", "-R", repo, "--state", "open", "--author", "@me", "--json", "number,title,headRefName,url"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
  return openLessonsPrs(capturedJson(out), pattern);
}

function main(argv) {
  const { values } = parseArgs({ args: argv, options: { repo: { type: "string" }, match: { type: "string" } } });
  if (!values.repo) {
    throw new Error("Usage: lessons-pr.mjs --repo <owner/repo> [--match <regex>]");
  }
  const open = findOpenLessonsPrs(values.repo, new RegExp(values.match ?? "lesson", "i"));
  for (const pr of open) process.stdout.write(`OPEN ${pr.url} ${pr.headRefName}: push this batch onto that branch\n`);
  if (open.length === 0) process.stdout.write("no open lessons PR\n");
  if (open.length) policyAdvisory({ code: "LESSONS_PR_OPEN", found: open.map(({ headRefName }) => headRefName).join(', '),
    suggest: "send this lessons batch to the existing pull request branch" });
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
