import { isDeepStrictEqual } from "node:util";
import { evidenceFingerprint, readEvidence } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { environmentalSkipProblem, readLaneOutcomes } from "./lane-outcomes.mjs";

export const LANE_LOG_MAX_BYTES = 100 * 1024 * 1024;

/** Why a lane record no longer matches its run witness, or null when its head, tree, command and environment do. */
export function witnessProblem(record) {
  if (record?.ranOn?.source === "cloud-worker" && record.result === "pass") return cloudWitnessProblem(record);
  if (!record?.witness) {
    if (record?.result !== "env-skip" && (record?.recordedBy !== "record" || record.result !== "pass")) return null;
    return "it has no run witness";
  }
  let witness;
  try {
    witness = JSON.parse(readEvidence(record.witness.path, record.witness).text);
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
  if (witness.head !== (record.ranOn?.proofCommit ?? record.head) || record.head !== record.source?.head) return "head differs from its witness";
  if (witness.source?.treeSha256 !== record.source?.treeSha256 || (record.ranOn && witness.gitTree !== record.ranOn.gitTree)) return "tree differs from its witness";
  if (witness.command !== record.command || (record.ranOn && witness.command !== record.ranOn.command)) return "command differs from its witness";
  if (!isDeepStrictEqual(witness.environment ?? {}, record.environment ?? {})) return "environment differs from its witness";
  if (record.result === "pass" && witness.exitCode !== 0) return `the witnessed run exited ${witness.exitCode}, not a pass`;
  return null;
}

/** A cloud workflow recipe carries its environment in the committed recipe, and its log hash in the host result. */
function cloudWitnessProblem({ cloudEvidence, runLog, ranOn, source, head, command, environment }) {
  try {
    const result = JSON.parse(readEvidence(cloudEvidence.path, cloudEvidence).text);
    if (result.commit !== head || head !== ranOn.proofCommit || head !== source.head) return "head differs from its witness";
    if (result.provenance?.gitTree !== ranOn.gitTree) return "tree differs from its witness";
    if (result.provenance.host !== ranOn.host || result.repository !== ranOn.repository) return "runner differs from its witness";
    const lane = result.lanes.find((item) => item.name === ranOn.lane);
    if (lane?.command !== command || command !== ranOn.command) return "command differs from its witness";
    if (environment && Object.keys(environment).length) return "environment differs from its witness";
    if (lane.exitCode !== 0) return `the witnessed run exited ${lane.exitCode}, not a pass`;
    const streams = [...Object.values(lane.privateStreams ?? {}), lane.combinedOutput].filter(Boolean);
    if (!streams.some((stream) => stream.sha256 === runLog.sha256) ||
        evidenceFingerprint(runLog.path, LANE_LOG_MAX_BYTES).sha256 !== runLog.sha256) return "its log differs from the witnessed cloud output";
    return null;
  } catch (error) { return `its witness or log changed or cannot be read: ${error.message}`; }
}
