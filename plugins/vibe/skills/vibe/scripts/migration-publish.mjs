#!/usr/bin/env node
// Pushing a migration publishes it. A vibe branch push once ran preview CI
// that applied an unreviewed migration to two shared preview schemas, and the
// later fix needed a cleanup run; a takeover writer found another migration's
// trigger had moved quadratic cost onto every insert (10 s per insert), which
// its handoff had called done. So before the first push, each new migration
// needs a test that runs it, and one that adds a trigger, a function or
// per-row work needs a measured scale test, both recorded in the change log:
//   Migration test: <migration id>: <test file>
//   Scale test: <migration id>: <test file>: <n> rows, <time per write or total>
// The test file must exist at HEAD; an existing test that applies every
// migration counts, since a vibe session writes no tests unless asked for a
// pull request. The migration id is its folder name
// (`migrations/<id>/migration.sql`) or its file name without `.sql`.
//
// Usage: migration-publish.mjs --worktree <path> --since <the last pushed commit, or the session's base commit> [--main <the main the session merged>] [--change-log <file>]
// Prints {"ok","migrations","problems"} and records missing evidence.
//
// A migration the branch got by merging main is main's, not the session's: one
// that main already has (`--main`, by default the branch's merge-base with
// origin/main, which is the main it merged) is left out (two
// migrations a main merge brought in blocked a publication twice).

import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";
import { comparisonRef } from "../../../lib/vibe/scripts/fetched-default.mjs";
import { readGitInventory } from "../../../lib/vibe/scripts/git-inventory.mjs";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { escapeRegExp } from "../../handoff/scripts/source-imports.mjs";
import { isTestFile } from "./test-files.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const { git } = await vibeCore("lib/vibe/scripts/session-record.mjs");
const { failScript } = await vibeCore("lib/vibe/scripts/provider.mjs");

const MIGRATION = /(?:^|\/)migrations\/(?:([^/]+)\/[^/]+|([^/]+))\.sql$/;
const PER_ROW_WORK = /\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?(?:TRIGGER|FUNCTION|PROCEDURE)\b|\bFOR\s+EACH\s+ROW\b/i;
const MEASUREMENT = /\d[\d,_]*\s*(?:k\s*)?rows?\b.*\d+(?:\.\d+)?\s*(?:ms|s|seconds?|milliseconds?)\b/i;

/** The migration id of a SQL file under a `migrations` directory, or null. */
export function migrationId(file) {
  const match = MIGRATION.exec(file);
  if (!match) return null;
  return match[1] ?? match[2];
}

/**
 * Problems with the new migrations in `added` (`{path, sql}` each) against the
 * change log; `exists(file)` says whether a recorded test file is at HEAD.
 */
export function migrationProblems(added, changeLog, exists) {
  const problems = [];
  for (const { path: file, sql } of added) {
    const id = migrationId(file);
    const recorded = (label) => {
      const match = new RegExp(String.raw`^\s*(?:[-*]\s+)?${label}:\s*${escapeRegExp(id)}:\s*(\S+?)(?::\s*(.*))?\s*$`, "m").exec(changeLog);
      return match ? { test: match[1], rest: match[2] ?? "" } : null;
    };
    const test = recorded("Migration test");
    if (!test) {
      problems.push(`${file}: no \`Migration test: ${id}: <test file>\`; pushing applies it to shared preview schemas, so a test that runs it comes first`);
    } else if (!isTestFile(test.test) || !exists(test.test)) {
      problems.push(`${file}: the recorded migration test ${test.test} is not a test file at HEAD`);
    }
    if (PER_ROW_WORK.test(sql)) {
      const scale = recorded("Scale test");
      if (!scale) {
        problems.push(`${file}: adds a trigger, function or per-row work with no \`Scale test: ${id}: <test file>: <n> rows, <time>\`; measure it at production scale before the first push`);
      } else if (!isTestFile(scale.test) || !exists(scale.test) || !MEASUREMENT.test(scale.rest)) {
        problems.push(`${file}: the scale test line needs a test file at HEAD and a measurement (<n> rows, <time>), got "${scale.test}: ${scale.rest}"`);
      }
    }
  }
  return problems;
}

function main(argv) {
  const { values } = parseArgs({ args: argv, options: { worktree: { type: "string" }, since: { type: "string" }, main: { type: "string" }, "change-log": { type: "string" } } });
  if (!values.worktree || !values.since) {
    throw new Error("Usage: migration-publish.mjs --worktree <path> --since <commit> [--change-log <file>]");
  }
  const worktree = path.resolve(values.worktree);
  const onMain = mainFiles(worktree, values.main);
  const files = git(worktree, ["diff", "--name-only", "--diff-filter=A", `${values.since}..HEAD`]).split("\n")
    .filter((file) => migrationId(file) && !onMain.has(file));
  const added = files.map((file) => ({ path: file, sql: git(worktree, ["show", `HEAD:${file}`]) }));
  const logFile = values["change-log"] ?? path.join(git(worktree, ["rev-parse", "--absolute-git-dir"]), "vibe-changes.md");
  const changeLog = existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
  const tracked = new Set(readGitInventory(worktree, ["ls-tree", "-r", "--name-only", "HEAD"]).trim().split("\n"));
  const problems = migrationProblems(added, changeLog, (file) => tracked.has(file));
  process.stdout.write(`${JSON.stringify({ ok: problems.length === 0, migrations: files, problems }, null, 2)}\n`);
  if (problems.length) policyAdvisory({ code: "MIGRATION_EVIDENCE_UNVERIFIED", worktree: values.worktree, found: problems.join('; '),
    suggest: "record the missing migration evidence in the change log" });
  return 0;
}

/** The files of the main the session merged; none when there is no such main to read. */
function mainFiles(worktree, main) {
  let ref = main;
  if (!ref) {
    try { ref = git(worktree, ["merge-base", "HEAD", comparisonRef((...args) => git(worktree, args))]); } catch { return new Set(); }
  }
  return new Set(readGitInventory(worktree, ["ls-tree", "-r", "--name-only", ref]).trim().split("\n").filter(Boolean));
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.exitCode = failScript(error, 2);
  }
}
