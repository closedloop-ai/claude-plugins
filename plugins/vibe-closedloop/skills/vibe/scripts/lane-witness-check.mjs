import { createHash } from "node:crypto";
import { evidenceFingerprint, readEvidence } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { laneExecutionProblem } from "../../../lib/handoff/scripts/lane-execution-evidence.mjs";
import { githubRepository } from "../../../lib/vibe/scripts/github-remote.mjs";
import { environmentalSkipProblem, readLaneOutcomes } from "./lane-outcomes.mjs";
import { isDeepStrictEqual } from "node:util";
import { targetedCommand, targetedEnvironmentProblem } from "./lane-targeted-command.mjs";
import { cloudReceiptProblem } from "./lane-cloud-receipt.mjs";

export const LANE_LOG_MAX_BYTES = 100 * 1024 * 1024;
const NO_DIFF = createHash("sha256").digest("hex");

/** Why a lane record no longer matches its run witness, or null when its head, tree, command and environment do. */
export function witnessProblem(record, { workflow, mergedTreeSha256 } = {}) {
  const mergedMain = record?.ranOn?.mergedMain !== undefined;
  if (mergedMain && (!mergedTreeSha256 || !record.witness || record.source?.diffSha256 !== NO_DIFF)) {
    return "its merged-main proof or clean source cannot be verified";
  }
  if (record?.targeted && !record.witness) return "the targeted specs have no matching run witness";
  if (record?.ranOn?.source === "cloud-worker" && record.result === "pass") return cloudWitnessProblem(record, workflow);
  if (!record?.witness) {
    if (record?.result !== "env-skip" && (record?.recordedBy !== "record" || record.result !== "pass")) return null;
    return "it has no run witness";
  }
  let witness;
  try {
    witness = JSON.parse(readEvidence(record.witness.path, record.witness).text);
    if (record.targeted || witness.targetedSpecs) {
      if (!isDeepStrictEqual(record.targeted?.specs, witness.targetedSpecs)) return "the targeted specs differ from the run's selection";
      const expected = targetedCommand(record.command, record.targeted.specs);
      if (witness.executedCommand !== expected.command || witness.environment?.[expected.selector] !== expected.value ||
          targetedEnvironmentProblem(witness.environment)) {
        return "the targeted specs were not witnessed under the CI step";
      }
    }
    const log = record.ranOn ? record.runLog : witness.log;
    if (!log?.sha256 || log.sha256 !== witness.log?.sha256 || evidenceFingerprint(log.path, LANE_LOG_MAX_BYTES).sha256 !== log.sha256) {
      return "its witness log changed or cannot be read";
    }
    if (record.result === "env-skip") {
      const { sha256, path: file } = record.envSkip.outcomes;
      if (sha256 !== witness.outcomes?.sha256 || evidenceFingerprint(file).sha256 !== sha256) return "outcomes differ from its witness";
      const problem = environmentalSkipProblem(record.envSkip.timedOut, readLaneOutcomes(file));
      if (problem) return problem;
    }
  } catch (error) {
    return `its witness or log changed or cannot be read: ${error.message}`;
  }
  if (record.head !== record.source?.head) return "head differs from its witness";
  if (mergedMain && (witness.source?.head !== record.ranOn.proofCommit || witness.source?.diffSha256 !== NO_DIFF)) {
    return "its merged-main run was not witnessed on a clean proof";
  }
  if (record.ranOn && witness.gitTree !== record.ranOn.gitTree) return "tree differs from its witness";
  if (record.ranOn && witness.command !== record.ranOn.command) return "command differs from its witness";
  return laneExecutionProblem({
    head: record.ranOn?.proofCommit ?? record.head, tree: mergedMain ? mergedTreeSha256 : record.source?.treeSha256,
    recipe: record.command, selection: record.environment ?? {},
  }, {
    head: witness.head, tree: witness.source?.treeSha256, recipe: witness.command, selection: witness.environment ?? {},
    mode: witness.mode ?? "executed", exitCode: witness.exitCode,
  }, { requirePass: record.result === "pass" });
}

/** A cloud workflow recipe carries its environment in the committed recipe, and its log hash in the host result. */
function cloudWitnessProblem({ cloudEvidence, cloudReceipt, runLog, ranOn, source, head, command, environment }, workflow) {
  try {
    const result = JSON.parse(readEvidence(cloudEvidence.path, cloudEvidence).text);
    if (head !== ranOn.proofCommit || head !== source.head || head !== result.provenance?.commit) return "head differs from its witness";
    if (command !== ranOn.command) return "command differs from its witness";
    if (result.provenance?.remote !== "true" || githubRepository(result.provenance.origin) !== ranOn.repository) {
      return "runner differs from its witness";
    }
    if (workflow && (workflow.gitTree !== ranOn.gitTree || workflow.repository !== ranOn.repository || workflow.lane !== ranOn.lane)) {
      return "committed workflow checkout or lane differs from its witness";
    }
    const lane = result.lanes.find((item) => item.name === ranOn.lane);
    const problem = laneExecutionProblem({
      head, tree: ranOn.gitTree, issuer: ranOn.host, repository: ranOn.repository, recipe: ranOn.cloudCommand ?? command,
      selection: environment ?? {}, ...(workflow ? { workflow: workflow.source } : {}),
    }, {
      head: result.commit, tree: result.provenance.gitTree, issuer: result.provenance.host,
      repository: result.repository, recipe: lane?.command, selection: {}, workflow: result.laneSource,
      mode: lane?.mode ?? (lane?.passed === true ? "executed" : null), exitCode: lane?.exitCode,
    }, { requirePass: true });
    if (problem) return problem;
    if (cloudReceipt) return cloudReceiptProblem(result, lane, cloudReceipt);
    const streams = [...Object.values(lane.privateStreams ?? {}), lane.combinedOutput].filter(Boolean);
    if (!streams.some((stream) => stream.sha256 === runLog.sha256) ||
        evidenceFingerprint(runLog.path, LANE_LOG_MAX_BYTES).sha256 !== runLog.sha256) return "its log differs from the witnessed cloud output";
    return null;
  } catch (error) { return `its witness or log changed or cannot be read: ${error.message}`; }
}
