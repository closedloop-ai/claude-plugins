import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { canonicalCloudArgv, literalArgv } from "./cloud-validation-host.mjs";
import { workflowServiceJobs } from "./workflow-lane-definitions.mjs";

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
  const tree = spawnSync("git", ["-C", worktree, "ls-tree", "-rz", "--name-only", commit, "--", ".github/workflows"],
    { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });
  if (tree.status !== 0) return []; // No committed workflow tree is available for this lane.
  const files = tree.stdout.split("\0")
    .filter(file => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file));
  return files.flatMap(file => {
    try {
      return workflowServiceJobs(String(readCommitted(file))).map(job => ({ ...job, file, keys: job.commands.map(commandKey) }));
    } catch { return []; } // A workflow that CI cannot parse cannot declare an executable job.
  });
}

/** Route checks whose CI dependencies or breadth cannot be reproduced by a direct cloud lane. */
export function admitDirectCiLane({ name, command }, serviceJobs) {
  const words = literalArgv(command);
  if (words[0] === "node" && words.includes("--test") &&
      (words.some(word => !word.startsWith("-") && /[*?{}]/.test(word)) ||
       !words.slice(1).some(word => !word.startsWith("-") && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(word)))) {
    throw Object.assign(new Error(CLOUD_NODE_SUITE_ROUTED + ": lane " + name +
      " uses broad Node test discovery, including broad shards. Run it on L2 (remote slot heavy) or select explicit test files."), { code: CLOUD_NODE_SUITE_ROUTED });
  }
  const key = commandKey(command);
  const job = key && serviceJobs().find(({ keys }) => keys.includes(key));
  if (job) {
    throw Object.assign(new Error(CLOUD_CI_SERVICES_UNAVAILABLE + ": lane " + name + " matches " + job.file + " job " + job.name +
      ", which declares CI services and their environment. Run it on L2 (remote slot heavy) with that job's service setup."), { code: CLOUD_CI_SERVICES_UNAVAILABLE });
  }
}
