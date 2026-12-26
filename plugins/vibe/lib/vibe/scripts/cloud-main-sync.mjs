import { exactTreeRequest, nameCloudDifferences, portableLeadProvider, requestArgument, verifyRemoteReport } from "../../../skills/vibe/scripts/dist/main-sync.mjs";
import { absoluteGitDir, git } from "./session-record.mjs";
import { sessionBinding } from "./provider.mjs";
import { validTool, TOOL_REPO } from "./cloud-validation-environment.mjs";
import { MAIN_SYNC_ARTIFACT } from "./cloud-outcome-artifact.mjs";
import { toolingRoot } from "./cloud-validation-recipes.mjs";

export const MAIN_SYNC_LANE = "main-sync";

/** The owned transaction determines every check. The cloud request may name only the witness and immutable tooling. */
export function cloudMainSyncLane(request) {
  if (request.mainSync === undefined) return null;
  const input = request.mainSync;
  if (!input || Object.keys(input).some(key => !["witness", "tool"].includes(key)) ||
      !validTool(input.tool) || request.laneSource || request.install || request.frozenRender ||
      request.resultArtifact?.path !== MAIN_SYNC_ARTIFACT || request.resultArtifact.kind ||
      !/^proof\/[\w.-]+$/.test(request.resultArtifact.branch ?? "") ||
      request.lanes?.length !== 1 || request.lanes[0]?.name !== MAIN_SYNC_LANE || Object.keys(request.lanes[0]).length !== 1 ||
      request.commit !== input.witness?.headSha || git(request.worktree, ["rev-parse", "HEAD"]) !== request.commit) {
    throw new Error("main-sync validation needs this checkout's exact-head witness, pinned tooling and its dedicated report artifact");
  }
  const plan = exactTreeRequest(absoluteGitDir(request.worktree), input.witness, { cloud: true });
  return { name: MAIN_SYNC_LANE, command: "main-sync exact committed validation",
    mainSync: { tool: input.tool, request: requestArgument({ ...plan, leadProvider: portableLeadProvider(sessionBinding(request.worktree)) }) } };
}

const toolCheckout = ({ commit }) => `.git/vibe-main-sync-tool-${commit.slice(0, 12)}`;

/** Fetch trusted tool code by commit and run only the transaction's command matrix. */
export function cloudMainSyncInstruction(lane) {
  const { tool, request } = lane.mainSync;
  const owner = toolCheckout(tool);
  const entry = `${owner}/${toolingRoot}/skills/fleet-orchestrator/scripts/exact-tree-check.mjs`;
  return [
    "Run these commands in separate Bash calls. If the tool checkout or setup fails, report that the validation lane did not start.",
    `git init ${owner} && git -C ${owner} fetch --no-tags ${TOOL_REPO} ${tool.ref} && git -C ${owner} merge-base --is-ancestor ${tool.commit} FETCH_HEAD && git -C ${owner} checkout --detach ${tool.commit}`,
    `node ${entry} main-sync-cloud-inputs --request-base64 ${request}`,
    `node ${entry} main-sync-artifact --request-base64 ${request}`,
    `The shipped command writes ${MAIN_SYNC_ARTIFACT} after all bound checks finish. Use its process exit status. Do not edit the report or run replacement checks.`,
  ].join("\n");
}

/** The same tool code publishes the report. No commit is made in the checkout, whose hooks can refuse what the sync just found. */
export function cloudMainSyncPublication(lane, artifact, commit, requestKey) {
  return [
    `Then run this command once, also when a check failed. It publishes only ${artifact.path}, on ${artifact.branch}, and prints the "artifact" object for your final message. Never commit or push that file yourself. If it refuses, report its output.`,
    `node ${toolCheckout(lane.mainSync.tool)}/${toolingRoot}/lib/vibe/scripts/cloud-outcome-writer.mjs --report ${artifact.branch} ${commit} ${requestKey}`,
    "Then run `git status --porcelain`; it must be empty.",
  ];
}

/**
 * The lane's outcome from the pushed report, under the checks that import it. A check that failed fails the lane; a
 * report that is damaged or belongs to another commit, witness or matrix is refused.
 */
export function cloudMainSyncOutcome(lane, report) {
  try { verifyRemoteReport(report, JSON.parse(Buffer.from(lane.mainSync.request, "base64").toString("utf8"))); }
  catch (error) {
    if (!error.failedCheck) throw error;
    return { name: lane.name, exitCode: error.failedCheck.exitCode, stdoutTail: error.failedCheck.logText, stderrTail: "", diagnosis: error.message };
  }
  return { name: lane.name, exitCode: 0 };
}

/** Name the files a cloud refusal could only count, from the inputs this checkout captured. */
export function namedCloudLog(request, log) {
  if (!request.mainSync || typeof log?.log !== "string") return log;
  return { ...log, log: nameCloudDifferences(absoluteGitDir(request.worktree), request.mainSync.witness, log.log) };
}
