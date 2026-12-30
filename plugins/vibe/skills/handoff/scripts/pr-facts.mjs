// What a vibe pull request body must state, computed from the session diff for
// handoff-inventory.mjs: assertion and export changes, new API refusals and
// ticket asks, plus the body and evidence gates. No CLI of its own.
// The repository-specific parts (its E2E CI owners, Desktop spec folder, lane
// report, API folders and workspace import aliases) are the bound provider's
// `data.recipes.prEvidence`; without it a changed E2E spec cannot be left for
// CI and must pass locally.

import { localFixPaths } from "../../../lib/vibe/scripts/local-fix-paths.mjs";
import { carryLaneCommand } from "../../vibe/scripts/pre-pr-lanes-selection.mjs";
import { comparisonRef, defaultBranchName, FALLBACK_BRANCH } from "../../../lib/vibe/scripts/fetched-default.mjs";
import { hasEvidenceText, isMainPreexisting, passedOrMainPreexisting, pathWorkflowProblems, workflowsAt } from "./pr-workflow-evidence.mjs";
export { isMainPreexisting, pathWorkflowProblems } from "./pr-workflow-evidence.mjs";
import { capturedJson } from "../../../lib/vibe/scripts/captured-json.mjs";
import { readGitInventory } from "../../../lib/vibe/scripts/git-inventory.mjs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, lstatSync, realpathSync } from "node:fs";
import { currentMachineId, isMachineId } from "../../../lib/vibe/scripts/machine-id.mjs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { repositoryLaneReportProblems, laneReportLabel } from "./ci-job-shape.mjs";
import { isLocalPlanPath, sessionLocalPlanPrefix } from "../../vibe/scripts/local-plans.mjs";
import { pointerProblems } from "../../vibe/scripts/publishable-text.mjs";
import { playVerdictProblems } from "../../vibe/scripts/story-play-verdict.mjs";
import { GENERIC_AREAS, isUiFile, sessionAreas } from "../../vibe/scripts/area-paths.mjs";
import { isDesktopE2eLane, NOT_RUN_NO_DESKTOP_HARNESS, NOT_RUN_NO_IDENTITY, readRecords } from "../../vibe/scripts/pre-pr-lanes.mjs";
import { verifiedCredentialLimitation } from "../../vibe/scripts/engineering-limitation.mjs";
import { readRetiredTests, wholeRetiredTestPaths } from "../../vibe/scripts/retired-tests.mjs";
import { isCollectedTestFile, isE2ePath, isTestFile, STORY_FILE, TEST_SPEC_PATTERN } from "../../vibe/scripts/test-files.mjs";
import { boundProbeCommit, requiredContainerIdentity, specExecutionLimitation, tierEvidenceProblems } from "./e2e-tier.mjs";
import { probeE2eCapability, remoteCapabilityProbe } from "./e2e-capability-probe.mjs";
import { settlementSources } from "./ruling-evidence.mjs";
import { settlementProblems } from "./rulings-check.mjs";
import { currentPrTreeFacts, prBodyClaimProblems } from "./pr-body-claims.mjs";
import { surfaceFixProblems } from "./surface-fix-evidence.mjs";
import { overlapEvidenceProblems } from "./pr-overlap-evidence.mjs";
import { readTemplate, templateHeadingProblems } from "./pr-template.mjs";
import { GRAPH_CHANGE_SELECTOR, GRAPH_SELECTOR, prEvidenceShapeProblems, readTestSelection, TEST_SELECTORS, treeEquivalentCarryShapeProblems, laneReportShapeProblems } from "./pr-evidence-schema.mjs";
import { bundleBuildEvidenceProblem, vibeWorkerBundleImpact } from "./vibe-worker-bundle-impact.mjs";
import { committedLaneDelta, QaImpact, qaImpactRequest, qaImpactRequestAtCommit, qaImpactDirectCommitScope } from "./qa-impact.mjs";
import { proofSourceAt, testIntegrityProblems } from "./test-integrity.mjs";
import { desktopProofLeftByRuling, leftByRuling, RULING_HOST_LANES, targetedTestsRuling } from "./targeted-tests-ruling.mjs";
import { readMainSyncProvenance } from "../../vibe/scripts/dist/main-sync.mjs";
import { assertionChanges, parseDiff, regularTestText } from "./test-repair-moves.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { changedTestLanes } from "../../../lib/handoff/scripts/changed-test-lanes.mjs";
import { validationChange, validationDiff, ValidationChange } from "../../../lib/vibe/scripts/validation-diff.mjs";
import { deferredPolicyAdvisory } from "../../../lib/vibe/scripts/policy-advisory-deferred.mjs";
import { approvalClaimWarnings, expectationRulings } from "../../../lib/handoff/scripts/test-expectation-evidence.mjs";
import { nativeDesktopSpecRuns } from "../../../lib/handoff/scripts/native-lane-evidence.mjs";
import { directPrTests, isIndirect } from "../../vibe/scripts/targeted-test-selection.mjs";
import { decisionTableWarnings } from "../../../lib/handoff/scripts/decision-table-gate.mjs";
import { gitBaseReader } from "./frozen-render-base.mjs";
import { repositoryInstructionInventory, repositoryInstructionProblems } from "./path-citations.mjs";

const { withStableSource, validSourceIdentity, sameSource, sourceIdentity, committedSourceIdentity, committedFile } = await vibeCore("lib/vibe/scripts/tested-head.mjs");
const { readSessionRecord } = await vibeCore("lib/vibe/scripts/session-record.mjs");
const { checkoutBitbucket } = await vibeCore("lib/vibe/scripts/code-host.mjs");
const { githubRepository } = await vibeCore("lib/vibe/scripts/github-remote.mjs");
const { upstreamBranchName } = await vibeCore("lib/vibe/scripts/upstream-branch.mjs");
const { providerDataOr, sessionBinding } = await vibeCore("lib/vibe/scripts/provider.mjs");

// Diffs, worktree status and GitHub evidence are read in full and can exceed Node's 1 MiB default.
const MAX_BUFFER = 64 * 1024 * 1024;
const GH_LIST_FILE_CAP = 100;
const SCOPED_CORPUS_AUTHORITY = Symbol("scoped pull-request corpus authenticated by inventory");
const EXPORT = /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|type|interface|enum)\s+([\w$]+)/;
const BODY_EXPORT = /^export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function|class|interface)\b/;
const REFUSAL = /\bstatus\s*[:=(]\s*(4\d\d)\b/;
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g;
const SOURCE = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
const SUFFIXES = ["", ".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.tsx"];
const ASK = /[^.!?\n]*\b(?:say|state|explain|decide|justify)\b[^.!?\n]*\bin\s+the\s+(?:PR|pull request)\b[^.!?\n]*[.!?]?/gi;
const CITATION = /(?<![\w/.-])((?:[\w@.-]+\/)*[\w@.-]+\.[A-Za-z]{1,5}):(\d+)\b/g;
export { assertionChanges, parseDiff };
const CI_CHECK_PATH = /^(?:\.github\/(?:workflows|actions)\/|scripts\/)|(?:^|\/)(?:package\.json|turbo\.json|biome\.jsonc?)$|(?:^|\/)(?:lint|checks?|gates?)\//;
export const GENERIC_PR_RULES = Object.freeze({ e2eOwners: null, desktopSpecs: null, laneReport: null, refusalPaths: [], workspaceAliases: [] });

export const STACKED_BASE_STATEMENT = "Stacked pull request: its base is not main, so no required CI lane runs on it; local evidence is listed below.";

/** The session diff against `base`, untracked files counted as added. */
export function readDiff(worktree, base) {
  const files = parseDiff(git(worktree, ["diff", "-U0", "--no-color", "--no-ext-diff", "--no-renames", base]));
  for (const file of readGitInventory(worktree, ["ls-files", "--others", "--exclude-standard"]).trim().split("\n").filter(Boolean)) {
    const lines = readFileSync(path.join(worktree, file), "utf8").replace(/\n$/, "").split("\n");
    files.push({ path: file, status: "A", hunks: [{ newStart: 1, newCount: lines.length, removed: [], added: lines.map((text, i) => ({ line: i + 1, text })) }] });
  }
  return files;
}

/** Recompute changed proof candidates from the same recorded main-sync base as the inventory. */
function evidenceCandidateFiles(worktree) {
  const record = readSessionRecord(worktree);
  const base = proofCorpusBase(worktree);
  const localFixes = localFixPaths(record);
  const planPrefix = sessionLocalPlanPrefix(worktree);
  return readDiff(worktree, base).filter(file => !localFixes.has(file.path) && !isLocalPlanPath(file.path, planPrefix));
}

/** Open pull requests sharing a changed file, or a file a changed file imports. */
export function computeOverlap({ worktree, changed, prs, ownBranch }) {
  const changedSet = new Set(changed);
  const imported = new Set(changed.flatMap((file) => importsOf(worktree, file)).filter((file) => !changedSet.has(file)));
  const own = ownBranches(worktree, ownBranch);
  return prs
    .filter((pr) => !own.has(pr.headRefName) && !pr.unavailableReason)
    .map((pr) => ({ number: pr.number, title: pr.title,
      sharedFiles: pr.files.filter((file) => changedSet.has(file)), importedFiles: pr.files.filter((file) => imported.has(file)) }))
    .filter((pr) => pr.sharedFiles.length + pr.importedFiles.length > 0)
    .sort((a, b) => a.number - b.number);
}

function importsOf(worktree, file, aliases = prRules(worktree).workspaceAliases) {
  const absolute = path.join(worktree, file);
  if (!SOURCE.test(file) || !existsSync(absolute)) {
    return [];
  }
  return [...readFileSync(absolute, "utf8").matchAll(IMPORT)].flatMap(([, specifier]) => {
    const [, pkg, ...rest] = specifier.split("/");
    const alias = aliases.find((entry) => specifier.startsWith(entry.prefix));
    const bases = specifier.startsWith(".") ? [path.posix.join(path.posix.dirname(file), specifier)]
      : alias ? alias.bases.map((base) => base.replace("{package}", pkg).replace("{rest}", rest.join("/") || "index"))
      : [];
    const found = bases.flatMap((base) => SUFFIXES.map((suffix) => base + suffix))
      .find((candidate) => SOURCE.test(candidate) && existsSync(path.join(worktree, candidate)));
    return found ? [found] : [];
  });
}

/** Changed or removed exports outside tests, and new 4xx refusals under the repository's API folders `refusalPaths`. */
export function contractChanges(files, refusalPaths = []) {
  const contracts = [];
  const refusals = [];
  for (const file of files.filter((entry) => SOURCE.test(entry.path) && !isTestFile(entry.path))) {
    const added = new Map(file.hunks.flatMap((hunk) => hunk.added).map((line) => [EXPORT.exec(line.text)?.[1], line]));
    for (const hunk of file.hunks) {
      for (const line of hunk.removed) {
        const name = EXPORT.exec(line.text)?.[1];
        const replacement = name && added.get(name);
        if (name && !replacement) {
          contracts.push({ kind: "removed", name, path: file.path, line: hunk.newStart });
        } else if (name && signature(replacement.text) !== signature(line.text)) {
          contracts.push({ kind: "changed", name, path: file.path, line: replacement.line });
        }
      }
      for (const line of refusalPaths.some((prefix) => file.path.startsWith(prefix)) ? hunk.added : []) {
        const status = REFUSAL.exec(line.text)?.[1];
        if (status) {
          refusals.push({ path: file.path, line: line.line, status: Number(status) });
        }
      }
    }
  }
  return { contracts, refusals };
}

/** A function, class or interface is compared up to its body, anything else by its whole line. */
function signature(text) {
  const trimmed = text.trim();
  return BODY_EXPORT.test(trimmed) ? trimmed.split("{")[0].trim() : trimmed;
}

/** The evidence lanes a diff needs in the repository's `areas` (area-paths.mjs); none for a server-only diff. */
export function requiredLanes(changed, touchFlows = [], areas = GENERIC_AREAS, kinds) {
  const lanes = [];
  const visual = changed.filter(file => (kinds?.get(file) ?? validationChange(file)) === ValidationChange.Other);
  if (visual.some((file) => isUiFile(file, areas))) {
    lanes.push("web-host");
    if (visual.some((file) => areas.desktopHost.some((prefix) => file.startsWith(prefix)))) lanes.push("desktop-host");
    if (touchFlows.length > 0) lanes.push("webkit-iphone", "chromium-pixel");
    if (changed.some((file) => STORY_FILE.test(file))) lanes.push("storybook-plays");
  }
  if (changed.some(isE2ePath)) lanes.push("e2e");
  return lanes;
}

/**
 * The web E2E lane is left for CI only when every changed spec has complete
 * per-spec evidence that its selected runtime tier cannot execute it.
 */
function e2eLeftForCi(runsFile, changed, commit, rules, worktree) {
  const specs = changed.filter((file) => isE2ePath(file) && TEST_SPEC_PATTERN.test(file));
  const selection = readTestSelection(runsFile);
  return specs.length > 0 && selection.problems.length === 0
    && specs.every((spec) => e2eCarriedForCi(runsFile, selection.entries, spec, commit, rules, worktree));
}

/** Immutable carry is an explicit alternate authority, never a weaker interpretation of a failed ancestry check. */
function verifiedCarryImpact(runsFile, worktree, commit) {
  const carry = runsFile.treeEquivalentCarry;
  const shape = treeEquivalentCarryShapeProblems(carry);
  if (shape.length) throw new Error(shape.join("; "));
  if (!worktree || commit !== carry.published.commit) throw new Error("tree carry needs the verified published commit/worktree");
  // A tree point's proof commit may exist only on the host that ran it; its verified equal tree is read at the publication instead.
  const treeProof = carry.proof.kind === "tree";
  const proofCommit = treeProof ? carry.proof.proofCommit : carry.proof.commit;
  const local = sha => treeProof && sha === proofCommit ? commit : sha;
  const scopeCommit = local(proofCommit);
  return withStableSource(worktree, current => {
    const sourceCache = new Map();
    const fileHashes = new Map();
    const hashAt = (sha, file) => {
      const key = JSON.stringify([sha, file]);
      if (!fileHashes.has(key)) fileHashes.set(key, createHash("sha256").update(committedFile(worktree, sha, file)).digest("hex"));
      return fileHashes.get(key);
    };
    const sourceAt = sha => {
      if (!sourceCache.has(sha)) sourceCache.set(sha, committedSourceIdentity(worktree, sha));
      return sourceCache.get(sha);
    };
    const verifyPoint = point => {
      if (point.kind === "tree") {
        if (git(worktree, ["rev-parse", "--verify", `${commit}^{tree}`]) !== point.gitTree
          || sourceAt(commit).treeSha256 !== point.treeSha256) throw new Error("tree carry point's Git tree or tree hash differs from the publication");
        return;
      }
      if (git(worktree, ["rev-parse", "--verify", `${point.ref}^{commit}`]) !== point.commit
        || git(worktree, ["rev-parse", "--verify", `${point.commit}^{tree}`]) !== point.gitTree
        || !isDeepStrictEqual(sourceAt(point.commit), point.source)) throw new Error("tree carry ref, Git tree or source identity changed");
    };
    const points = [carry.proof, carry.published, ...(carry.proofs ?? [])];
    for (const point of points) verifyPoint(point);
    const byCommit = new Map(points.filter(point => point.kind !== "tree").map(point => [point.commit, point]));
    const allowedRuns = [], carried = [], carryProblems = [];
    let laneCache;
    const deltas = new Map();
    const scopes = new Map(); // All records from one immutable proof share one classification in this validation pass.
    const scopeFrom = boundary => {
      if (scopes.has(boundary)) return scopes.get(boundary);
      const request = { ...runsFile.qaImpactRequest, lastQa: { boundary } };
      delete request.since;
      let ancestor = false;
      try { git(worktree, ["merge-base", "--is-ancestor", boundary, scopeCommit]); ancestor = true; } catch { /* Explicit binding is required below. */ }
      if (!ancestor && !byCommit.has(boundary)) throw new Error("non-ancestor scope needs a pinned proof point");
      const scope = ancestor && carry.proofs === undefined ? qaImpactRequestAtCommit(worktree, request, scopeCommit)
        : qaImpactDirectCommitScope(worktree, request, scopeCommit);
      scopes.set(boundary, scope);
      return scope;
    };
    if (!isDeepStrictEqual(runsFile.source, carry.published.source) || current.head !== commit || current.treeSha256 !== carry.published.source.treeSha256
      || git(worktree, ["status", "--porcelain", "--untracked-files=all"]) !== ""
      || (treeProof && (carry.proof.gitTree !== carry.published.gitTree || carry.proof.treeSha256 !== carry.published.source.treeSha256))) {
      throw new Error("tree carry needs clean equal Git/source trees at proof and publication");
    }
    if (runsFile.qaImpactRequest?.since !== undefined && runsFile.qaImpactRequest.since !== runsFile.qaImpactRequest?.lastQa?.boundary) throw new Error("carry scope boundary differs from request");
    const impact = scopeFrom(runsFile.qaImpactRequest?.lastQa?.boundary);
    if (carry.laneKey !== impact.laneKey || carry.laneKey !== runsFile.targetedInventory?.impactKey
      || carry.laneKey !== runsFile.qaImpact?.laneKey) throw new Error("tree carry lane key differs from recomputed proof scope");
    const allRuns = [...(runsFile.testRuns ?? []), ...(runsFile.runs ?? [])];
    const metadata = realpathSync(git(worktree, ["rev-parse", "--absolute-git-dir"]));
    for (const record of carry.runs) {
      const result = record.result;
      const { carryProof, ...originalResult } = result;
      const differentTree = byCommit.get(result.commit)?.gitTree !== undefined
        && byCommit.get(result.commit).gitTree !== carry.published.gitTree;
      if (!treeProof && !byCommit.has(result.commit)) throw new Error("tree carry run needs a pinned proof point");
      if (differentTree) {
        let recorded = carryProof;
        if (!recorded) {
          laneCache ??= readRecords(worktree);
          recorded = laneCache.find(row => row.result === "cached" && row.command === result.command
            && row.head === commit && row.unaffectedSince === result.commit && row.reusedFrom?.head === result.commit)?.carryProof;
        }
        if (!deltas.has(result.commit)) {
          const request = !carryProof && recorded?.selection?.graph?.graphEvidence
            ? { ...runsFile.qaImpactRequest, laneSelections: recorded.selection.repository, committedSelection: recorded.selection.graph }
            : runsFile.qaImpactRequest;
          try { deltas.set(result.commit, committedLaneDelta(worktree, request, result.commit, commit).proof); }
          catch (error) { deltas.set(result.commit, { problem: error.message }); }
        }
        const delta = deltas.get(result.commit);
        const reject = reason => carryProblems.push(`${result.lane}: result not carried (${reason})`);
        if (delta.problem) { reject(delta.problem); continue; }
        if (!isDeepStrictEqual(recorded, delta)) { reject("missing or changed selection record"); continue; }
        if (allRuns.some(run => run.commit === commit && run.lane === result.lane && run.command === result.command
          && (run.status === "failed" || (Number.isInteger(run.exitCode) && run.exitCode !== 0 && !isMainPreexisting(run))))) {
          reject("the lane failed on the published tree");
          continue;
        }
        if (delta.selection.lanes.some(lane => lane === result.lane || carryLaneCommand(lane) === carryLaneCommand(result.command))) {
          reject("committed delta selects this lane");
          continue;
        }
      }
      if (runsFile.targetedInventory?.laneReport?.source?.kind === "github-workflow"
        && !runsFile.targetedInventory.laneReport.matches?.some(lane => lane.name === result.lane && lane.command === result.command)) {
        throw new Error("tree carry result is not an exact declared workflow lane");
      }
      if (record.scopeKey !== carry.laneKey || !allRuns.some(run => isDeepStrictEqual(run, result))) throw new Error("tree carry recorded run or lane key changed");
      if (!differentTree && result.commit !== proofCommit) {
        const intervening = scopeFrom(result.commit);
        if (impact.lanes.includes(result.lane) || intervening.lanes.includes(result.lane)) throw new Error("tree carry scope includes this lane; original result is not reusable");
      }
      const file = path.join(metadata, record.receipt.path);
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > 4 * 1024 * 1024 || realpathSync(file) !== file) throw new Error("tree carry receipt is not a bounded regular private file");
      const bytes = readFileSync(file);
      if (createHash("sha256").update(bytes).digest("hex") !== record.receipt.sha256) throw new Error("tree carry receipt hash changed");
      const receipt = JSON.parse(bytes);
      if (Object.keys(receipt).sort().join("|") !== "coveredFiles|result|source|version" || receipt.version !== 1
        || !isDeepStrictEqual(receipt.source, { ...sourceAt(local(result.commit)), head: result.commit }) || !isDeepStrictEqual(receipt.result, differentTree ? originalResult : result)
        || !isDeepStrictEqual(receipt.coveredFiles, record.coveredFiles)) throw new Error("tree carry receipt is incomplete or its recorded result/source changed");
      const coveredPaths = new Set(record.coveredFiles.map(item => item.path));
      const laneSource = runsFile.targetedInventory?.laneReport?.source;
      // Operator ruling (2026-12-11): vibe never blocks work. The carried command still matches the declared lane exactly.
      if (laneSource?.kind === "github-workflow" && !coveredPaths.has(laneSource.path)) {
        deferredPolicyAdvisory({ code: "CARRY_WORKFLOW_UNCOVERED", worktree, found: `the tree carry for lane ${result.lane} does not cover ${laneSource.path}`,
          suggest: "add the workflow file to the carry's coveredFiles" });
      }
      const selected = runsFile.qaImpactRequest?.laneSelections?.files ?? runsFile.qaImpactRequest?.laneSelections ?? {};
      if (impact.changedFiles.some(file => selected[file]?.includes(result.lane) && !coveredPaths.has(file))) throw new Error("tree carry omits a changed covered file");
      for (const covered of record.coveredFiles) for (const sha of new Set([local(result.commit), scopeCommit, commit])) {
        if (hashAt(sha, covered.path) !== covered.sha256) throw new Error(`${covered.path}: tree carry covered file changed`);
      }
      allowedRuns.push(result);
      if (differentTree) carried.push({ lane: result.lane, command: result.command, ...deltas.get(result.commit) });
    }
    // Recheck refs after all receipts/object reads, not only before the scan.
    for (const point of points) verifyPoint(point);
    const currentRuns = allRuns.filter(run => run.commit === commit && passedOrMainPreexisting(run));
    const requiredLanes = new Set(), requiredTests = new Set();
    for (const delta of deltas.values()) {
      for (const lane of delta.selection?.lanes ?? []) requiredLanes.add(lane);
      for (const test of delta.selection?.tests ?? []) requiredTests.add(test);
    }
    const declared = runsFile.targetedInventory?.laneReport?.matches ?? [];
    for (const lane of requiredLanes) {
      const recipe = declared.find(row => row.name === lane || carryLaneCommand(row.command) === carryLaneCommand(lane));
      const passed = currentRuns.some(run => run.lane && (recipe
        ? run.lane === recipe.name && run.command === recipe.command : run.command === lane));
      if (!passed) carryProblems.push(`${lane}: selected by the carry diff and needs a result on ${commit}`);
    }
    for (const test of requiredTests) {
      if (!currentRuns.some(run => run.path === test && run.command && Array.isArray(run.cases) && run.cases.length)) {
        carryProblems.push(`${test}: selected by the carry diff and needs a result on ${commit}`);
      }
    }
    return { impact, allowedRuns, carried, carryProblems };
  });
}

function recomputedImpact(runsFile, worktree, commit) {
  let normal;
  if (!worktree || !runsFile?.qaImpactRequest) normal = { problem: "older lane evidence needs a qaImpactRequest recomputed in the worktree" };
  else try {
    const impact = qaImpactRequest(worktree, runsFile.qaImpactRequest);
    normal = /^[a-f0-9]{16}$/.test(impact.laneKey ?? "") ? { impact } : { problem: "recomputed QA impact has no laneKey" };
  } catch (error) { normal = { problem: `QA impact could not be recomputed: ${error.message}` }; }
  if (runsFile?.treeEquivalentCarry === undefined) return normal;
  try {
    return verifiedCarryImpact(runsFile, worktree, commit);
  } catch (error) { return { problem: `lane results not carried: ${error.message}` }; }
}

const FOLLOW_UP_QA_LANES = new Set([...RULING_HOST_LANES, "webkit-iphone", "chromium-pixel"]);

/** An exact prior published QA run may carry only across a recomputed non-rendering delta. */
function unaffectedFollowUpQa(run, evidence, commit, worktree, rulingId) {
  if (run?.status !== "not-run" || !FOLLOW_UP_QA_LANES.has(run.lane) || !hasEvidenceText(run.reason)
    || !hasEvidenceText(run.command) || run.commit !== commit || !worktree) return false;
  const prior = readSessionRecord(worktree)?.pullRequest;
  const from = prior?.head;
  if (!Number.isSafeInteger(prior?.number) || !/^[a-f0-9]{40}$/.test(from ?? "") || from === commit
    || !/^[a-f0-9]{40}$/.test(commit ?? "")) return false;
  if (leftByRuling(run, rulingId)) return true;
  if (run.carriedFrom !== from || evidence.qaImpactRequest?.lastQa?.boundary !== from
    || !evidence.runs.some((entry) => entry?.lane === run.lane && entry.command === run.command
      && entry.commit === from && entry.status === "passed" && hasEvidenceText(entry.outcome))) return false;
  try {
    git(worktree, ["merge-base", "--is-ancestor", from, commit]);
    return qaImpactDirectCommitScope(worktree, evidence.qaImpactRequest, commit).outcome === QaImpact.None;
  } catch { return false; }
}

function verifiedLaneCarry(run, commit, worktree, recomputed) {
  if (recomputed?.allowedRuns) return recomputed.allowedRuns.some(record => isDeepStrictEqual(record, run));
  if (!worktree || !/^[a-f0-9]{40}$/.test(run.commit ?? "") || !/^[a-f0-9]{40}$/.test(commit ?? "")) return false;
  try { return git(worktree, ["rev-parse", `${run.commit}^{tree}`]) === git(worktree, ["rev-parse", `${commit}^{tree}`]); }
  catch { return false; }
}

/** Compare a targeted inventory entry with the exact cases its run recorded at the given source. */
function matchingTargetedRun(runs, entry, commit, passed = passedOrMainPreexisting) {
  return runs.some((run) => run?.path === entry.path && passed(run) && run.commit === commit
    && run.command === entry.command && Array.isArray(run.cases) && entry.cases.every((name) => run.cases.includes(name)));
}

/** The ruled Desktop specs with both a passing per-spec row and an attested native execution at this head. */
function targetedNativeDesktopCoverage(evidence, worktree, commit, rulingId, readNativeDesktop, retired = new Set()) {
  const desktopPrefix = rulingId && worktree && /^[a-f0-9]{40}$/.test(commit ?? "") ? prRules(worktree).desktopSpecs : null;
  const entries = evidence?.targetedInventory?.entries;
  if (!desktopPrefix || !Array.isArray(entries)) return { specs: [], covered: new Set() };
  const desktop = entries.filter(entry => entry?.kind === "e2e" && typeof entry.path === "string"
    && entry.path.startsWith(desktopPrefix) && !retired.has(entry.path));
  const runs = Array.isArray(evidence.testRuns) ? evidence.testRuns : [];
  const receipts = desktop.length ? readNativeDesktop(worktree, commit) : new Set();
  const covered = desktop.filter(entry => receipts.has(entry.path) && (!entry.resultCommit || entry.resultCommit === commit)
    && hasEvidenceText(entry.command) && Array.isArray(entry.cases) && entry.cases.length > 0
    && matchingTargetedRun(runs, entry, commit, run => run.status === "passed"));
  return { specs: desktop.map(({ path }) => path), covered: new Set(covered.map(({ path }) => path)) };
}

/** Resolve a changed Desktop support file through the verifier's recorded E2E-by-reference selection. */
function nativeDesktopCoversPath(file, covered, selection, desktopPrefix) {
  if (covered.has(file)) return true;
  if (!desktopPrefix || !file.startsWith(desktopPrefix) || TEST_SPEC_PATTERN.test(file)) return false;
  const specs = selection.filter(row => row.file === file && row.selector === "e2e-reference").flatMap(row => row.tests);
  return specs.length > 0 && specs.every(spec => covered.has(spec));
}

/** Require each selected lane or its explicitly verified follow-up disposition. */
export function evidenceProblems(runsFile, changed, commit, worktree, rulingId = null, kinds, readNativeDesktop = nativeDesktopSpecRuns) {
  if (!Array.isArray(runsFile?.touchFlows) || (runsFile.touchFlows.length === 0 && !runsFile.touchFlowsReason)) {
    return ["list every touched card, narrow or touch flow in touchFlows, or [] with a touchFlowsReason"];
  }
  const allRuns = Array.isArray(runsFile?.runs) ? runsFile.runs : [];
  const follows = new Set(allRuns.filter((run) => unaffectedFollowUpQa(run, runsFile, commit, worktree, rulingId)));
  const carriedProof = (run) => run?.commit !== commit && [...follows].some((next) => next.carriedFrom === run?.commit && next.lane === run?.lane && next.command === run?.command);
  const older = Boolean(commit) && allRuns.some((run) => run?.commit && run.commit !== commit && !carriedProof(run) && !leftByRuling(run, rulingId));
  const recomputed = older || runsFile?.treeEquivalentCarry !== undefined ? recomputedImpact(runsFile, worktree, commit) : null;
  if (recomputed?.problem) return [recomputed.problem];
  const impactKey = recomputed?.impact?.laneKey;
  const lanes = new Set(requiredLanes(changed, runsFile.touchFlows, sessionAreas(worktree), kinds));
  if (lanes.has("web-host") && allRuns.some(run => run?.lane === "storybook-plays")) lanes.add("storybook-plays");
  return [...(recomputed?.carryProblems ?? []), ...[...lanes].flatMap((lane) => {
    if (lane === "e2e") {
      const rules = prRules(worktree);
      const { covered } = targetedNativeDesktopCoverage(runsFile, worktree, commit, rulingId, readNativeDesktop);
      const selection = covered.size ? readTestSelection(runsFile, [rules.graphSelector].filter(Boolean)) : null;
      const byReference = selection?.problems.length === 0 ? selection.entries : [];
      const uncovered = changed.filter(file => isE2ePath(file) && !nativeDesktopCoversPath(file, covered, byReference, rules.desktopSpecs));
      const unresolvedDesktopSupport = rulingId && rules.desktopSpecs &&
        uncovered.some(file => file.startsWith(rules.desktopSpecs) && !TEST_SPEC_PATTERN.test(file));
      if (!uncovered.length || !unresolvedDesktopSupport && e2eLeftForCi(runsFile, uncovered, commit, rules, worktree)) return [];
    }
    const runs = allRuns.filter((run) => run?.lane === lane && !carriedProof(run));
    if (runs.length === 0) return [`${lane}: no run recorded`];
    return runs.flatMap((run) => acceptsEngineeringLimitation(run, runsFile, worktree) ? [] : follows.has(run) || RULING_HOST_LANES.includes(lane) && leftByRuling(run, rulingId)
      ? (run.command ? [] : [`${lane}: command missing`]) : [
      ...(passedOrMainPreexisting(run) ? [] : [`${lane}: ${run.status ?? "no status"}; a pull request never opens on an unfinished or failed run`]),
      ...(run.command && run.outcome ? [] : [`${lane}${NO_OUTCOME}`]),
      ...(impactKey && run.commit !== commit && run.laneKey !== impactKey && !recomputed?.allowedRuns?.some(record => isDeepStrictEqual(record, run)) ? [`${lane}: changed-file scope ${run.laneKey ?? "missing"} does not match recomputed ${impactKey}`] : []),
      ...(run.commit !== commit && !verifiedLaneCarry(run, commit, worktree, recomputed) ? [`${lane}: no verified tree carry receipt for the recorded run`] : []),
      ...(lane === "storybook-plays" ? playVerdictProblems(run, isMainPreexisting(run)) : []),
    ]);
  })];
}

/** What a drafted body gets wrong against the facts. */
export function bodyProblems(body, facts, files, prBase, template = "", runsFile = null, planPrefix = null, defaultBase = FALLBACK_BRANCH) {
  const flat = body.replace(/\s+/g, " ");
  const byPath = new Map(files.map((file) => [file.path, file]));
  const changedLine = (file, line) => file.hunks.some((hunk) => hunk.added.some((entry) => entry.line === line)
    || (hunk.newCount === 0 && (line === hunk.newStart || line === hunk.newStart + 1)));
  return [
    ...[...body.matchAll(CITATION)].flatMap(([cited, file, line]) => (byPath.has(file) && byPath.get(file).status !== "D" && changedLine(byPath.get(file), Number(line))
      ? [] : [`${cited} is not a changed line of the diff`])),
    ...facts.assertionChanges.map((change) => (change.line ? `${change.path}:${change.line}` : change.path))
      .filter((cite) => !body.includes(cite)).map((cite) => `assertion change ${cite} is not listed`),
    ...facts.contractChanges.filter((change) => !body.includes(change.name)).map((change) => `${change.kind} export ${change.name} is not listed`),
    ...facts.refusals.filter((refusal) => !body.includes(`${refusal.path}:${refusal.line}`))
      .map((refusal) => `new ${refusal.status} refusal ${refusal.path}:${refusal.line} is not listed`),
    ...facts.asks.filter((ask) => !flat.includes(ask)).map((ask) => `ticket ask not quoted and answered: ${ask}`),
    ...(prBase !== defaultBase && !flat.includes(STACKED_BASE_STATEMENT) ? [`base is ${prBase}; add verbatim: ${STACKED_BASE_STATEMENT}`] : []),
    ...pointerProblems(body, planPrefix).map(({ line, kind }) => `body line ${line}: ${kind}`),
    ...prBodyClaimProblems(body, runsFile, facts.tree),
    ...templateHeadingProblems(body, template),
  ];
}

/** The session's repository, from its worktree's origin. */
export function sessionRepository(worktree) {
  return checkoutBitbucket(worktree)?.repository ?? githubSessionRepository(worktree);
}

function githubSessionRepository(worktree) {
  let origin = null;
  try { origin = git(worktree, ["remote", "get-url", "origin"]); } catch { /* reported below */ }
  const repository = githubRepository(origin);
  if (!repository) throw new Error(`the worktree's origin remote (${origin ?? "none"}) is not a github.com repository, so its open pull requests cannot be listed`);
  return repository;
}

/** Every open PR of the session's repository with its complete file list. */
export function loadOpenPrs(worktree) {
  const host = checkoutBitbucket(worktree);
  if (host) return host.openPullRequests().map(pr => ({ ...pr, files: host.changedFiles(pr.number) }));
  const repo = githubSessionRepository(worktree);
  const prs = capturedJson(gh(["pr", "list", "--repo", repo, "--state", "open", "--limit", "200", "--json", "number,title,headRefName,files"]));
  return prs.map(({ files, ...pr }) => {
    if (files.length < GH_LIST_FILE_CAP) return { ...pr, files: files.map((file) => file.path) };
    const endpoint = `repos/${repo}/pulls/${pr.number}`;
    const count = Number(gh(["api", endpoint, "--jq", ".changed_files"]));
    const names = gh(["api", "--paginate", `${endpoint}/files?per_page=100`, "--jq", ".[].filename"]).split("\n").filter(Boolean);
    if (!Number.isSafeInteger(count) || count < GH_LIST_FILE_CAP || names.length > count) {
      throw new Error(`PR #${pr.number} returned an invalid changed-file count`);
    }
    if (names.length === count) return { ...pr, files: names };
    if (names.length === 3000 && count > 3000) return { ...pr, files: [],
      unavailableReason: `GitHub file API exposes 3000 of ${count} changed files` };
    throw new Error(`PR #${pr.number} file API returned ${names.length} of ${count} changed files; overlap is unverified`);
  });
}

/** The facts for the inventory's JSON, with the gates when a body or a runs file is given. */
export function pullRequestFacts({ worktree, base, include, prs, ownBranch, ticketText, rulingsText, body, runs, commit, prBase = defaultBranchName((...args) => git(worktree, args)), requiredTests = [], pathCitations = [], frozenStoryMoves = [], template,
  probeCapability = currentCapabilityProbe }) {
  return withStableSource(worktree, current => {
    const binding = runs?.source === undefined ? { testedCommit: commit, problems: [] }
      : authenticatedSourceCarry(worktree, runs.source, current, commit);
    const testedCommit = binding.testedCommit;
    const bindingProblems = binding.problems;
    const files = readDiff(worktree, base).filter((file) => include.has(file.path));
    const changed = files.map((file) => file.path);
    const changeEvidence = readSessionRecord(worktree)
      ? sessionChangeEvidence({ worktree, base, head: current.head, changed, evidence: runs, testedCommit,
        verifyRuns: bindingProblems.length === 0 }) : null;
    if (changeEvidence?.directTestSelection.warnings.length) deferredPolicyAdvisory({
      code: "PR_TEST_SELECTION", worktree, found: changeEvidence.directTestSelection.warnings.join("\n"),
      suggest: "record the available targeted results in the pull request facts",
    });
    const bundleInputs = vibeWorkerBundleImpact(worktree, base);
    const carry = runs?.treeEquivalentCarry ? recomputedImpact(runs, worktree, testedCommit) : null;
    const carriedBundleRuns = carry?.allowedRuns ?? [];
    const bundleProblem = bundleBuildEvidenceProblem(bundleInputs, runs, current,
      row => carriedBundleRuns.some(carried => isDeepStrictEqual(carried, row)));
    const { contracts, refusals } = contractChanges(files, prRules(worktree).refusalPaths);
    const areas = sessionAreas(worktree);
    const kinds = validationKinds(worktree, base);
    const changedTests = runs === undefined ? null : changedTestLanes(worktree, base);
    const claims = body === undefined ? [] : approvalClaimWarnings(body, expectationRulings(worktree), worktree);
    for (const claim of claims) deferredPolicyAdvisory({
      code: "UNSOURCED_BEHAVIOR_CLAIM", worktree, found: "PR body line " + claim.line + ": " + claim.text,
      suggest: "Cite the ticket criterion, PRD, or recorded human ruling",
    });
    const facts = {
      pathCitations,
      frozenStoryMoves,
      ...(changeEvidence ? { repositoryInstructions: changeEvidence.repositoryInstructions,
        directTestSelection: changeEvidence.directTestSelection, decisionTableWarnings: changeEvidence.decisionTableWarnings } : {}),
      serverOnly: !changed.some((file) => isUiFile(file, areas)),
      requiredLanes: requiredLanes(changed, [], areas, kinds),
      bundleInputs,
      ...(carry ? { laneCarry: carry.carried ?? [] } : {}),
      assertionChanges: assertionChanges(files, {
        readBase: (file) => committedFile(worktree, base, file).toString("utf8"),
        readHead: (file) => regularTestText(worktree, file),
      }),
      ...(claims.length ? { approvalClaimWarnings: claims } : {}),
      contractChanges: contracts,
      refusals,
      asks: ticketText ? [...new Set([...ticketText.matchAll(ASK)].map(([ask]) => ask.replace(/\s+/g, " ").trim()))] : [],
      overlap: prs ? computeOverlap({ worktree, changed, prs, ownBranch }) : null,
      overlapUnavailable: prs ? prs.filter((pr) => pr.unavailableReason && !ownBranches(worktree, ownBranch).has(pr.headRefName))
        .map(({ number, title, unavailableReason: reason }) => ({ number, title, reason })) : [],
    };
    return {
      ...facts,
      ...(body === undefined ? {} : { prBodyProblems: [
        ...settlementProblems(body, settlementSources(worktree)),
        ...bodyProblems(body, { ...facts, tree: currentPrTreeFacts(worktree, base, current.head) }, files, prBase, template ?? readTemplate(worktree, base), runs, sessionLocalPlanPrefix(worktree),
          defaultBranchName((...args) => git(worktree, args))),
        ...(/^\s*(?:[-*]\s+)?Fix surface:/m.test(body) ? surfaceFixProblems(body, files, {
          head: (file) => proofSourceAt(worktree, file), headFiles: readGitInventory(worktree, ["ls-files", "-z"]).trim().split("\0"),
          currentHead: () => current.head, receiptDir: git(worktree, ["rev-parse", "--absolute-git-dir"]), surfaceProofs: () => runs,
        }).map(({ reason }) => reason) : []),
      ] }),
      ...(runs === undefined ? {} : { prEvidenceProblems: [
        ...bindingProblems,
        ...(changeEvidence?.problems ?? []),
        ...knownMainFailureProblems(runs),
        ...overlapEvidenceProblems(worktree, facts, ticketText, body !== undefined),
        ...(bundleProblem ? [bundleProblem] : []),
        ...prEvidenceValidationProblems(runs, testedCommit, { worktree, files, scopeBase: base, scopeInclude: include,
          scopeAuthority: SCOPED_CORPUS_AUTHORITY,
          readSource: file => proofSourceAt(worktree, file), probeCapability, currentCommit: commit,
          requiredTests, ticketText, rulingsText }),
        ...(changedTests ? [] : [
          ...ciCheckProblems(runs, changed, testedCommit),
          ...pathWorkflowProblems(runs, changed, workflowsAt(worktree, current.head), testedCommit, {
            rulingId: targetedTestsRuling(runs, { ticketText, rulingsText }).id,
          }),
        ]),
      ] }),
    };
  });
}

/** Recompute the importer and owner-rule evidence from the candidate and its comparison base. */
export function sessionChangeEvidence({ worktree, base, head, changed, evidence, testedCommit = head, verifyRuns = true }) {
  const baseline = gitBaseReader(worktree, base);
  const candidate = gitBaseReader(worktree, head);
  const rules = prRules(worktree);
  // A change to instructions cannot remove its existing obligations.
  const instructionFiles = new Set([...baseline.baseFiles, ...candidate.baseFiles]);
  const instructionText = file => baseline.baseText(file) ?? candidate.baseText(file);
  const repositoryInstructions = repositoryInstructionInventory(changed, instructionFiles, instructionText, rules.repositoryRules);
  const { tests, warning } = directPrTests({
    files: candidate.baseFiles, changed, readMany: candidate.baseBlobs, aliases: rules.workspaceAliases,
  });
  const runs = verifyRuns && Array.isArray(evidence?.testRuns) ? evidence.testRuns : [];
  const ran = new Set(runs.filter(run => run?.commit === testedCommit && passedOrMainPreexisting(run)).map(run => run.path));
  const entries = tests.map(entry => ({ ...entry, passed: ran.has(entry.test) }));
  // A shared module can be behind hundreds of tests, so these share one line.
  const unrun = entries.filter(entry => !entry.passed && isIndirect(entry)).map(({ test }) => test);
  const warnings = [
    ...(warning ? [warning] : []),
    ...entries.filter(entry => !entry.passed && !isIndirect(entry)).map(({ test }) => `${test}: missing passing targeted test result on ${testedCommit}`),
    ...(unrun.length ? [`${unrun.length} tests reach a changed file through other modules and have no passing result on ${testedCommit}: ${unrun.slice(0, 10).join(", ")}${unrun.length > 10 ? ", and others in directTestSelection" : ""}`] : []),
  ];
  return { repositoryInstructions, directTestSelection: { tests: entries, warnings }, decisionTableWarnings: decisionTableWarnings(worktree),
    problems: evidence === undefined ? [] : repositoryInstructionProblems(repositoryInstructions, evidence, instructionText),
    requiresEvidence: repositoryInstructions.some(entry => entry.instructionFiles.length > 0) };
}

/** Bind required owner-rule evidence and credit only authenticated results for the outgoing commit. */
export function publishedChangeEvidence(worktree, base, head, changed, evidence) {
  const binding = authenticatedSourceCarry(worktree, evidence?.source, committedSourceIdentity(worktree, head), head);
  const facts = sessionChangeEvidence({ worktree, base, head, changed, evidence,
    testedCommit: binding.testedCommit, verifyRuns: !binding.problems.length });
  return { ...facts, problems: facts.requiresEvidence ? [...facts.problems, ...binding.problems] : facts.problems };
}

/** Authenticate the same clean ancestor/equal-tree carry for inventory and PR comment. */
function authenticatedSourceCarry(worktree, source, current, publishedCommit) {
  let ancestor = false;
  if (validSourceIdentity(source)) {
    try { git(worktree, ["merge-base", "--is-ancestor", source.head, current.head]); ancestor = true; }
    catch { /* Unproven ancestry remains a failed carry. */ }
  }
  const omitted = git(worktree, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"]) !== "";
  const problems = !validSourceIdentity(source) || source.treeSha256 !== current.treeSha256
    || publishedCommit !== current.head || !ancestor || omitted
    ? [omitted
      ? "published commit omitted uncommitted or untracked inputs covered by the tested source identity"
      : "tested source identity does not match current content and its proven commit ancestry"] : [];
  return { testedCommit: problems.length ? publishedCommit : source.head, problems };
}

function currentCapabilityProbe({ worktree, commit, remote }) {
  if (remote) return remoteCapabilityProbe(remote);
  if (git(worktree, ["rev-parse", "HEAD"]) !== commit) throw new Error("HEAD moved before the capability probe");
  return probeE2eCapability({ worktree, commit });
}

/**
 * Confirm the verifier's CI carry still matches a fresh read-only runtime probe
 * of the machine that recorded it: this one, or the recorded host when another
 * machine ran the lanes, whose probe binds by the head's Git tree.
 * A fabricated "no Docker" report cannot waive E2E merely by selecting no tier;
 * a changed prerequisite requires fresh evidence.
 */
export function capabilityProbeProblems(evidence, worktree, commit, probeCapability = currentCapabilityProbe, currentCommit = commit) {
  const carried = (Array.isArray(evidence?.testRuns) ? evidence.testRuns : [])
    .filter((run) => run?.status === "not-run" && typeof run.path === "string" && isE2ePath(run.path));
  if (carried.length === 0) return [];
  const recorded = evidence?.e2eCapability;
  const hasRunnerIdentity = recorded?.host !== undefined || recorded?.machineId !== undefined;
  if (hasRunnerIdentity && !isMachineId(recorded.machineId)) return ["E2E capability evidence is missing a machine ID; rerun the capability probe on its runner"];
  const localId = hasRunnerIdentity ? currentMachineId() : null;
  if (hasRunnerIdentity && !localId) return ["could not identify the local machine to verify the E2E capability probe"];
  const remote = hasRunnerIdentity && recorded.machineId !== localId;
  const gitTree = commit && (remote || recorded?.probedCommit !== commit) ? treeOf(worktree, commit) : null;
  if (!commit || (recorded?.probedCommit !== commit && !boundProbeCommit(recorded, commit, gitTree))) return ["E2E capability probe is not bound to the final committed HEAD"];
  let current;
  try {
    current = probeCapability(remote ? { worktree, commit: currentCommit, remote: { host: recorded.host, runnerWorktree: recorded.runnerWorktree,
      probeScript: recorded.probeScript, gitTree } } : { worktree, commit: currentCommit });
  } catch { return ["current E2E capability probe could not be verified; do not carry specs to CI"]; }
  const fresh = remote ? current?.host === recorded.host && Boolean(gitTree) && current.gitTree === gitTree : current?.probedCommit === currentCommit;
  if (!current?.container || !current.desktopHarness || !fresh || (hasRunnerIdentity && current.machineId !== recorded.machineId)) {
    return ["current E2E capability probe is incomplete; do not carry specs to CI"];
  }
  const named = recorded.container;
  if (!named || named.dockerPresent !== current.container.dockerPresent
    || named.dockerReachable !== current.container.dockerReachable
    || named.minimumMemoryGiB !== current.container.minimumMemoryGiB
    || named.minimumDiskGiB !== current.container.minimumDiskGiB
    || named.command !== current.container.command
    || (named.memoryGiB >= named.minimumMemoryGiB) !== (current.container.memoryGiB >= current.container.minimumMemoryGiB)
    || (named.diskGiB >= named.minimumDiskGiB) !== (current.container.diskGiB >= current.container.minimumDiskGiB)
    || named.runnable !== current.container.runnable
    || named.notRunnableReason !== current.container.notRunnableReason) {
    return ["Docker runtime probe differs from the current machine; rerun the read-only capability probe and rewrite CI carry evidence"];
  }
  if (!named.secretsSet || !current.container.secretsSet) {
    return ["E2E identity-key presence probe is incomplete; do not carry specs to CI"];
  }
  for (const key of requiredContainerIdentity()) {
    if (named.secretsSet?.[key] !== current.container.secretsSet[key]) {
      return ["E2E identity-key presence differs from the current machine; rerun the read-only capability probe"];
    }
  }
  const desktopSpecs = prRules(worktree).desktopSpecs;
  if (desktopSpecs && carried.some((run) => run.path.startsWith(desktopSpecs))
    && (recorded.desktopHarness?.available !== current.desktopHarness.available
      || recorded.desktopHarness?.reason !== current.desktopHarness.reason
      || recorded.desktopHarness?.probe !== current.desktopHarness.probe)) {
    return ["Desktop displayless probe differs from the current machine; rerun the read-only capability probe"];
  }
  return [];
}

const UNRUN = /^(?:lane )?(.+?): (?:no run recorded$|.+; a pull request never opens on an unfinished or failed run$|no passing run of its lane command |selected but no passing or carried run |selected test is absent from the targeted inventory$|no passing targeted run with )/;
const NO_OUTCOME = ": command or visible outcome missing";

/** Split validation problems into the lanes and tests that only lack a passing run, by name, and every other problem. */
export function unrunEvidence(problems) {
  const names = new Set(problems.flatMap(problem => UNRUN.exec(problem)?.[1] ?? []));
  return { names, other: problems.filter(problem => !UNRUN.test(problem)
    && !(problem.endsWith(NO_OUTCOME) && names.has(problem.slice(0, -NO_OUTCOME.length)))) };
}

/** One source-backed carry and mutation-proof decision for inventory and PR comment. */
export function prEvidenceValidationProblems(evidence, commit, options = {}) {
  const { worktree, probeCapability = currentCapabilityProbe } = options;
  const receiptDir = options.receiptDir ?? (worktree ? git(worktree, ["rev-parse", "--absolute-git-dir"]) : undefined);
  const current = worktree ? sourceIdentity(worktree) : options.currentSource;
  const currentCommit = options.currentCommit ?? current?.head ?? commit;
  let sourceProblems = [];
  if (current && (!validSourceIdentity(evidence?.source) || commit !== evidence.source.head)) {
    sourceProblems = ["evidence source does not match the current worktree HEAD and source identity"];
  } else if (current && !sameSource(evidence.source, current)) {
    sourceProblems = worktree
      ? authenticatedSourceCarry(worktree, evidence.source, current, current.head).problems
        .map(problem => `evidence source does not match the current worktree HEAD and source identity: ${problem}`)
      : ["evidence source does not match the current worktree HEAD and source identity"];
  }
  let files = options.files ?? options.candidateFiles;
  let scopeProblems = [];
  if (worktree) {
    try {
      const authenticated = options.scopeAuthority === SCOPED_CORPUS_AUTHORITY
        && options.scopeBase && options.scopeInclude instanceof Set
        ? readDiff(worktree, options.scopeBase).filter(file => options.scopeInclude.has(file.path))
        : evidenceCandidateFiles(worktree);
      if (Array.isArray(files)) {
        const expected = authenticated.map(file => file.path).sort();
        const supplied = files.map(file => file.path).sort();
        if (!isDeepStrictEqual(supplied, expected)) scopeProblems = ["changed proof corpus does not match the authenticated session scope"];
      } else files = authenticated;
    } catch { files = null; }
  }
  const candidateProblem = Array.isArray(files) ? [] : ["changed proof candidates need an exact worktree or explicit test corpus"];
  if (!Array.isArray(files)) files = [];
  const readSource = options.readSource ?? (worktree ? file => proofSourceAt(worktree, file) : () => null);
  // The changed corpus is read as main reads it; only evidence-named proof paths go through the bounded reader.
  const readCandidates = options.readCandidates ?? (worktree ? file => {
    try { return readFileSync(path.join(worktree, file), "utf8"); } catch { return null; }
  } : readSource);
  const ruling = targetedTestsRuling(evidence, options);
  const testRuns = Array.isArray(evidence?.testRuns) ? evidence.testRuns : [];
  const inventoryTests = (Array.isArray(evidence?.targetedInventory?.entries) ? evidence.targetedInventory.entries : [])
    .filter((entry) => testRuns.some((run) => run?.path === entry?.path && run.status === "passed" && run.commit === (entry.resultCommit ?? commit))).length;
  const rules = prRules(worktree ?? null);
  let base = options.scopeBase;
  if (worktree && !base) {
    try { base = proofCorpusBase(worktree); } catch { /* Scope problems above cover an unavailable base. */ }
  }
  const kinds = validationKinds(worktree, base);
  const changedTests = base ? changedTestLanes(worktree, base) : null;
  const retired = retiredDeletionPaths(files, worktree);
  const specs = (Array.isArray(evidence?.targetedInventory?.entries) ? evidence.targetedInventory.entries : [])
    .filter(entry => entry?.kind === "e2e" && !retired.has(entry.path)).map(entry => entry.path);
  let nativeDesktopSpecs;
  const readNativeDesktop = (wt, head) => nativeDesktopSpecs ??= nativeDesktopSpecRuns(wt, head);
  return [
    ...ruling.problems,
    ...(ruling.id && inventoryTests === 0 ? [`targeted-tests ruling ${ruling.id} needs at least one targeted inventory test that passed on the published commit`] : []),
    ...evidenceProblems(evidence, files.map(file => file.path), commit, worktree, ruling.id, kinds, readNativeDesktop),
    ...selectionProblems(evidence, files, options.requiredTests ?? [], commit, rules, ruling.id, worktree, retired, kinds, changedTests),
    ...targetedEvidenceProblems(evidence, commit, worktree, receiptDir, ruling.id,
      mustRunTests(options.requiredTests ?? [], files), [rules.graphSelector].filter(Boolean), retired, changedTests, readNativeDesktop),
    ...tierEvidenceProblems(evidence?.e2eCapability, specs),
    ...sourceProblems,
    ...scopeProblems,
    ...candidateProblem,
    ...testIntegrityProblems(evidence, files.filter(({ path }) => !desktopProofLeftByRuling(evidence, rules.desktopSpecs, ruling.id, path)),
      readSource, commit, receiptDir, readCandidates, worktree),
    ...capabilityProbeProblems(evidence, worktree, commit, probeCapability, currentCommit),
  ];
}

/** Read source-aware facts when the caller owns the checkout and comparison base. */
function validationKinds(worktree, base) {
  if (!worktree || !base) return null;
  try { return validationDiff(worktree, base).byPath; } catch { return null; }
}

/**
 * Whether a row is at the published `commit`, or is a not-run row at the commit of an E2E capability probe
 * that binds to `commit`'s Git tree from the host that ran the lanes (that commit may be absent here).
 */
function probeBoundRow(evidence, commit, worktree) {
  const capability = evidence?.e2eCapability;
  const probed = capability && capability.probedCommit !== commit ? boundProbeCommit(capability, commit, treeOf(worktree, commit)) : null;
  return (run) => run?.commit === commit || (probed !== null && run?.status === "not-run" && run.commit === probed);
}

/** The Git tree of `commit` in `worktree`, or null when either cannot be read. */
function treeOf(worktree, commit) {
  if (!worktree) return null;
  try { return git(worktree, ["rev-parse", "--verify", `${commit}^{tree}`]); } catch { return null; }
}

function git(worktree, args) {
  return execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", maxBuffer: MAX_BUFFER }).trim();
}

function gh(args) {
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: MAX_BUFFER }).trim();
}

/**
 * Test selection over the whole branch diff (vibe-pr-evidence.json
 * `testSelection` and `testRuns`). Each changed source file needs an import
 * selection that returned tests (a graph test lookup), or the repo's related-test
 * selection when the graph found none or does not index the file, plus an e2e
 * by-reference selection, since import selection never reaches specs that
 * drive the app. Every selected test, every required test of the diff rules and
 * every spec the branch edits needs a passing run on the published commit;
 * skipped CI is not a run. A required test with `flagStates` needs a passing
 * run for each state, recorded with `flag`. Under a recorded targeted-tests
 * ruling (`rulingId`), a selected test that is neither required nor edited by
 * the branch may instead have a `not-run` row naming the ruling. A `worktree`
 * lets a spec left to CI bind by the head's Git tree to a probe from the host that ran it.
 */
export function selectionProblems(runsFile, files, requiredTests, commit, rules = GENERIC_PR_RULES, rulingId = null, worktree = null,
  retiredDeletions = retiredDeletionPaths(files, worktree), kinds, changedTests) {
  const graphSelector = rules.graphSelector ?? GRAPH_SELECTOR;
  const graphSelectors = [...new Set([graphSelector, GRAPH_CHANGE_SELECTOR])];
  const { entries: selection, problems: shapeProblems } = readTestSelection(runsFile, [graphSelector]);
  const listed = (entry) => Array.isArray(entry?.tests) && entry.tests.every((test) => typeof test === "string");
  const problems = [...shapeProblems];
  const of = (file, selector) => selection.filter((entry) => entry?.file === file && entry.selector === selector && listed(entry));
  const runs = Array.isArray(runsFile?.testRuns) ? runsFile.testRuns : [];
  const laneSelections = runsFile?.qaImpactRequest?.laneSelections?.files ?? runsFile?.qaImpactRequest?.laneSelections ?? {};
  const coveredByWholeLane = (file) => Array.isArray(laneSelections?.[file]) && laneSelections[file].some((selected) =>
    runs.some((run) => passedOrMainPreexisting(run) && run.commit === commit && (run.lane === selected || run.command === selected)));
  const live = files.filter((file) => file.status !== "D");
  for (const file of live.filter((entry) => SOURCE.test(entry.path) && !isTestFile(entry.path) &&
    kinds?.get(entry.path) !== ValidationChange.Play).map((entry) => entry.path)) {
    if (!coveredByWholeLane(file)
      && !graphSelectors.some((selector) => of(file, selector).some((entry) => entry.tests.length > 0)) && of(file, "related").length === 0) {
      problems.push(`${file}: no import selection; no graph test lookup (${graphSelector}) returned tests for it, so record the repo's related-test selection`);
    }
    if (of(file, "e2e-reference").length === 0) {
      problems.push(`${file}: no e2e by-reference selection (routes, request fields, test IDs, accessible names, channels and flag keys it touches)`);
    }
  }
  const mustRun = mustRunTests(requiredTests, files);
  const selected = new Set([
    ...(changedTests ? changedTests.map(item => item.name)
      : selection.filter((entry) => [...TEST_SELECTORS, graphSelector].includes(entry?.selector) && listed(entry)).flatMap((entry) => entry.tests)),
    ...mustRun,
  ]);
  const inventoryEntries = Array.isArray(runsFile?.targetedInventory?.entries) ? runsFile.targetedInventory.entries : [];
  const target = (test) => inventoryEntries.find((entry) => entry?.path === test);
  const unavailable = new Set(Array.isArray(runsFile?.e2eCapability?.unavailableSpecs) ? runsFile.e2eCapability.unavailableSpecs : []);
  const acceptedCommit = (test) => target(test)?.resultCommit ?? commit;
  const carried = (test) => !commit || acceptedCommit(test) === commit
    || (target(test)?.carriedTo === commit && typeof target(test)?.carryReason === "string" && target(test).carryReason.length > 0);
  const passed = (test, flag) => carried(test) && runs.some((entry) => entry?.path === test && passedOrMainPreexisting(entry) && (!acceptedCommit(test) || entry.commit === acceptedCommit(test))
    && (flag === undefined || entry.flag === flag) && (!isE2ePath(test) || (!unavailable.has(test)
      && entry.command === target(test)?.command && Array.isArray(entry.cases)
      && target(test)?.cases?.every((name) => entry.cases.includes(name)))));
  const ruled = (test) => ruledByRuling(runs, test, rulingId, commit, mustRun);
  for (const test of [...selected].sort()) {
    if (retiredDeletions.has(test)) continue;
    if (!passed(test) && !e2eCarriedForCi(runsFile, selection, test, commit, rules, worktree) && !ruled(test)) {
      problems.push(`${test}: selected but no passing or carried run for ${commit ?? "the published commit"} in testRuns`);
    }
  }
  for (const entry of requiredTests.filter((item) => !retiredDeletions.has(item.path) && Array.isArray(item.flagStates))) {
    for (const flag of entry.flagStates.filter((state) => !passed(entry.path, state))) {
      problems.push(`${entry.path}: no passing run with the flag ${flag} for ${commit ?? "the published commit"} (testRuns entry with flag: "${flag}")`);
    }
  }
  return problems;
}

/**
 * A changed E2E spec may remain not run locally only with a per-spec record,
 * exact selected HEAD, a proved per-spec execution limitation and named CI.
 * Desktop additionally needs the matching not-run lane from the lane report. Without the provider's
 * E2E CI owners (`rules.e2eOwners`) no spec is left for CI.
 */
function e2eCarriedForCi(evidence, selection, spec, commit, rules, worktree = null) {
  if (!rules?.e2eOwners || !commit || !isE2ePath(spec) || !TEST_SPEC_PATTERN.test(spec)) return false;
  const capability = evidence?.e2eCapability;
  if (!capability || !Array.isArray(capability.unavailableSpecs) || !capability.unavailableSpecs.includes(spec)) return false;
  // A probe from the host that ran the lanes binds by the head's Git tree; its not-run rows may then name the probe's commit.
  const headTree = capability.probedCommit === commit ? null : treeOf(worktree, commit);
  const limitation = specExecutionLimitation(capability, spec, commit, undefined, headTree);
  if (!limitation) return false;
  const atSource = probeBoundRow(evidence, commit, worktree);
  if (!selection.some((entry) => entry.selector === "e2e-reference" && Array.isArray(entry.tests) && entry.tests.includes(spec))) return false;
  const desktop = Boolean(rules.desktopSpecs) && spec.startsWith(rules.desktopSpecs);
  const reason = desktop ? NOT_RUN_NO_DESKTOP_HARNESS : NOT_RUN_NO_IDENTITY;
  const ciOwner = desktop ? rules.e2eOwners.desktop : rules.e2eOwners.web;
  const laneReport = evidence?.targetedInventory?.laneReport;
  if (!Array.isArray(capability.ciCoverage) || !capability.ciCoverage.includes(ciOwner)
    || laneReportShapeProblems(laneReport).length !== 0
    || laneReport?.source?.kind !== "github-workflow" && laneReportLabel(laneReport) !== rules.laneReport) return false;
  const runs = Array.isArray(evidence.testRuns) ? evidence.testRuns : [];
  const own = runs.some((run) => run?.path === spec && run.status === "not-run" && atSource(run)
    && run.reason === reason && run.ciOwner === ciOwner && run.selectionSource === "e2e-reference"
    && run.laneReportSource === laneReportLabel(evidence?.targetedInventory?.laneReport) && (limitation.tier === null
      ? run.selectedTier === undefined || run.selectedTier === null
      : run.selectedTier === limitation.tier && (limitation.kind === "displayless"
        ? run.displaylessLimitation === limitation.displaylessLimitation && run.missingPrerequisites === undefined
        : Array.isArray(run.missingPrerequisites) && run.missingPrerequisites.length === limitation.missingPrerequisites.length
          && limitation.missingPrerequisites.every((key) => run.missingPrerequisites.includes(key)))));
  if (!own || !desktop) return own;
  const matches = evidence.targetedInventory.laneReport.matches;
  const lane = Array.isArray(matches) ? matches.find((entry) => entry?.name === "desktop-e2e" && isDesktopE2eLane(entry.command ?? "")) : null;
  return Boolean(lane) && runs.some((run) => run?.lane === lane.name && run.command === lane.command
    && run.status === "not-run" && atSource(run) && run.reason === reason);
}

/**
 * A PR is gated on a read-only inventory of its final committed diff. Every
 * inventory row names exact cases and a command, and has a passing result at
 * that SHA unless the E2E capability record explicitly leaves it to CI. Under a
 * recorded targeted-tests ruling (`rulingId`), a matching lane or a selected
 * test outside the inventory may instead have a `not-run` row naming the ruling;
 * a diff-rule required test or a spec the branch edits (`mustRun`) is never
 * left this way.
 */
export function targetedEvidenceProblems(runsFile, commit, worktree, receiptDir, rulingId = null, mustRun = new Set(), extraSelectors = [], retiredDeletions = new Set(), changedTests = null,
  readNativeDesktop = nativeDesktopSpecRuns) {
  const inventory = runsFile?.targetedInventory;
  if (!inventory || typeof inventory !== "object") return ["targeted inventory of the final committed diff is missing"];
  const { entries: selection } = readTestSelection(runsFile, extraSelectors);
  const problems = [...prEvidenceShapeProblems(runsFile,
    receiptDir ?? (worktree ? git(worktree, ["rev-parse", "--absolute-git-dir"]) : undefined),
    worktree ? file => proofSourceAt(worktree, file) : undefined, extraSelectors)];
  const runs = Array.isArray(runsFile?.testRuns) ? runsFile.testRuns : [];
  const laneRuns = runs.filter((run) => run?.lane);
  const atHead = probeBoundRow(runsFile, commit, worktree);
  const older = Boolean(commit) && (inventory.commit !== commit || laneRuns.some((run) => run?.commit && !atHead(run) && !leftByRuling(run, rulingId)));
  const recomputed = older || runsFile?.treeEquivalentCarry !== undefined ? recomputedImpact(runsFile, worktree, commit) : null;
  if (recomputed?.problem) problems.push(recomputed.problem);
  problems.push(...(recomputed?.carryProblems ?? []));
  const impactKey = recomputed?.impact?.laneKey;
  if (inventory.actor !== "read-only") problems.push("targeted inventory must come from a read-only subagent");
  if (inventory.source !== "final-committed-diff" && !(inventory.source === "working-tree" && validSourceIdentity(runsFile?.source) && inventory.commit === runsFile.source.head)) problems.push("targeted inventory must read the final committed diff, not the plan");
  if (impactKey && inventory.impactKey !== impactKey) {
    problems.push("targeted inventory does not name recomputed qa-impact.mjs changed-file scope");
  }
  problems.push(...repositoryLaneReportProblems(inventory.laneReport, worktree, commit));
  const laneMatches = Array.isArray(inventory.laneReport?.matches) ? inventory.laneReport.matches : [];
  const { specs: desktopSpecs, covered } = changedTests ? { specs: [], covered: new Set() }
    : targetedNativeDesktopCoverage(runsFile, worktree, commit, rulingId, readNativeDesktop, retiredDeletions);
  const targetedDesktopPassed = desktopSpecs.length > 0 && desktopSpecs.every(spec => covered.has(spec));
  for (const lane of changedTests ? [] : laneMatches) {
    if (!lane?.name || !lane?.command) problems.push("each matching post-merge lane needs its repository name and exact command");
    else if (!(lane.mentionOnly === true && hasEvidenceText(lane.notRunReason))
      && !(targetedDesktopPassed && lane.name === "desktop-e2e" && isDesktopE2eLane(lane.command))
      && !runs.some((run) => run?.lane === lane.name && run.command === lane.command && leftByRuling(run, rulingId))
      && !runs.some((run) => run?.lane === lane.name && run.command === lane.command
        && (!impactKey || atHead(run) || run.laneKey === impactKey || recomputed?.allowedRuns?.some(record => isDeepStrictEqual(record, run)))
        && (atHead(run) || verifiedLaneCarry(run, commit, worktree, recomputed))
        && (passedOrMainPreexisting(run) || desktopLeftForCi(run) || acceptsEngineeringLimitation(run, runsFile, worktree)))) {
      problems.push(`lane ${lane.name}: no passing run of its lane command for changed-file scope ${impactKey ?? "missing"}; a hand-picked subset is not the lane (#9238). A lane can count a verified comparison with captured main; only a dated human targeted-tests ruling leaves it not run`);
    }
  }
  if (!Array.isArray(inventory.entries) || (inventory.entries.length === 0 && !inventory.noTestsReason)) {
    problems.push("targeted inventory needs exact entries or a no-tests reason");
  }
  const changedNames = changedTests && new Set(changedTests.map(test => test.name));
  const entries = (Array.isArray(inventory.entries) ? inventory.entries : []).filter(entry =>
    !changedNames || changedNames.has(entry?.path) || mustRun.has(entry?.path));
  for (const test of changedTests ?? []) {
    if (!entries.some(entry => entry?.path === test.name && entry.command === test.command)) {
      problems.push(`${test.name}: targeted inventory needs the changed test's CI command: ${test.command}`);
    }
  }
  if (runsFile?.e2eCapability?.unavailableSpecs !== undefined && !Array.isArray(runsFile.e2eCapability.unavailableSpecs)) {
    problems.push("e2eCapability.unavailableSpecs must be an array");
  }
  const unavailable = new Set(Array.isArray(runsFile?.e2eCapability?.unavailableSpecs) ? runsFile.e2eCapability.unavailableSpecs : []);
  for (const entry of entries) {
    if (retiredDeletions.has(entry?.path)) continue;
    if (!entry?.kind || !entry?.path || !entry?.command || !Array.isArray(entry?.cases) || entry.cases.length === 0) {
      problems.push(`targeted inventory entry for ${entry?.path ?? "unknown path"} needs kind, path, cases and exact command`);
      continue;
    }
    if (entry.kind === "e2e" && unavailable.has(entry.path)) {
      if (!e2eCarriedForCi(runsFile, selection, entry.path, commit, prRules(worktree), worktree)) {
        problems.push(`${entry.path}: unavailable E2E needs an exact not-run spec record and authoritative CI owner`);
      }
      continue;
    }
    const resultCommit = entry.resultCommit ?? commit;
    if (resultCommit !== commit) {
      if (entry.carriedTo !== commit || !entry.carryReason) problems.push(`${entry.path}: an earlier result needs the final SHA and a carry reason`);
      if (!Array.isArray(entry.coveredFiles) || entry.coveredFiles.length === 0) {
        problems.push(`${entry.path}: a carried result needs covered file hashes`);
      }
      for (const covered of Array.isArray(entry.coveredFiles) ? entry.coveredFiles : []) {
        const current = finalFileHash(inventory, worktree, covered?.path);
        if (!covered?.path || !/^[a-f0-9]{64}$/i.test(covered?.sha256 ?? "")) problems.push(`${entry.path}: carried file hash is invalid`);
        else if (current !== covered.sha256) problems.push(`${covered.path}: covered file hash changed before ${commit}`);
      }
    }
    const passed = matchingTargetedRun(runs, entry, resultCommit);
    if (!passed) problems.push(`${entry.path}: no passing targeted run with its exact cases and command on ${resultCommit}`);
  }
  const selected = new Set(changedTests ? changedTests.map(item => item.name)
    : selection.flatMap((entry) => Array.isArray(entry.tests) ? entry.tests : []));
  const inventoried = new Set(entries.map((entry) => entry?.path));
  const ruled = (test) => ruledByRuling(runs, test, rulingId, commit, mustRun);
  for (const test of [...selected].filter(Boolean).filter((test) => !retiredDeletions.has(test) && !inventoried.has(test) && !ruled(test))) {
    problems.push(`${test}: selected test is absent from the targeted inventory`);
  }
  if (!Array.isArray(runsFile?.rerunCycles)) problems.push("rerunCycles must record isolated reruns, or [] when none failed");
  for (const cycle of Array.isArray(runsFile?.rerunCycles) ? runsFile.rerunCycles : []) {
    if (![cycle?.failed, cycle?.newlyReached, cycle?.rerun].every(Array.isArray)) {
      problems.push("each rerun cycle needs failed, newlyReached and rerun arrays");
      continue;
    }
    const failed = new Set(cycle.failed);
    const allowed = new Set([...cycle.failed, ...cycle.newlyReached]);
    const rerun = new Set(cycle.rerun);
    if (!cycle?.fromCommit || !cycle?.toCommit || failed.size === 0) problems.push("each rerun cycle needs its source SHA, fixed SHA and failed cases");
    if (rerun.size !== allowed.size || [...rerun].some((item) => !allowed.has(item))) problems.push("a rerun cycle may contain only its failed cases and targets newly reached by the fix");
  }
  return problems;
}

/**
 * A change to a check, a CI script or a workflow is reproduced in the shape of
 * the CI job that runs it. #9230 added a gate inside a batch-only job that
 * checks out at depth 1 with no base ref; it passed in a full local clone and
 * turned every post-merge batch red. `ciCheckRepros` lists, per job,
 * `{ job, tier, checkout, command, status, commit }` from `ci-job-shape.mjs`
 * and a run in that shape, or is [] with `noCiCheckReason`.
 */
export function ciCheckProblems(runsFile, changed, commit) {
  if (!changed.some(file => CI_CHECK_PATH.test(file) && validationChange(file) !== ValidationChange.Test)) return [];
  const repros = runsFile?.ciCheckRepros;
  if (!Array.isArray(repros)) return ["the diff changes a check or CI script: record ciCheckRepros from ci-job-shape.mjs (each job's tier, checkout and a passing run in that shape), or [] with noCiCheckReason"];
  if (repros.length === 0) return hasEvidenceText(runsFile.noCiCheckReason) ? [] : ["ciCheckRepros is empty without a noCiCheckReason"];
  return repros.flatMap((repro) => {
    if (!hasEvidenceText(repro?.job) || !hasEvidenceText(repro?.tier) || !hasEvidenceText(repro?.checkout) || !hasEvidenceText(repro?.command)) return [`ciCheckRepros entry ${repro?.job ?? "unknown"} needs job, tier, checkout and command`];
    return repro.status === "passed" && repro.commit === commit ? [] : [`${repro.job}: no passing run in its CI checkout shape on ${commit}`];
  });
}

/**
 * The Desktop Electron lane cannot run on a machine without the displayless
 * Linux harness, and vibe never launches Electron natively; there
 * `pre-pr-lanes.mjs check` records it `not-run`, and the facts carry that
 * record. The e2e gate (e2e-gate-check.mjs) still owes the lane until it runs
 * in cloud validation or on the heavy host.
 */
function desktopLeftForCi(run) {
  return run?.status === "not-run" && isDesktopE2eLane(run.command ?? "") && hasEvidenceText(run.reason);
}

function acceptsEngineeringLimitation(run, evidence, worktree) {
  return Boolean(worktree && run?.engineeringCredential &&
    verifiedCredentialLimitation(run, evidence.source, readRecords(worktree), worktree));
}

/** Main-preexisting results need matching failure evidence in the verifier record. */
export function knownMainFailureProblems(runsFile) {
  return [...(runsFile?.runs ?? []), ...(runsFile?.testRuns ?? [])]
    .filter(run => run?.status === "main-preexisting" && !isMainPreexisting(run))
    .map(run => `${run.path ?? run.lane ?? run.command}: record matching branch and main failure IDs and assertions`);
}

function finalFileHash(inventory, worktree, file) {
  if (!file) return undefined;
  if (worktree) {
    try { return createHash("sha256").update(readFileSync(path.join(worktree, file))).digest("hex"); }
    catch { return undefined; }
  }
  return inventory.fileHashes?.[file];
}

/**
 * The one session diff base for proof candidates, shared by inventory and the PR comment: the recorded
 * main-sync main, or the merge-base when main was merged again after that record, else the merge-base with the comparison branch. Inventory passes its verified remote
 * comparison; other callers use the configured `vibe.baseRef` or the clone's recorded remote default.
 */
export function proofCorpusBase(worktree, comparisonOperand = () => localComparisonOperand(worktree)) {
  const record = readSessionRecord(worktree);
  const synced = record?.status === "active" && record?.operator ? readMainSyncProvenance(worktree) : undefined;
  return synced?.mainSha ? latestMergedMain(worktree, synced.mainSha) : git(worktree, ["merge-base", "HEAD", comparisonOperand()]);
}

/** The newer main this branch holds when it was merged again, for example with plain git, after `recorded`; else `recorded`. */
export function latestMergedMain(worktree, recorded) {
  try {
    const merged = git(worktree, ["merge-base", "HEAD", localComparisonOperand(worktree)]);
    git(worktree, ["merge-base", "--is-ancestor", recorded, merged]);
    return merged;
  } catch { return recorded; }
}

function localComparisonOperand(worktree) {
  return comparisonRef((...args) => git(worktree, args));
}

/** The PR evidence rules (`data.recipes.prEvidence`) of the provider `binding` binds, or GENERIC_PR_RULES. */
export function prRulesFor(binding) {
  const data = providerDataOr(binding, "recipes", "prEvidence", null);
  return data ? Object.freeze({ ...GENERIC_PR_RULES, ...data }) : GENERIC_PR_RULES;
}

/** prRulesFor the session at `worktree`. */
export function prRules(worktree) {
  return prRulesFor(sessionBinding(worktree));
}

/** The tests no ruling may leave not run: the diff rules' required tests and every spec the branch edits. */
/** Only whole-file retirements corroborated by the current diff can waive a selected run. */
function retiredDeletionPaths(files, worktree) {
  if (!worktree || !files.some(file => file.status === "D")) return new Set();
  const retired = wholeRetiredTestPaths(readRetiredTests(worktree));
  return new Set(files.filter(file => file.status === "D" && retired.has(file.path)).map(file => file.path));
}

function mustRunTests(requiredTests, files) {
  return new Set([...requiredTests.map((entry) => entry.path),
    ...files.filter((file) => file.status !== "D" && TEST_SPEC_PATTERN.test(file.path)).map((file) => file.path)]);
}

/** Whether a verified ruling leaves `test` not run: never a `mustRun` test, and only on a row naming the ruling. */
function ruledByRuling(runs, test, rulingId, commit, mustRun) {
  return !mustRun.has(test) && runs.some((run) => run?.path === test && leftByRuling(run, rulingId, commit));
}

/** The session's own branch names: the local branch and the origin branch it is set to push to, when that name differs. */
export function ownBranches(worktree, branch) {
  return new Set([branch, upstreamBranchName(worktree, branch)].filter(Boolean));
}
