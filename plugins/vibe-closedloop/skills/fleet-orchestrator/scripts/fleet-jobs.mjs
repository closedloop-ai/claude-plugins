// The writer launch declares its expected jobs in the program's fleetops job records, so nobody has to remember them.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";

const FLEET_JOB = fileURLToPath(new URL("../../fleetops/scripts/fleet_job.py", import.meta.url));

/** With <orchDir>/fleetops set up: expand a writer kind's jobs and record a ready head as its source. Warns, never throws. */
export function recordFleetJobs(orchDir, writer, { isNew, writerKind, ready }) {
  const dir = path.join(orchDir, "fleetops");
  if (!existsSync(path.join(dir, "assignment.md"))) return;
  const calls = [];
  if (writerKind) calls.push(["expand", "--writer", writer, "--writer-kind", writerKind]);
  else if (isNew) warn(orchDir, `writer ${writer} was added without --writer-kind, so its expected jobs are not declared`);
  if (ready) calls.push(["source", "--round", writer, "--head", ready]);
  for (const args of calls) {
    const run = spawnSync(process.env.FLEETOPS_PYTHON || "python3", [FLEET_JOB, dir, ...args], { encoding: "utf8", timeout: 20_000 });
    if (run.status === 0) process.stdout.write(run.stdout);
    else warn(orchDir, `fleet_job.py ${args[0]} for ${writer} failed: ${(run.stderr || run.stdout || run.error?.message || `exit ${run.status}`).trim().split("\n").at(-1)}`);
  }
}

function warn(orchDir, found) {
  policyAdvisory({ code: "FLEET_JOBS_NOT_DECLARED", directory: orchDir, found,
    suggest: "run fleet_job.py <program>/fleetops expand --writer <name> --writer-kind <kind>" });
}
