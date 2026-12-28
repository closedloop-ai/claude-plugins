import { readGitInventory } from "../../../lib/vibe/scripts/git-inventory.mjs";
import { committedFile } from "../../../lib/vibe/scripts/tested-head.mjs";
import { pathFilteredPullRequestWorkflows } from "../../vibe/scripts/dist/main-sync.mjs";
import { leftByRuling } from "./targeted-tests-ruling.mjs";
import { verifiedMainFailureEvidence } from "../../vibe/scripts/pre-pr-lanes-failures.mjs";

/**
 * A run that failed the same way on the main the session captured: the
 * session did not cause it, so it never stops the pull request, and the body
 * records the matching failures. `mainSha` is the captured
 * main the same command also failed on.
 */
export function isMainPreexisting(run) {
  return run?.status === "main-preexisting" && verifiedMainFailureEvidence(run);
}

export function passedOrMainPreexisting(run) {
  return run?.status === "passed" || isMainPreexisting(run);
}

// A step that is exactly a dependency install or tool setup checks nothing; one that reads `${{ }}` expressions or the
// runner's files cannot run locally as written.
const SETUP_COMMAND = /^(?:corepack\s+enable|(?:pnpm|npm|yarn|bun)\s+(?:install|ci|i|fetch|setup)|uv\s+(?:sync|pip\s+install)|pip\s+install|npx\s+playwright\s+install)(?=\s|$)[^\n;&|]*$/;
const RUNNER_BOUND = /\$\{?(?:GITHUB|RUNNER)_[A-Z_]+|\$\{\{/;

/** Whether a step only installs dependencies or sets up a tool. */
export const isSetupCommand = (command) => SETUP_COMMAND.test(command);

/** Read regular workflow files at the candidate commit. */
export function workflowsAt(worktree, commit) {
  return readGitInventory(worktree, ["ls-tree", "-rz", "--full-tree", commit, "--", ".github/workflows/"]).split("\0")
    .filter(line => /^100(?:644|755) blob /.test(line))
    .map(line => line.slice(line.indexOf("\t") + 1))
    .filter(file => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file))
    .map(file => ({ path: file, text: committedFile(worktree, commit, file).toString("utf8") }));
}

/**
 * A pull_request workflow whose path filter the diff satisfies runs in CI whatever the repository's lane selector names.
 * Every run step of its jobs that can run on a passing pull request needs a passing (or main-preexisting) run of exactly
 * that command on the tested commit, so no preparing step can stand in for the check; only an exact install is exempt.
 * A step that cannot run locally as written (it reads `${{ }}` expressions or the runner's files), or a job with no run
 * step, may instead carry a `not-run` row on the tested commit naming the command (or `<workflow> job <job>`) with its
 * reason, so the gap stays visible. Report unreadable workflows separately from the checks other workflows require.
 * The declared workflow lane source is checked lane by lane elsewhere.
 */
export function pathWorkflowProblems(runsFile, changed, workflows, commit, options) {
  const declared = runsFile?.targetedInventory?.laneReport?.source?.path;
  const runs = [...(runsFile?.runs ?? []), ...(runsFile?.testRuns ?? [])];
  const onCommit = runs.filter((run) => Boolean(commit) && run?.commit === commit);
  const ruled = new Set(runs.filter(run => leftByRuling(run, options?.rulingId)).map(run => run.command));
  const ran = new Set(onCommit.filter(passedOrMainPreexisting).map((run) => run.command).filter(hasEvidenceText).map((command) => command.trim()));
  const leftNotRun = new Set(onCommit.filter((run) => run.status === "not-run" && hasEvidenceText(run.reason)).map((run) => run.command).filter(hasEvidenceText).map((command) => command.trim()));
  return workflows.filter((file) => file.path !== declared).flatMap((file) => {
    let matched;
    try { matched = pathFilteredPullRequestWorkflows([file], changed, options); }
    catch (error) { return [error.message]; }
    return matched.flatMap((workflow) => workflow.jobChecks.flatMap(({ job, command }) => {
      const name = command ?? `${workflow.path} job ${job}`;
      if (command !== null && isSetupCommand(command)) return [];
      if (ran.has(name) || ruled.has(name) || ((command === null || RUNNER_BOUND.test(command)) && leftNotRun.has(name))) return [];
      const how = command === null || RUNNER_BOUND.test(command) ? "a passing run, or a not-run row with its reason," : "a passing run";
      const relevance = options?.includeUnfiltered ? "can run on" : "runs on";
      return [`${workflow.path} job ${job} ${relevance} this pull request (changed paths: ${workflow.matchedFiles.slice(0, 3).join(", ")}); record ${how} on the tested commit for \`${name}\``];
    }));
  });
}

/** Whether the evidence supplies a nonblank text field. */
export function hasEvidenceText(value) {
  return typeof value === "string" && value.trim() !== "";
}
