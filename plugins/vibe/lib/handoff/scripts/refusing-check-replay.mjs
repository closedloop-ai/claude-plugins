#!/usr/bin/env node
// Replays the registered refusing checks (refusing-checks.mjs) against real worktrees, each at the head it already had
// accepted (its pushed upstream unless named), and writes the result as a receipt for the pull request's head. PR create
// refuses a pull request that changes a replayed check's source without a receipt for its exact tree that covers the
// changed checks, names at least one real target, and shows no refusal of accepted work, unless a ticketed gate override
// for "refusal replay" quotes the ruling that allows them (operator rulings, 2026-12-02 about 9:10 and 9:15 PM CST).
// Targets are only read, apart from the unreferenced merge objects `git merge-tree --write-tree` leaves in their
// object stores.
//
// Usage: refusing-check-replay.mjs --worktree <the pull request's worktree> --target <worktree>[@<accepted head>]...
//        [--check <registered check>]...
// Prints one line per target and check and records findings with the receipt.

import { policyAdvisory } from "../../vibe/scripts/policy-advisory.mjs";
import { comparisonRef } from "../../vibe/scripts/fetched-default.mjs";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { REFUSING_CHECKS } from "./refusing-checks.mjs";
import { passedGateHeads } from "./proof-receipts.mjs";
import { committedSourceIdentity } from "../../vibe/scripts/tested-head.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

export const REPLAY_RECEIPT = "vibe-refusal-replay.json";

const git = (worktree, args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }).trim();
const receiptPath = (worktree) => path.join(git(worktree, ["rev-parse", "--absolute-git-dir"]), REPLAY_RECEIPT);

/** Each replayed check's refusals for one target at its accepted head, `{ worktree, head, refusals: { [check]: string[] } }`. */
export function replayTarget(worktree, head, checks) {
  const base = git(worktree, ["rev-parse", "--verify", `${comparisonRef((...args) => git(worktree, args))}^{commit}`]);
  const input = { worktree, base, head, pushed: [head], passed: passedGateHeads(worktree), bodyText: "", binding: null };
  return { worktree, head, refusals: Object.fromEntries(checks.map((name) => [name, REFUSING_CHECKS[name].replay(input)])) };
}

function main(argv) {
  const { values } = parseArgs({ args: argv, options: { worktree: { type: "string" }, target: { type: "string", multiple: true }, check: { type: "string", multiple: true } } });
  if (!values.worktree || !values.target?.length) throw new Error("usage: refusing-check-replay.mjs --worktree <path> --target <worktree>[@<head>]... [--check <name>]...");
  const checks = values.check?.length ? values.check : Object.keys(REFUSING_CHECKS).filter((name) => REFUSING_CHECKS[name].replay);
  const unknown = checks.filter((name) => !REFUSING_CHECKS[name]?.replay);
  if (unknown.length) throw new Error(`not a replayed check: ${unknown.join(", ")}`);
  const targets = values.target.map((spec) => {
    const [worktree, named] = spec.split("@");
    const head = git(worktree, ["rev-parse", "--verify", `${named || "@{upstream}"}^{commit}`]);
    const replayed = replayTarget(worktree, head, checks);
    for (const name of checks) process.stdout.write(`${head.slice(0, 12)} ${worktree} ${name}: ${replayed.refusals[name].length}\n`);
    return { ...replayed, refusals: Object.fromEntries(Object.entries(replayed.refusals).map(([name, lines]) => [name, lines.length])) };
  });
  const head = git(values.worktree, ["rev-parse", "HEAD"]);
  const file = receiptPath(values.worktree);
  writeFileSync(file, `${JSON.stringify({ head, treeSha256: committedSourceIdentity(values.worktree, head).treeSha256, checks, targets, at: new Date().toISOString() }, null, 2)}\n`);
  process.stdout.write(`RECEIPT ${file}\n`);
  const findings = targets.flatMap(({ head, refusals }) => Object.entries(refusals).flatMap(([name, count]) =>
    count ? [`${name}: ${count} findings at ${head.slice(0, 12)}`] : []));
  if (findings.length) policyAdvisory({ code: "CHECK_REPLAY_FINDINGS", worktree: values.worktree, found: findings.join("; "),
    suggest: "inspect the replay receipt and fix checks that rejected accepted work" });
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 2; }
}
