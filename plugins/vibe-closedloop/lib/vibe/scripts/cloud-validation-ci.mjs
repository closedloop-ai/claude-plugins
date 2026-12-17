import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { ciCommandKey as commandKey, ciServicePlan, ciStepRuntime, literalArgv } from "./cloud-validation-host.mjs";
import { readGitInventory } from "./git-inventory.mjs";
import { workflowSuiteSteps } from "./workflow-lane-definitions.mjs";

export const CLOUD_CI_SERVICES_UNAVAILABLE = "CLOUD_CI_SERVICES_UNAVAILABLE";
export const CLOUD_NODE_SUITE_ROUTED = "CLOUD_NODE_SUITE_ROUTED";

/** Find committed CI step identities with environment or service dependencies. */
export function committedCiJobs({ worktree, commit }, readCommitted) {
  if (!worktree || !existsSync(worktree) || !/^[a-f0-9]{40}$/.test(commit ?? "")) return [];
  let tree;
  try {
    tree = readGitInventory(worktree, ["ls-tree", "-rz", "--name-only", commit, "--", ".github/workflows"]);
  } catch { return []; } // No committed workflow tree is available for this lane.
  const files = tree.split("\0").filter(file => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file));
  return files.flatMap(file => {
    try {
      const source = String(readCommitted(file));
      const sha256 = createHash("sha256").update(source).digest("hex");
      return workflowSuiteSteps(source).flatMap(plan => {
        const run = plan.suite.run.trim().replace(/\\\r?\n/g, " ");
        const key = commandKey(run);
        const direct = isDirectCiCommand(run);
        const runtime = ciStepRuntime(plan);
        if (!key || !runtime) return [];
        const declared = ciServicePlan(plan.services);
        return [{ file, name: plan.job, key, index: plan.index, sha256, services: runtime.usesServices,
          declaredServices: Boolean(plan.services), serviceProblem: declared.unsupported,
          omittedEnv: runtime.omittedEnv, direct, unsupported: runtime.unsupported ?? (!direct ? "the committed step requires a CI shell body" : null) }];
      });
    } catch { return []; } // A malformed workflow cannot identify an exact committed suite.
  });
}

const CHECK_ENTRY_POINT = /^(?:uv run |node |pnpm |ruff |pyright|pytest )/;
const SHELL_CONTROL = /[;&|`$<>\n]/;
const INLINE_SHELL = /^(?:node\s+(?:-[ep](?:\s|$)|--(?:eval|print)(?:[=\s]|$))|pnpm\s+(?:exec\s+)?(?:\S*\/)?(?:ba|z|da)?sh\s)/;

/** Only exact commands that the direct cloud entry point can execute are eligible for runtime selection. */
export function isDirectCiCommand(command) {
  return typeof command === "string" && CHECK_ENTRY_POINT.test(command) && !SHELL_CONTROL.test(command) && !INLINE_SHELL.test(command);
}

const heavyHostCommand = "fleet.sh remote slot heavy";

/** Record an advisory for a check whose CI dependencies or breadth may need a heavy host. */
export function directCiWarning(command, lane) {
  let words;
  try { words = literalArgv(command, lane); }
  catch (error) {
    if (error.code !== "CLOUD_HOST_ARGV") throw error;
    return null; // The selected runner emits the lane-specific argv advisory.
  }
  if (words[0] === "node" && words.includes("--test") &&
      (words.some(word => !word.startsWith("-") && /[*?{}]/.test(word)) ||
       !words.slice(1).some(word => !word.startsWith("-") && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(word)))) {
    return { code: CLOUD_NODE_SUITE_ROUTED, reason: "Broad Node test discovery, including broad shards, can exceed the cloud runner budget.", command: heavyHostCommand };
  }
  return null;
}

/** Resolve exact committed steps and transfer only their identity, never their environment data. */
export function directCiRuntime(command, jobs, tool) {
  const key = commandKey(command);
  if (!key) return {};
  const matches = jobs.filter(job => job.direct && job.key === key);
  const [job] = matches;
  if (!job) return {};
  const serviceJob = matches.find(match => match.services);
  const omitted = [...new Set(matches.flatMap(match => match.omittedEnv))].sort();
  const omittedReason = omitted.length ? `Cloud omits nonliteral CI environment keys: ${omitted.join(", ")}` : null;
  if (matches.length !== 1 || job.unsupported || !tool) {
    const reason = matches.length > 1 ? "multiple CI steps match this command; select its job explicitly"
      : job.unsupported ?? "this cloud request has no pinned runtime tool for the CI environment";
    return serviceJob
      ? { warning: serviceWarning(serviceJob.file, serviceJob.name, [reason, omittedReason].filter(Boolean).join(". ")) }
      : omittedReason ? { warning: envWarning(job, omittedReason) } : {};
  }
  return {
    ciRuntime: { file: job.file, job: job.name, sha256: job.sha256, step: job.index, services: job.services },
    ...(omittedReason ? { warning: envWarning(job, omittedReason) } : {}),
  };
}

function envWarning({ file, name }, reason) {
  return { code: "CLOUD_CI_ENV_OMITTED", reason,
    command: `GitHub Actions workflow ${file}, job ${name}, at the validation commit` };
}

/** Name the workflow route without copying environment values from it. */
export function serviceWarning(file, job, detail = "this cloud route does not configure the job's services") {
  return { code: CLOUD_CI_SERVICES_UNAVAILABLE,
    reason: `Job ${job} in ${file}: ${detail}.`, command: `GitHub Actions workflow ${file}, job ${job}, at the validation commit` };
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
