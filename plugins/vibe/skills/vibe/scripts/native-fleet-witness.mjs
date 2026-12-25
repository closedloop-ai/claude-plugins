import { fleetSlotFor } from "../../../lib/vibe/scripts/fleet-slot-classifier.mjs";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { nativeCiRecipe, importNativeReceipt, validNativePlan } from "../../../lib/handoff/scripts/native-lane-evidence.mjs";
import { git } from "../../../lib/vibe/scripts/session-record.mjs";
import { githubRepository } from "../../../lib/vibe/scripts/github-remote.mjs";
import { fetchedDefaultBranch } from "../../../lib/vibe/scripts/fetched-default.mjs";
import { capturedJson } from "../../../lib/vibe/scripts/captured-json.mjs";
import { sameSource, testedSource, withStableSource } from "../../../lib/vibe/scripts/tested-head.mjs";
import { finishSlotPayload, slotPayloadArgv } from "../../../lib/fleet-orchestrator/scripts/slot-payload.mjs";
import { fleetSlotRefusal } from "../../../lib/vibe/scripts/owned-state.mjs";
import { readEvidence } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { WORKFLOW_WITNESS } from "../../../lib/vibe/scripts/workflow-lane-replay.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { laneWriteRefusal } from "./lane-record-store.mjs";
import { displaylessElectronLaunch, hostPayloadLaunch } from "./displayless-electron.mjs";
import { runBoundedDetailed } from "./run-bounded.mjs";
import { witnessWorkflowRun } from "./lane-run-witness.mjs";
import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";

const RECIPE = "native:test-lanes";
const NO_DIFF = createHash("sha256").digest("hex");
const HEAD = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const NONCE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const RESULT = "VIBE_LANE_RECEIPT ";
const originRepo = worktree => githubRepository(git(worktree, ["config", "--get", "remote.origin.url"]))?.toLowerCase();
const baseAt = worktree => fetchedDefaultBranch((...args) => git(worktree, args))?.oid;

function nativeRequest(worktree, source) {
  const repository = originRepo(worktree);
  const base = baseAt(worktree);
  if (source.diffSha256 !== NO_DIFF || !repository || !base) throw new Error("native lane execution needs a clean GitHub checkout and its fetched default branch");
  return { recipe: RECIPE, repository, head: source.head, tree: source.treeSha256, base, selection: "planned", nonce: randomUUID() };
}

function readRequest(encoded) {
  if (!/^[a-zA-Z0-9_-]{1,2048}$/.test(encoded ?? "")) throw new Error("invalid fleet lane recipe");
  const value = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  const { recipe, repository, head, tree, base, selection, nonce, plannedSha256 } = value ?? {};
  if (recipe !== RECIPE || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repository ?? "") || !HEAD.test(head ?? "") ||
      !DIGEST.test(tree ?? "") || !HEAD.test(base ?? "") || selection !== "planned" || !NONCE.test(nonce ?? "")
    || (plannedSha256 !== undefined && !DIGEST.test(plannedSha256))) {
    throw new Error("invalid fleet lane recipe identity or selection");
  }
  return { recipe, repository, head, tree, base, selection, nonce, ...(plannedSha256 ? { plannedSha256 } : {}) };
}

/** The coordinator deduplicates the recipe, source and selection, independent of its transport nonce. */
export function nativeRecipeIdentity(encoded) {
  const { nonce, ...identity } = readRequest(encoded);
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

function runPlanner(worktree, args) {
  // Only the committed planner's read-only mode runs before slot admission.
  const launch = hostPayloadLaunch(args[0], args.slice(1), { cwd: worktree });
  const result = spawnSync(launch.bin, launch.args, { cwd: worktree, env: launch.env,
    encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 32 * 1024 * 1024 });
  if (result.error) throw result.error;
  return result;
}

function receiptFrom(stdout, command) {
  const markers = stdout.split("\n").filter(line => line.startsWith(RESULT));
  if (markers.length !== 1 || !/^[A-Za-z0-9_-]+$/.test(markers[0].slice(RESULT.length))) {
    throw new Error(`the native runner has no authenticated completion receipt; update the repository runner and run ${command}`);
  }
  return markers[0].slice(RESULT.length);
}

function planRecipe(worktree, source, request, recipe) {
  const planner = runPlanner(worktree, [...recipe.argv.slice(0, -1), "--plan-json"]);
  if (planner.status !== 0) throw new Error(`cannot resolve the committed lane plan; update the repository runner and run ${recipe.command}`);
  const plan = capturedJson(planner.stdout.trim().split("\n").at(-1));
  if (plan?.schema !== "vibe.lane-plan/1" || plan.head !== source.head || plan.base !== request.base
      || !validNativePlan(plan.planned) || plan.desktop !== plan.planned.some(leg => leg.surface === "desktop")
      || (request.plannedSha256 && fleetSlotFor({ nativeLegs: plan.planned }) !== "medium")) {
    throw new Error(`the repository lane plan lacks exact committed legs and selections; update the repository runner and run ${recipe.command}`);
  }
  if (request.base !== baseAt(worktree) || !sameSource(source, testedSource(worktree, source.head))) throw new Error("native lane source moved after planning");
  return plan;
}
const plannedDigest = plan => createHash("sha256").update(JSON.stringify(plan.planned)).digest("hex");

/** Resolve and execute the committed recipe on the host that owns the actual checkout. */
function runRecipe(worktree, source, request, recipe) {
  return withStableSource(worktree, async current => {
    if (!sameSource(current, source) || request.base !== baseAt(worktree)) throw new Error("native lane source moved before planning");
    const plan = planRecipe(worktree, source, request, recipe);
    const expectedPlan = plannedDigest(plan);
    if (request.plannedSha256 && request.plannedSha256 !== expectedPlan) {
      throw new Error("native lane source moved after planning");
    }
    const [bin, ...args] = slotPayloadArgv([...recipe.argv, `--expected-plan-sha256=${expectedPlan}`]);
    const launch = displaylessElectronLaunch(bin, args);
    delete launch.env.FLEET_SLOT_RUN_DIR;
    let result;
    try {
      result = await runBoundedDetailed(launch.bin, launch.args, { cwd: worktree, env: launch.env,
        seconds: null, capture: true, captureBytes: 2 * 1024 * 1024, replaceEnv: true, drainGroup: true });
    } finally { finishSlotPayload(result?.code ?? null); }
    if (request.base !== baseAt(worktree)) throw new Error("native lane base moved during execution");
    return { status: result.code, encoded: result.code === 0 ? receiptFrom(result.output, recipe.command) : null, plan };
  }, { head: source.head });
}

/** Only authenticate execution against the planner's exact leg and selector identities. */
function importPlannedReceipt(worktree, source, run, { persist = true } = {}) {
  const bytes = Buffer.from(run.encoded, "base64url");
  const candidate = JSON.parse(bytes.toString("utf8"));
  if (!isDeepStrictEqual(candidate?.planned, run.plan.planned)) {
    throw new Error("the native receipt differs from the repository planner's legs and selections");
  }
  return persist ? importNativeReceipt(worktree, source.head, bytes) : undefined;
}

export async function nativeLocalRun(worktree, source, recipe) {
  const run = await runRecipe(worktree, source, nativeRequest(worktree, source), recipe);
  if (run.status === 0) importPlannedReceipt(worktree, source, run);
  return run.status;
}

/** Dispatch the typed recipe once, and verify the returned completion in the PR checkout. */
export async function nativeFleetRun(values, source, recipe, fleetScript) {
  const { worktree, "fleet-where": where, "fleet-orch": program, "fleet-owner": owner, "fleet-worktree": target = worktree } = values;
  if (!["local", "remote"].includes(where) || !path.isAbsolute(program ?? "") || !path.isAbsolute(target) ||
      (where !== "remote" && target !== worktree) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(owner ?? "")) {
    throw new Error("native fleet run needs a placement, absolute program/checkout paths and slot owner");
  }
  const request = nativeRequest(worktree, source);
  let tier = "heavy";
  try {
    const plan = planRecipe(worktree, source, request, recipe);
    tier = fleetSlotFor({ nativeLegs: plan.planned });
    if (tier === "medium") request.plannedSha256 = plannedDigest(plan);
  } catch { /* The execution host can still resolve an opaque plan under the heavy slot. */ }
  const encoded = Buffer.from(JSON.stringify(request)).toString("base64url");
  const invocation = { bin: "bash", args: [fleetScript, program, where, "slot", tier, owner, target, "--lane-recipe", encoded],
    witnessNonce: request.nonce };
  const result = await withStableSource(worktree, current => {
    if (!sameSource(current, source)) throw new Error("SOURCE-MOVED before fleet native execution");
    return witnessWorkflowRun(invocation, worktree, source, recipe.command);
  }, { head: source.head });
  if (result.status !== 0) return { status: result.status ?? 1, retryable: result.retryable };
  const witness = JSON.parse(readEvidence(result.recorded.witness.path, result.recorded.witness).text);
  if (witness.repository !== request.repository) throw new Error("the fleet native run used a different GitHub repository");
  importNativeReceipt(worktree, source.head, Buffer.from(witness.nativeReceipt, "base64url"));
  return { status: 0, retryable: false };
}

/** Verify admission and execute the typed request at its intended source. */
async function nativeFleetSlot(encoded) {
  const request = readRequest(encoded);
  const cwd = process.cwd();
  // Operator ruling (2026-12-11): vibe never blocks work; it warns, records and continues.
  const tier = request.plannedSha256 ? "medium" : "heavy";
  const unadmitted = fleetSlotRefusal(cwd, tier === "medium" ? ["medium", "heavy"] : [tier]);
  if (unadmitted) {
    policyAdvisory({ code: "NATIVE_LANE_UNADMITTED", worktree: cwd,
      found: `the native worker runs without a verified ${tier}-slot admission (${unadmitted})`, suggest: `start it through fleet.sh <orchDir> <local|remote> slot ${tier}` });
  }
  const worktree = git(cwd, ["rev-parse", "--show-toplevel"]);
  const recipe = nativeCiRecipe(worktree);
  if (!recipe || originRepo(worktree) !== request.repository || baseAt(worktree) !== request.base) {
    throw new Error("the fleet native recipe, base or repository differs from the validation checkout");
  }
  const refusal = laneWriteRefusal(worktree);
  if (refusal) policyAdvisory({ code: "NATIVE_LANE_RECORD_UNAVAILABLE", worktree, found: refusal,
    suggest: "the session writer can import the returned native lane witness" });
  const source = testedSource(worktree, request.head);
  if (source.treeSha256 !== request.tree || source.diffSha256 !== NO_DIFF) throw new Error("fleet native source differs from the requested clean head");
  const run = await runRecipe(worktree, source, request, recipe);
  if (run.status !== 0) return run.status;
  importPlannedReceipt(worktree, source, run, { persist: !refusal });
  const nativeReceipt = run.encoded;
  const gitTree = git(worktree, ["rev-parse", "--verify", `${source.head}^{tree}`]);
  process.stdout.write(`\n${WORKFLOW_WITNESS}${request.nonce} ${JSON.stringify({
    repository: request.repository, head: source.head, gitTree, command: recipe.command, source, exitCode: 0, environment: {}, nativeReceipt,
  })}\n`);
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  const [action, encoded] = process.argv.slice(2);
  try {
    if (action === "identity") process.stdout.write(`${nativeRecipeIdentity(encoded)}\n`);
    else process.exitCode = await nativeFleetSlot(action);
  } catch (error) { process.stderr.write(`fleet native lane: ${error.message}\n`); process.exitCode = 1; }
}
