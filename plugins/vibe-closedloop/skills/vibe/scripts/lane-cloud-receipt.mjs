import path from "node:path";
import { realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { absoluteGitDir, git } from "../../../lib/vibe/scripts/session-record.mjs";
import { evidenceFingerprint, readEvidence } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { validationCommandKey, validationReceiptName } from "../../../lib/vibe/scripts/cloud-receipts.mjs";
import { MACHINE_OUTCOMES } from "../../../lib/vibe/scripts/cloud-outcome-artifact.mjs";
import { providerDataOr, sessionBinding } from "../../../lib/vibe/scripts/provider.mjs";
import { workflowSuiteSteps } from "../../../lib/vibe/scripts/workflow-lane-definitions.mjs";

/** Resolve only a provider-declared equivalent of an exact committed CI step in this checkout. */
export function cloudStepAlias(worktree, commit, command, aliases =
  providerDataOr(sessionBinding(worktree), "recipes", "cloudValidation", {}).laneAliases ?? []) {
  const alias = aliases.find(item => item.step === command);
  if (!alias) return null;
  const workflow = git(worktree, ["show", `${commit}:${alias.workflow}`]);
  const { suite } = workflowSuiteSteps(workflow, command);
  if (suite.run.trim() !== command || suite.directory !== ".") throw new Error("cloud alias no longer matches its exact committed CI step");
  return alias.cloudCommand;
}

/** Fingerprint the completed local validation receipt without reading private cloud stream files. */
export function ownedCloudLaneReceipt(worktree, evidence) {
  const result = JSON.parse(readEvidence(evidence.path, evidence).text);
  if (!result.receipt) return null;
  const file = path.resolve(result.receipt);
  const gitDir = realpathSync(absoluteGitDir(worktree));
  if (path.dirname(file) !== gitDir || realpathSync(file) !== file) {
    throw new Error("the Claude validation receipt does not belong to this worktree");
  }
  return evidenceFingerprint(file);
}

/** Compare the exported lane to the same executed lane in a completed machine-outcome receipt. */
export function cloudReceiptProblem(result, lane, receipt) {
  const saved = JSON.parse(readEvidence(receipt.path, receipt).text);
  if (path.resolve(result.receipt ?? ".") !== receipt.path ||
      !/^[a-f0-9]{64}$/.test(saved.requestDigest ?? "") ||
      path.basename(receipt.path) !== validationReceiptName(result.commit, saved.requestDigest) ||
      saved.commit !== result.commit || saved.outcomeTransport !== MACHINE_OUTCOMES ||
      saved.status !== "completed" || result.provider !== "claude" || !result.sessionId || saved.sessionId !== result.sessionId ||
      !saved.laneKeys?.includes(validationCommandKey(lane.command))) return "its completed Claude validation receipt does not match the exported lane";
  const local = saved.validationReport;
  const savedLane = local?.lanes?.find(item => item.name === lane.name);
  const { ranOn, ...facts } = lane;
  if (!local || local.commit !== result.commit || local.repository !== result.repository ||
      !isDeepStrictEqual(local.provenance, result.provenance) || !isDeepStrictEqual(local.laneSource, result.laneSource) ||
      !isDeepStrictEqual(savedLane, facts) || ranOn !== "claude-cloud") return "the lane facts differ from its completed Claude validation receipt";
  return null;
}
