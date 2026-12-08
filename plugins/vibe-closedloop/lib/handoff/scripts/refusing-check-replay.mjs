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
// Prints one line per target and check, and `RECEIPT <path>`. Exits 1 when any check refused accepted work.

import { comparisonRef } from "../../vibe/scripts/fetched-default.mjs";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { REFUSING_CHECKS, replayedChecksTouched } from "./refusing-checks.mjs";
import { passedGateHeads } from "./proof-receipts.mjs";
import { quotedRulingOverride } from "./gate-override.mjs";
import { committedSourceIdentity } from "../../vibe/scripts/tested-head.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

export const REPLAY_RECEIPT = "vibe-refusal-replay.json";
const REGISTRY_PATH = "plugins/vibe/lib/handoff/scripts/refusing-checks.mjs";
/** The override check name: `Vibe gate override: <ticket>: refusal replay: <reason quoting the ruling>`. */
export const REFUSAL_REPLAY_OVERRIDE = "refusal replay";

const git = (worktree, args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }).trim();
const receiptPath = (worktree) => path.join(git(worktree, ["rev-parse", "--absolute-git-dir"]), REPLAY_RECEIPT);

/** Each replayed check's refusals for one target at its accepted head, `{ worktree, head, refusals: { [check]: string[] } }`. */
export function replayTarget(worktree, head, checks) {
  let base;
  try { base = git(worktree, ["rev-parse", "--verify", "refs/remotes/origin/HEAD^{commit}"]); }
  catch { base = git(worktree, ["rev-parse", "--verify", `${comparisonRef((...args) => git(worktree, args))}^{commit}`]); }
  const input = { worktree, base, head, pushed: [head], passed: passedGateHeads(worktree), bodyText: "", binding: null };
  return { worktree, head, refusals: Object.fromEntries(checks.map((name) => [name, REFUSING_CHECKS[name].replay(input)])) };
}

/**
 * Why `head` may not be raised before its changed refusing checks were replayed against real work, or null. Only a
 * repository carrying this registry at `head` is asked; `base` is the PR base commit and `bodyText` the PR body, each
 * or a function returning it.
 */
export function refusalReplayProblem(worktree, { base, head, bodyText = "", binding = null }) {
  try { git(worktree, ["cat-file", "-e", `${head}:${REGISTRY_PATH}`]); }
  catch { return null; }
  const baseOid = typeof base === "function" ? base() : base;
  const touched = replayedChecksTouched(git(worktree, ["diff", "--name-only", `${baseOid}...${head}`]).split("\n").filter(Boolean));
  if (!touched.length || quotedRulingOverride(typeof bodyText === "function" ? bodyText() : bodyText, binding, REFUSAL_REPLAY_OVERRIDE)) return null;
  const fix = `run refusing-check-replay.mjs --worktree ${worktree} --target <a real long-lived worktree>... on this head, or add "Vibe gate override: <ticket>: ${REFUSAL_REPLAY_OVERRIDE}: <the quoted ruling>"`;
  const file = receiptPath(worktree);
  const receipt = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  if (receipt?.treeSha256 !== committedSourceIdentity(worktree, head).treeSha256) {
    return `it changes refusing checks (${touched.join(", ")}) that have not been replayed against real work on this head; ${fix}`;
  }
  const missing = touched.filter((name) => !receipt.checks?.includes(name));
  if (missing.length || !receipt.targets?.length) return `the refusal replay on this head does not cover ${missing.length ? missing.join(", ") : "any real target"}; ${fix}`;
  const refused = receipt.targets.flatMap((target) => touched.filter((name) => target.refusals?.[name] > 0).map((name) => `${name} refused ${target.refusals[name]} at ${target.head.slice(0, 12)}`));
  return refused.length ? `the refusal replay shows checks refusing accepted work (${refused.join("; ")}); fix them, or add "Vibe gate override: <ticket>: ${REFUSAL_REPLAY_OVERRIDE}: <the quoted ruling>"` : null;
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
  return targets.some((target) => Object.values(target.refusals).some((count) => count > 0)) ? 1 : 0;
}

if (isEntryPoint(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 2; }
}
