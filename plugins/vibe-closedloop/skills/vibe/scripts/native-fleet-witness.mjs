import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { nativeCiRecipe, acceptTransportedNativeRun } from "../../../lib/handoff/scripts/native-lane-evidence.mjs";
import { git } from "../../../lib/vibe/scripts/session-record.mjs";
import { githubRepository } from "../../../lib/vibe/scripts/github-remote.mjs";
import { sameSource, testedSource, withStableSource } from "../../../lib/vibe/scripts/tested-head.mjs";
import { hasAdmittedHeavySlot } from "../../../lib/vibe/scripts/owned-state.mjs";
import { readEvidence } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { WORKFLOW_WITNESS } from "../../../lib/vibe/scripts/workflow-lane-replay.mjs";
import { E2E_SELECTION_KEYS, captureNativeRun, witnessWorkflowRun } from "./lane-run-witness.mjs";

const NO_DIFF = createHash("sha256").digest("hex");
const originRepo = worktree => githubRepository(git(worktree, ["config", "--get", "remote.origin.url"]));

/** Dispatch the native recipe as the slot payload and verify its transported evidence in the PR clone. */
export async function nativeFleetRun(values, source, recipe, fleetScript) {
  const { worktree, "fleet-where": where, "fleet-orch": program, "fleet-owner": owner } = values;
  if (!["local", "remote"].includes(where) || !path.isAbsolute(program ?? "") ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(owner ?? "")) {
    throw new Error("native fleet run needs a placement, absolute program path and slot owner");
  }
  const repository = originRepo(worktree);
  if (source.diffSha256 !== NO_DIFF || !repository) throw new Error("the native fleet runner needs a clean GitHub checkout at the requested head");
  const witnessNonce = randomUUID();
  const invocation = { bin: "bash", args: [fleetScript, program, where, "slot", "heavy", owner, worktree,
    "--expected-head", source.head, "--installed-plugin-script", "skills/vibe/scripts/pre-pr-lanes.mjs",
    "native-slot-run", source.head, source.treeSha256, witnessNonce, repository, recipe.command], witnessNonce };
  const result = await withStableSource(worktree, current => {
    if (!sameSource(current, source)) throw new Error("SOURCE-MOVED before fleet native execution");
    return witnessWorkflowRun(invocation, worktree, source, recipe.command);
  }, { head: source.head });
  if (result.status !== 0) return result.status ?? 1;
  const witness = JSON.parse(readEvidence(result.recorded.witness.path, result.recorded.witness).text);
  if (witness.repository !== repository) throw new Error("the fleet native run used a different GitHub repository");
  acceptTransportedNativeRun(worktree, source.head, recipe.command, E2E_SELECTION_KEYS, witness.native);
  return 0;
}

/** Runs after heavy-slot admission on the validation host, where Desktop admission actually applies. */
export function nativeFleetSlot([head, tree, nonce, repository, command], { writeRefusal, desktopAdmission }) {
  if (!/^[a-f0-9]{40}$/.test(head ?? "") || !/^[a-f0-9]{64}$/.test(tree ?? "") ||
      !/^[a-f0-9-]{36}$/.test(nonce ?? "")) throw new Error("invalid fleet native witness request");
  const worktree = process.cwd();
  if (!hasAdmittedHeavySlot(worktree)) throw new Error("native worker requires verified heavy-slot admission");
  const recipe = nativeCiRecipe(worktree);
  if (!recipe || recipe.command !== command || !repository || originRepo(worktree) !== repository) {
    throw new Error("the fleet native recipe or repository differs from the validation checkout");
  }
  const refusal = writeRefusal(worktree);
  if (refusal) throw new Error(refusal);
  const source = testedSource(worktree, head);
  if (source.treeSha256 !== tree || source.diffSha256 !== NO_DIFF) throw new Error("fleet native source differs from the requested clean head");
  desktopAdmission();
  const gitTree = git(worktree, ["rev-parse", "--verify", `${head}^{tree}`]);
  return captureNativeRun(worktree, source, recipe, { attach: true, transport: native => {
    process.stdout.write(`\n${WORKFLOW_WITNESS}${nonce} ${JSON.stringify({
      repository, head, gitTree, command, source, exitCode: 0, environment: native.selectors, native,
    })}\n`);
  } });
}
