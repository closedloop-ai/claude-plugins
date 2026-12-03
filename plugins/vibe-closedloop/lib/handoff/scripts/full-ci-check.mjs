// A pull request to a repository whose vibe-handoff-paths.json declares a github-workflow lane source is refused at PR
// create and the fleet push-check until every job and matrix entry of that workflow, read at the PR head, has a passing
// run of the head's exact tree recorded by pre-pr-lanes.mjs with its run witness, unless a ticketed gate override for
// "ci lanes" quotes the ruling that allows the skip (operator ruling, 2026-12-02 about 9:10 PM CST: "stop allowing
// things like this to even make it to a PR without adequate testing"). A pull request once opened after only its
// focused test files ran, and CI failed on tests outside them and on a missed plugin version bump.
//
// Usage: full-ci-check.mjs report --worktree <path>   writes the workflow lane report for HEAD into the git dir and
//        prints `REPORT <file>` and one `UNRUN <job>` line per job still to run with
//        pre-pr-lanes.mjs run --fleet-where remote --fleet-orch <orchestrator dir> --fleet-owner <name> --worktree <path>
//        --head <HEAD> --command '<recipe>' --report <file> (the recipe is the job's `command` in the report; the heavy
//        host needs a worktree at the same path and HEAD). Exits 1 while any job is unrun.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { workflowLaneDefinitions } from "../../vibe/scripts/workflow-lane-definitions.mjs";
import { committedSourceIdentity } from "../../vibe/scripts/tested-head.mjs";
import { witnessProblem } from "../../../skills/vibe/scripts/lane-run-witness.mjs";
import { LANE_RECORDS_FILE } from "../../../skills/vibe/scripts/lane-outcomes.mjs";
import { quotedRulingOverride } from "./gate-override.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

// Push-check asks the pre-PR checks (this one and the e2e gate) only of a row whose pull request was opened at or after
// the operator's ruling, decided by its creation time. A row with no pull request yet is asked at PR create instead,
// before the pull request exists, and one opened before the ruling keeps the push-check it had, since GitHub runs its
// full CI on every push. Operator ruling, 2026-12-02 9:10 PM CST (03:10 UTC): a push guard that refused 551 tests
// "should have been caught before a PR was even raised", and no work should "make it to a PR without adequate
// testing"; orchestrator rulings the same night: the cutoff is that ruling's time, and a check may not refuse at
// push-check in-flight work already accepted there, since the ruling is about what reaches a pull request.
export const FULL_CI_GATE_SINCE = "2026-12-03T03:10:00Z";

/** Whether push-check asks the pre-PR checks of a row whose pull request was created at `createdAt` (null: none yet). */
export function pushCheckAsksPrePrChecks(createdAt) {
  return createdAt !== null && Date.parse(createdAt) >= Date.parse(FULL_CI_GATE_SINCE);
}

/** The override check name: `Vibe gate override: <ticket>: ci lanes: <reason quoting the ruling>`. */
export const CI_LANES_OVERRIDE = "ci lanes";

const git = (worktree, args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });

/** The declared workflow's path and lanes at `head`, or null when the repository declares no github-workflow lane source there. */
export function declaredWorkflowLanes(worktree, head) {
  let source;
  try { source = JSON.parse(git(worktree, ["show", `${head}:vibe-handoff-paths.json`])).laneSource; }
  catch { return null; }
  if (source?.kind !== "github-workflow" || typeof source.path !== "string") return null;
  return { path: source.path, lanes: workflowLaneDefinitions(git(worktree, ["show", `${head}:${source.path}`])) };
}

/** The lane records pre-pr-lanes.mjs keeps in the worktree's git dir. */
function laneRecords(worktree) {
  const file = path.join(git(worktree, ["rev-parse", "--absolute-git-dir"]).trim(), LANE_RECORDS_FILE);
  if (!existsSync(file)) return [];
  const records = JSON.parse(readFileSync(file, "utf8"));
  return Array.isArray(records) ? records : [];
}

/** The declared workflow lanes with no witnessed passing run of `head`'s tree, as `[{ name, command }]`; [] when none are declared. */
export function unrunCiLanes(worktree, head) {
  const declared = declaredWorkflowLanes(worktree, head);
  if (!declared) return [];
  const tree = committedSourceIdentity(worktree, head).treeSha256;
  const records = laneRecords(worktree);
  return declared.lanes.filter(({ command }) => !records.some((record) => record?.command === command && record.result === "pass"
    && record.targeted === undefined && record.source?.treeSha256 === tree && !witnessProblem(record)));
}

/** Why `head` may not be raised as a pull request yet, or null. `bodyText` may be a function, read only when a job is unrun. */
export function fullCiProblem(worktree, head, { bodyText = "", binding = null } = {}) {
  const unrun = unrunCiLanes(worktree, head);
  if (!unrun.length || quotedRulingOverride(typeof bodyText === "function" ? bodyText() : bodyText, binding, CI_LANES_OVERRIDE)) return null;
  return `every CI workflow job runs in full on the exact head before a pull request, and ${unrun.length} have no witnessed passing run of ${head.slice(0, 12)}: `
    + `${unrun.map(({ name }) => name).join(", ")}; full-ci-check.mjs report --worktree ${worktree} names each job's run, `
    + `or add "Vibe gate override: <ticket>: ${CI_LANES_OVERRIDE}: <the quoted ruling>"`;
}

/** Write the declared workflow's lane report for `head` (the JSON pre-pr-lanes.mjs takes as --report) into the git dir. */
export function writeWorkflowLaneReport(worktree, head) {
  const declared = declaredWorkflowLanes(worktree, head);
  if (!declared) throw new Error("the repository declares no github-workflow lane source in vibe-handoff-paths.json");
  const content = git(worktree, ["show", `${head}:${declared.path}`]);
  const file = path.join(git(worktree, ["rev-parse", "--absolute-git-dir"]).trim(), "vibe-ci-lane-report.json");
  writeFileSync(file, `${JSON.stringify({ source: { kind: "github-workflow", path: declared.path, commit: head, sha256: createHash("sha256").update(content).digest("hex") },
    matches: declared.lanes.map(({ name, command }) => ({ name, command })) }, null, 2)}\n`);
  return file;
}

function main(argv) {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: { worktree: { type: "string" } } });
  if (positionals[0] !== "report" || !values.worktree) throw new Error("usage: full-ci-check.mjs report --worktree <path>");
  const head = git(values.worktree, ["rev-parse", "HEAD"]).trim();
  process.stdout.write(`REPORT ${writeWorkflowLaneReport(values.worktree, head)}\n`);
  const unrun = unrunCiLanes(values.worktree, head);
  for (const { name } of unrun) process.stdout.write(`UNRUN ${name}\n`);
  return unrun.length ? 1 : 0;
}

if (isEntryPoint(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 2; }
}
