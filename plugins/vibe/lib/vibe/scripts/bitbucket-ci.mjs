import { execFileSync } from "node:child_process";
import { globMatcher } from "../../../skills/vibe/scripts/e2e-requirement.mjs";
import { committedFile } from "./tested-head.mjs";
import * as definitions from "./workflow-lane-definitions.mjs";

const PIPELINES = "bitbucket-pipelines.yml";

/** Read the regular root Pipelines file at the verified commit, independent of checkout edits. */
export function bitbucketCiDefinition(worktree, head) {
  const listed = execFileSync("git", ["-C", worktree, "ls-tree", "-z", head, "--", PIPELINES],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 });
  if (!listed) return null;
  const content = committedFile(worktree, head, PIPELINES).toString("utf8");
  return { kind: "bitbucket-pipelines", path: PIPELINES, selectors: definitions.bitbucketPipelineSelectors(content) };
}

/** Select CI definitions only for callers that inspect CI. The callback keeps the GitHub receipt format. */
export function hostCiDefinition(kind, worktree, head, readWorkflow) {
  return kind === "bitbucket" ? bitbucketCiDefinition(worktree, head) : readWorkflow(worktree, head);
}

function branchSelector(patterns, branch) {
  if (patterns.includes(branch)) return branch;
  const literalPrefix = pattern => pattern.split(/[*?]/, 1)[0].length;
  const literalLength = pattern => pattern.replace(/[*?]/g, "").length;
  return patterns.filter(pattern => globMatcher(pattern).test(branch))
    .sort((a, b) => literalPrefix(b) - literalPrefix(a) || literalLength(b) - literalLength(a)
      || a.length - b.length)[0];
}

/** Select the branch/default pipeline and, once a PR exists, its applicable PR pipeline. */
export function requiredBitbucketPipelines(definition, branch, pullRequest = null) {
  const selectors = definition.selectors;
  const pattern = branchSelector(selectors.branches, branch);
  const checks = pattern ? [{ type: "branches", pattern }]
    : selectors.default ? [{ type: "default", pattern: "" }] : [];
  const prPattern = branchSelector(selectors["pull-requests"], branch);
  if (prPattern && pullRequest) checks.push({ type: "pull-requests", pattern: prPattern, pullRequest });
  if (prPattern && !checks.length) throw new Error("Bitbucket PR pipelines start after publication. Configure a branch or default pipeline for pre-PR evidence");
  return checks;
}

/** Report required pipelines with no passing run for this branch and commit. */
export function pipelineEvidenceProblem(host, definition, head, branch, pullRequest) {
  if (!definition) return null;
  if (!branch) return "Bitbucket Pipelines evidence requires the source branch";
  const required = requiredBitbucketPipelines(definition, branch, pullRequest);
  if (!required.length) return null;
  const runs = host.ciStatus({ head, branch, pipelinesOnly: true });
  const missing = required.filter(check => !runs.some(run => run.type === check.type && run.pattern === check.pattern
    && (!check.pullRequest || Number(run.pullRequest) === check.pullRequest) && run.state === "SUCCESS"));
  return missing.length ? `Bitbucket Pipelines needs passing runs at ${head.slice(0, 12)}: ${missing.map(check => check.pattern || check.type).join(", ")}` : null;
}
