import { existsSync } from "node:fs";
import { canonicalCloudArgv, literalArgv } from "./cloud-validation-host.mjs";
import { readGitInventory } from "./git-inventory.mjs";
import { workflowServiceJobs, workflowSuiteSteps } from "./workflow-lane-definitions.mjs";

export const CLOUD_CI_SERVICES_UNAVAILABLE = "CLOUD_CI_SERVICES_UNAVAILABLE";
export const CLOUD_NODE_SUITE_ROUTED = "CLOUD_NODE_SUITE_ROUTED";

function commandKey(command) {
  try {
    return JSON.stringify(canonicalCloudArgv(literalArgv(command)).flatMap(word => {
      const selector = /^(--filter|--dir|-C)=(.*)$/.exec(word);
      return selector ? selector.slice(1) : [word];
    }));
  } catch { return null; }
}

/** Find service-backed jobs in the pinned CI tree before launching an ordinary direct command. */
export function committedServiceJobs({ worktree, commit }, readCommitted) {
  if (!worktree || !existsSync(worktree) || !/^[a-f0-9]{40}$/.test(commit ?? "")) return [];
  let tree;
  try {
    tree = readGitInventory(worktree, ["ls-tree", "-rz", "--name-only", commit, "--", ".github/workflows"]);
  } catch { return []; } // No committed workflow tree is available for this lane.
  const files = tree.split("\0")
    .filter(file => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file));
  return files.flatMap(file => {
    try {
      return workflowServiceJobs(String(readCommitted(file))).map(job => ({ ...job, file, keys: job.commands.map(commandKey) }));
    } catch { return []; } // A workflow that CI cannot parse cannot declare an executable job.
  });
}

const heavyHostCommand = "fleet.sh remote slot heavy";

/** Record an advisory for a check whose CI dependencies or breadth may need a heavy host. */
export function directCiWarning(command, serviceJobs) {
  const words = literalArgv(command);
  if (words[0] === "node" && words.includes("--test") &&
      (words.some(word => !word.startsWith("-") && /[*?{}]/.test(word)) ||
       !words.slice(1).some(word => !word.startsWith("-") && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(word)))) {
    return { code: CLOUD_NODE_SUITE_ROUTED, reason: "Broad Node test discovery, including broad shards, can exceed the cloud runner budget.", command: heavyHostCommand };
  }
  const key = commandKey(command);
  const job = key && serviceJobs().find(({ keys }) => keys.includes(key));
  if (job) {
    return serviceWarning(job.file, job.name);
  }
  return null;
}

/** Describe the service setup suggested for the lane without copying credential-bearing CI values. */
export function serviceWarning(file, job) {
  return { code: CLOUD_CI_SERVICES_UNAVAILABLE,
    reason: "A step in " + file + " job " + job + " uses declared services. Use that job's service setup if retrying.",
    command: heavyHostCommand };
}

/** The provider-declared cloud equivalent of an exact committed CI step, which brings up the services that step's job
 * declares, or null when no alias names this command or its committed workflow no longer runs that exact step. */
export function serviceLaneAlias(command, readCommitted, aliases) {
  const key = commandKey(command);
  if (!key || !Array.isArray(aliases)) return null;
  for (const alias of aliases) {
    if (typeof alias?.step !== "string" || typeof alias.cloudCommand !== "string" || commandKey(alias.step) !== key) continue;
    try {
      const { suite } = workflowSuiteSteps(String(readCommitted(alias.workflow)), alias.step);
      if (suite.run.trim() === alias.step && suite.directory === ".") return alias.cloudCommand;
    } catch { /* The pinned commit does not run this step as the alias records; the lane runs as requested. */ }
  }
  return null;
}
