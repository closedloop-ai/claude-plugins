#!/usr/bin/env node
// Replays one workflow-recipe lane on the heavy host, as `pre-pr-lanes.mjs run --fleet-where remote` sends it through
// `fleet.sh <orchDir> remote slot heavy ... --installed-plugin-script`. A workflow recipe once could only be recorded
// after a cloud run, so a lane CI runs in a job (its own Node, `CI`, Python and none of the agent's variables) had no
// route on the fleet's own heavy host. The job's steps run with cloud-workflow-runner.mjs runWorkflowLane in a private
// clone of the exact commit: its setup actions give the job's Node major and Python, its environment keeps only PATH,
// CI and TERM from the host, and every step sees the job's and workflow's `env`.
//
// Usage: workflow-lane-replay.mjs <commit> <recipe as base64url JSON>   (run in the worktree at that commit)
// Exits with the job's exit code, or 78 with `CLOUD_WORKFLOW_NOT_RUN <reason>` when the job never ran.

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { jobLaneLimit, pullRequestBase, runWorkflowLane, workflowLaneEnvironment, WORKFLOW_NOT_RUN } from "./cloud-workflow-runner.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { FLEET_REFUSALS } from "./fleet-lane-exits.mjs";

export const REPLAY_NOT_RUN_EXIT = 78;
export const WORKFLOW_WITNESS = "VIBE_WORKFLOW_WITNESS ";

/** Keep the transport's reserved exits distinct from a job's own exit. */
export const replayedJobStatus = (exitCode) => FLEET_REFUSALS.has(exitCode) ? 1 : exitCode;

/** Run the recipe's job in `checkout` at `commit`; `{ exitCode }`, or `{ exitCode: 78, notRun }` when it never ran. */
export function replayWorkflowLane(checkout, commit, encoded, { run = runWorkflowLane, witness = () => {} } = {}) {
  let work = null;
  try {
    const git = (...args) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const head = git("rev-parse", "HEAD");
    if (!/^[0-9a-f]{40}$/.test(commit ?? "") || head !== commit) throw new Error(`the worktree HEAD ${head || "(none)"} is not the lane commit ${commit}`);
    const gitTree = git("rev-parse", "--verify", `${head}^{tree}`);
    if (!/^[0-9a-f]{40}$/.test(gitTree ?? "")) throw new Error("the workflow runner could not capture its Git tree");
    const command = Buffer.from(encoded ?? "", "base64url").toString("utf8");
    const definition = JSON.parse(command);
    if (!definition?.job?.steps) throw new Error("the recipe names no job steps");
    work = mkdtempSync(path.join(os.tmpdir(), "vibe-workflow-replay-"));
    const base = pullRequestBase(checkout);
    // A step fetches from this worktree: the lane's private home holds no key for a network origin.
    const { exitCode } = run({ checkout, commit, definition, work, base, origin: checkout, limit: jobLaneLimit(definition.job) });
    witness({ head, gitTree, command, exitCode, environment: {
      CI: "true", GITHUB_BASE_REF: base ?? "", ...workflowLaneEnvironment(definition),
    } });
    return { exitCode };
  } catch (error) {
    return { exitCode: REPLAY_NOT_RUN_EXIT, notRun: String(error.message).replace(/\s+/g, " ").slice(0, 300) };
  } finally {
    if (work) rmSync(work, { recursive: true, force: true });
  }
}

if (isEntryPoint(import.meta.url)) {
  const [commit, encoded] = process.argv.slice(2);
  const outcome = replayWorkflowLane(realpathSync(process.cwd()), commit, encoded, {
    witness: (value) => process.stdout.write(WORKFLOW_WITNESS + JSON.stringify(value) + "\n"),
  });
  if (outcome.notRun) process.stderr.write(`${WORKFLOW_NOT_RUN} ${outcome.notRun}\n`);
  if (!outcome.notRun && FLEET_REFUSALS.has(outcome.exitCode)) {
    process.stderr.write(`fleet: started workflow job returned reserved exit ${outcome.exitCode}; recording lane failure\n`);
    process.exitCode = replayedJobStatus(outcome.exitCode);
  } else {
    process.exitCode = outcome.exitCode;
  }
}
