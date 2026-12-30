#!/usr/bin/env node
import { fleetSlotFor } from "../../../lib/vibe/scripts/fleet-slot-classifier.mjs";
// Before a pull request opens, every test lane the repository's lane report
// names for the diff has a passing run recorded for that changed-file scope (operator
// ruling, 2026-10-22). The repository's own rule said so and was skipped:
// main broke four times in one day in suites PR CI does not run.
//
// Usage:
//   pre-pr-lanes.mjs select-tests --worktree <path> [--base <ref>] [--test-importers <JSON map from changed paths to tests>]
//   pre-pr-lanes.mjs run    [--background] --worktree <path> --head <sha> --command "<lane command>" (--report <initial lane report> | --impact <qa-impact JSON>) [--main-worktree <checkout of captured main> --main-sha <sha>]
//   pre-pr-lanes.mjs queue  --worktree <path> --head <sha> --report <initial lane report> --fleet-where remote --fleet-orch <program> --fleet-owner <owner>
//   pre-pr-lanes.mjs witness --worktree <path> --head <sha> --command "<lane command>" [--targeted-specs '<JSON list>'] [--env KEY]... [--outcomes <file the run writes>]
//   pre-pr-lanes.mjs native-import --worktree <path> --head <sha> --receipt <native JSON file>
//   pre-pr-lanes.mjs record [--source <external source JSON; required for uncommitted inputs>] --worktree <path> --head <sha the run tested> --command "<lane command>" --result pass|fail [--witness <witness JSON> [--env KEY=VALUE]...] (--report <initial lane report> | --impact <qa-impact JSON>) [--targeted-specs '<JSON list>' --graph-query '<exact tool arguments JSON>' --graph-session <native thread> --graph-turn <completed turn>]
//   pre-pr-lanes.mjs record --result main-preexisting --main-sha <origin/main commit it also fails on> --failures <JSON {branch, main}: [{id, assertion}] each> --worktree <path> --head <sha> --command "<lane command>" (--report <initial lane report> | --impact <qa-impact JSON>)
//   pre-pr-lanes.mjs record --ran-on <host> --proof-commit <remote HEAD> --git-tree <remote Git tree> [--merged-main <fetched default SHA>] [--witness <remote witness JSON> --run-log <remote log>; required for a pass] --worktree <path> --head <clean local HEAD> --command "<lane command>" --result pass|fail (--report <initial lane report> | --impact <qa-impact JSON>)
//   pre-pr-lanes.mjs record --cloud-result <cloud-worker validation JSON> --run-log <the lane's retained output> --worktree <path> --head <clean local HEAD> --command "<exact lane recipe>" --result pass (--report <workflow lane report> | --impact <qa-impact JSON>)
//   pre-pr-lanes.mjs record --result env-skip --timed-out '<JSON list of test ids>' --outcomes <the run's Playwright JSON report or [{id, status}] JSON> --witness <witness JSON> [--env KEY=VALUE]... --worktree <path> --head <sha> --command "<lane command>" (--report <initial lane report> | --impact <qa-impact JSON>)
//   pre-pr-lanes.mjs list   --worktree <path> [--report <initial lane report> | --impact <qa-impact JSON>]
//   pre-pr-lanes.mjs check  --worktree <path> (--report <initial lane report> | --impact <qa-impact JSON>) [--skip <regex> --skip-ruling "<who, when, where>"]
//
// `list` prints lane-list.mjs's short Markdown list of HEAD's lanes for a final report. It runs no lane, records nothing
// and always exits 0; with neither input it reads the lane report the bound provider names.
//
// The report's lane commands are its 4-space-indented lines that start with a
// package runner (pnpm, npm, npx, yarn, node), after any `KEY='value'`
// assignments the lane's CI step binds; a trailing ` (<detail>)` is not part of
// the command. A JSON report with a github-workflow source binds the exact
// job/matrix recipes to the declared workflow at HEAD. These recipes identify
// CI jobs and are recorded after execution by their owning CI/harness, or replayed on the
// heavy host with `run --fleet-where remote` (workflow-lane-replay.mjs: the job's steps with its
// Node, `CI`, Python and env, none of the agent's variables) and recorded by that run.
// A text report that says nothing changed needs no lane. `check`
// prints `MISSING-LANE <command>` for each lane with no passing record for that scope
// and exits 1; a report it cannot read exits 2. After automated QA, `--impact`
// narrows the check to only lanes qa-impact.mjs selected. A None result needs
// no local lane merely because another commit exists. Records live in the session's
// git dir (`vibe-lane-results.json`). Changes nothing else.
//
// `check --reuse-cache [--base <sha>] [--config <text>]...` (off by default)
// also accepts a lane with no passing record for the scope when an
// earlier FRESH pass has the same cache key (lane-cache.mjs: command, tree,
// base, config and changed-file scope). It records the lane `cached` and prints
// `CACHED-LANE <command> (reused from <sha>: not a fresh run)`; a cached record
// is never a `pass`, and without the flag it counts as missing.
//
// `check --reuse-unaffected <qa-impact request JSON>` (the writer's required check after a commit on reviewed and laned
// evidence, with the last fresh boundary as `lastQa.boundary`; without the flag nothing is reused) also
// accepts a lane with no passing record for the scope when an earlier FRESH pass recorded at
// the request's `lastQa.boundary` commit (committed inputs only) is untouched by what changed
// since: qa-impact.mjs is recomputed in this worktree, and a lane counts as untouched when
// the outcome is None, or when every changed file names its lanes in `laneSelections` and
// this lane is not among them. A changed file with no lane entry, or a lane that is not
// named, is never reused. It records the lane `cached` and prints `CACHED-LANE <command>
// (reused from <sha>: ...; not a fresh run)`; a cached record is never a `pass`. It also prints `REVIEW-ROLES <roles>`:
// the reviewer roles the same delta affects (review-impact.mjs reviewRolePlan), every role when it cannot be computed.
//
// Every lane the report names is required, e2e lanes included: a pull request
// once merged with two Desktop E2E reds because this check skipped e2e lanes
// by default and could not read a lane line that starts with the step's
// variables. `--skip` drops lanes only with a recorded operator ruling
// (deadline mode), printing `SKIPPED-LANE <command> (<ruling>)` for each.
//
// A machine without the staging e2e identities (the e2e sign-in password in
// neither the environment nor the app's env file) cannot run the local web
// e2e lane: its teardown reaps as those identities and returns 401. There
// `check` does not run or require that lane; it records it `not-run` for the selected scope,
// prints `NOT-RUN-LANE <command> (...)` and relies on the containerized or CI
// run instead of stopping (operator ruling, 2026-10-28).
//
// The Desktop Electron e2e lane runs only under the displayless Linux harness
// (dbus, keyring and Xvfb); vibe never launches Electron natively, and the
// repo's container tier has no display server. On any other machine `check`
// records it `not-run` the same way (`NOT-RUN-LANE`). That record satisfies
// nothing before the pull request: the lane runs in cloud validation or on the
// heavy host (e2e-requirement.mjs). A passing run recorded from a remote runner
// counts.
//
// A selected lane that fails on the branch source and on captured main is
// not the session's to fix (the handoff's rule for failures already on main).
// A captured-main rerun supplies the other side of the evidence. The record
// command checks both lists of failure ids and assertions before `check` can
// print `MAIN-PREEXISTING-LANE`. Keep its matching evidence in the session.
//
// A diff that changes a Storybook story whose package has no typecheck script
// also selects the story-typecheck.mjs lane: the repository's lane
// report names none, and PR #9732 shipped a type error in such a story.
//
// `run` runs a lane in the worktree and records its result; `record` takes a
// result run elsewhere. Both refuse unless the worktree's HEAD is `--head`
// and record HEAD, diffSha256 and treeSha256 (tested-head.mjs). `run` fails
// if HEAD or uncommitted inputs move. `check` refuses evidence for other content.
// `record --ran-on` takes a lane run on another host against a proof commit
// this clone may never receive: it needs a clean worktree whose
// HEAD's Git tree is `--git-tree`, records this HEAD's source, and adds
// `ranOn: { host, proofCommit, gitTree, command }`. With `--merged-main`, both record and check
// instead require the clean merge tree of the exact PR head and fetched default commit.
// Lane runs are coordinator background jobs, never a worker turn's foreground: `run --background` starts the
// run detached (log under <gitdir>/vibe-lane-runs/) and returns; the run records its own result. While it runs its
// record is `running`; a run whose process died first is reported `INTERRUPTED-LANE` and counts as neither a pass nor a
// failure, as does one killed by a signal. A fleet heavy slot that refuses before the command starts (lane-outcomes.mjs
// FLEET_REFUSALS) prints `REFUSED-LANE`, records nothing and exits with the slot's code. On a machine whose fleet config
// bars heavy work (LOCAL_HEAVY_BARRED=1, read as fleet.sh reads it) `run` refuses every local lane with exit 78,
// as `witness` does; it takes no fleet option.
// `record --result env-skip` is an environmental skip: it names the exact timed-out test ids, and the run's outcomes
// must show every other test passed, or it is refused. It needs a `witness` run whose own `--outcomes` file that is; `check` then prints `ENV-SKIPPED-LANE` for it.
// `record --cloud-result` instead verifies cloud-worker's host, GitHub repository,
// exact commit and passing recipe against clean HEAD, then records that complete provenance.
//
// A plain `record --result pass` needs `--witness`: `witness` runs the lane command in the
// worktree and keeps its log, the HEAD and tree it ran at, the command, its exit code and the
// values of each `--env KEY` it was given, in the session's git dir (`vibe-lane-witnesses/`). The
// record declares that environment with `--env KEY=VALUE` and is refused unless its head, tree,
// command and environment match the witness; `check` re-reads the witness and its log and reports
// `WITNESS-MISMATCH-LANE` for a record that no longer matches, which then counts as missing. A
// A remote slot pass carries the runner's `--witness` plus its copied `--run-log`. A cloud pass
// uses the cloud result with the retained lane stream or the completed validation receipt in this worktree's Git
// directory. Both routes bind the proof HEAD, Git tree, command and lane environment.
//
// Lane records belong to the session's writer. A launched reviewer or verifier
// (agent-models.mjs LAUNCHED_AGENT_ENV), or a process that cannot write the session's git dir
// (a read-only reviewer sandbox), is refused `run`, `witness` and `record` with a message naming
// the writer; its `check` writes nothing and prints `RECORDS-LEFT-TO-WRITER`.

import { readSessionRecord } from "../../../lib/vibe/scripts/session-record.mjs";
import { originatingStackTicket } from "../../../lib/vibe/scripts/e2e-lock.mjs";
import { comparisonRef, fetchedDefaultBranch } from "../../../lib/vibe/scripts/fetched-default.mjs";
import { containerizedIntent } from "../../../lib/vibe/scripts/docker-disk-admission.mjs";
import { isIndirect, worktreeTargetedTests } from "./targeted-test-selection.mjs";
import { parseTargetedSpecs } from "./lane-targeted-command.mjs";
import { ownedCloudLaneReceipt } from "./lane-cloud-receipt.mjs";
import { readGitInventory } from "../../../lib/vibe/scripts/git-inventory.mjs";
import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";
import { spawnSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { credentialLimitation } from "./engineering-limitation.mjs";
import { fileURLToPath } from "node:url";
import { committedLaneDelta, qaImpactRequest, turboInputsOnly } from "../../handoff/scripts/qa-impact.mjs";
import { documentationOnlyMainMerge } from "../../../lib/vibe/scripts/main-merge-evidence.mjs";
import { repositoryLaneReportProblems } from "../../handoff/scripts/ci-job-shape.mjs";
import { pathWorkflowProblems, workflowsAt } from "../../handoff/scripts/pr-workflow-evidence.mjs";
import { containerizedE2eIdentityProblem } from "../../handoff/scripts/e2e-tier.mjs";
import { targetedTestsRuling } from "../../handoff/scripts/targeted-tests-ruling.mjs";
import { reviewRolePlan } from "../../handoff/scripts/review-impact.mjs";
import { CACHED_RESULT, cachedRecord, findReusable, laneKeyFor, Provenance } from "./lane-cache.mjs";
import { storyTypecheckLane } from "./story-typecheck.mjs";
import { laneWriteRefusal, readRecords, recordsFile, storeRecords, withRecordsLock, writeRecords } from "./lane-record-store.mjs";
export { laneWriteRefusal, readRecords };
import { compareLaneFailures, laneFailures, sharedMainFailures, verifiedMainFailureEvidence, witnessedLog } from "./pre-pr-lanes-failures.mjs";
export { sharedMainFailures, verifiedMainFailureEvidence } from "./pre-pr-lanes-failures.mjs";
import { carryLaneCommand, observedCarrySelection, repositoryCarrySelection } from "./pre-pr-lanes-selection.mjs";
import { E2E_SPEC, graphSelectorFor, observedGraphSelection, relativePath } from "./lane-graph.mjs";
import { E2eSurface, FULL_LANE, isDesktopE2eLane, isWebE2eLane, missingE2eSpecs, RUN_ELSEWHERE } from "./e2e-requirement.mjs";
import { commandOnPath, electronLaunchRisk, hasDisplaylessElectronHarness, hostPayloadLaunch, NOT_RUN_NO_DESKTOP_HARNESS } from "./displayless-electron.mjs";
import { declaredEnvironment, remoteRun, remoteRunLog, streamFleetLane, witnessedLaneRun, witnessProblem, witnessRun, witnessWorkflowRun } from "./lane-run-witness.mjs";
import { fullPackageLaneCommand, packageLaneNotice, prCiLanes } from "../../../lib/handoff/scripts/full-ci-check.mjs";
import { mergedMainProof, mergedMainRecordCheck } from "./merged-main-proof.mjs";
import { changedTestLanes, fileReaderTestLanes, quoteLaneArgument, testScriptOwner } from "../../../lib/handoff/scripts/changed-test-lanes.mjs";
import { nativeFleetRun, nativeLocalRun } from "./native-fleet-witness.mjs";
import { importNativeReceipt, nativeCiRecipe } from "../../../lib/handoff/scripts/native-lane-evidence.mjs";
export { witnessProblem };
import { environmentalSkipProblem, interruptedRuns, laneRunOutcome, readLaneOutcomes, rerunOf, retryRemoteAdmission, runningRecord, runRemoteLaneQueue, startLaneInBackground } from "./lane-outcomes.mjs";
import { laneList, renderLaneList } from "./lane-list.mjs";
import { writeRunLog } from "./run-log.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const { git } = await vibeCore("lib/vibe/scripts/session-record.mjs");
const { testedHead, testedSource, sourceIdentity, sameSource, withStableSource, committedSourceIdentity, committedFile } = await vibeCore("lib/vibe/scripts/tested-head.mjs");
const { providerDataOr, sessionBinding } = await vibeCore("lib/vibe/scripts/provider.mjs");
const { failScript } = await vibeCore("lib/vibe/scripts/provider.mjs");
const { evidenceFingerprint, readEvidence } = await vibeCore("lib/handoff/scripts/handoff-evidence.mjs");
const { githubRepository } = await vibeCore("lib/vibe/scripts/github-remote.mjs");
const { fleetHeavyPolicy, HEAVY_BAR_EXIT, HEAVY_BAR_MESSAGE } = await vibeCore("lib/codex-fleet-monitor/scripts/work-dir.mjs");
const FLEET_SCRIPT = fileURLToPath(new URL("../../fleet-orchestrator/scripts/fleet.sh", import.meta.url));

const LANE_LINE = /^ {4}((?:[A-Za-z_][A-Za-z0-9_]*=(?:'(?:[^']|'\\'')*'|\S+)\s+)*(?:pnpm|npm|npx|yarn|node)\s.*?)(?:\s+\(.*\))?\s*$/;
const NOTHING = /nothing to cover|No paths changed/i;
const DESKTOP = /\bdesktop\b/i;
const TARGETED_POLICY = [
  /An e2e lane \(`e2e`, `desktop-e2e`\) is the exception/i,
  /test[^\n]*changes/i,
  /plus every spec the PR adds or edits/i,
  /full lane runs after merge/i,
];
// The staging e2e identity the web e2e lane signs in with: an env key, set in the environment or the app's env file
// (the provider's `recipes.e2e`); a repository with no such recipe needs none.
export const stagingIdentity = (binding = sessionBinding()) => {
  const e2e = providerDataOr(binding, "recipes", "e2e", null);
  return e2e?.identityKey ? { key: e2e.identityKey, envFile: e2e.identityEnvFile ?? null } : null;
};
const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/;
export const NOT_RUN_NO_IDENTITY = "no staging e2e identities on this machine; the containerized or CI run covers it";
/** The lane commands a lane report names, or null when it names none and does not say nothing changed. */
export function reportLanes(report) {
  const all = [...new Set(report.split("\n").map(line => {
    const known = LANE_LINE.exec(line)?.[1];
    if (known) return known;
    const direct = /^ {4}(\S.*?)(?:\s+\(.*\))?\s*$/.exec(line)?.[1];
    return direct && containerizedIntent("sh", ["-c", direct]) ? direct : null;
  }).filter(Boolean))];
  if (all.length === 0) return NOTHING.test(report) ? [] : null;
  return all;
}

export { isDesktopE2eLane, isWebE2eLane, hasDisplaylessElectronHarness, NOT_RUN_NO_DESKTOP_HARNESS };

/** Known host blockers for the whole lanes offered by the new-PR question. No lane is started. */
export function prLaneLocalLimitation(lane, worktree) {
  if (lane.kind === "workflow") return "use the CI runner or remote workflow replay";
  if (fleetHeavyPolicy(process.env, undefined, worktree).barred) return "use a machine that can run heavy checks";
  if (!commandOnPath("pnpm")) return "pnpm is unavailable";
  if (!hasDisplaylessElectronHarness() && electronLaunchRisk(["sh", "-c", lane.command ?? ""], worktree)) {
    return "use a displayless Linux validation host with pre-pr-lanes.mjs run --fleet-where remote";
  }
  return null;
}

/** Whether this machine has the staging e2e identities the web e2e lane signs in and tears down as. */
export function hasStagingE2eIdentity(worktree, env = process.env, identity = stagingIdentity()) {
  if (!identity) {
    return true;
  }
  if (env[identity.key]?.trim()) {
    return true;
  }
  const file = identity.envFile ? path.join(worktree, identity.envFile) : null;
  if (!file || !existsSync(file)) {
    return false;
  }
  return readFileSync(file, "utf8").split("\n").some((line) => {
    const match = ENV_LINE.exec(line);
    return match?.[1] === identity.key && match[2].replace(/^(['"])(.*)\1$/, "$2").trim() !== "";
  });
}

/** Refuse the containerized lane before it starts when its login-shell identity is absent. */
export function lanePreflightProblem(command, env = process.env, recipe) {
  return /(?:^|\s)e2e\/run-containerized\.sh(?:\s|$)/.test(command)
    ? containerizedE2eIdentityProblem(env, recipe) : null;
}

/** The fleet slot process for a lane run, or null for the direct local path. */
export function fleetLaneInvocation(values, source, tree = values.worktree, ticket) {
  const any = ["fleet-where", "fleet-orch", "fleet-owner"].some((key) => values[key] !== undefined);
  const intent = containerizedIntent("sh", ["-c", values.command],tree);
  if (!any) {
    if (!intent) return null;
    const entry = fileURLToPath(new URL("./e2e-lock.mjs", import.meta.url));
    return { bin: process.execPath, args: [entry, "run", "--head", source.head, ...(ticket ? ["--ticket", ticket] : []), "--", "sh", "-c", values.command] };
  }
  if (!["local", "remote"].includes(values["fleet-where"]) || !path.isAbsolute(values["fleet-orch"] ?? "")
    || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(values["fleet-owner"] ?? "")) {
    throw new Error("fleet lane run needs --fleet-where local|remote, absolute --fleet-orch and --fleet-owner");
  }
  if (values["fleet-where"] === "remote" && source.diffSha256 !== NO_DIFF) {
    throw new Error("remote fleet lane needs a clean worktree so the target can prove the same HEAD");
  }
  if (values.recipe) {
    // The job's recipe, base64url JSON, goes to workflow-lane-replay.mjs in the vibe plugin installed on the heavy host.
    return { bin: "bash", args: [FLEET_SCRIPT, values["fleet-orch"], "remote", "slot", "heavy", values["fleet-owner"], tree,
      "--installed-plugin-script", "lib/vibe/scripts/workflow-lane-replay.mjs", source.head, Buffer.from(values.command.trim()).toString("base64url")],
    receipt: { where: "remote", owner: values["fleet-owner"], head: source.head, replay: "workflow-job" } };
  }
  const tier = fleetSlotFor({ worktree: tree, commands: [values.command], requiresHeavy: Boolean(intent) });
  const admission = intent ? [intent === "build" ? "--containerized-e2e-build" : "--compose-e2e"] : [];
  admission.push("--expected-head", source.head);
  if (tier === "medium" || values.changedTestLane || fullPackageLaneCommand(values.command.trim())) {
    const witnessNonce = randomUUID();
    return { bin: "bash", args: [FLEET_SCRIPT, values["fleet-orch"], values["fleet-where"], "slot", tier,
      values["fleet-owner"], tree, ...admission, ...(intent && ticket ? ["--stack-ticket", ticket] : []),
      "--installed-plugin-script", "skills/vibe/scripts/lane-run-witness.mjs", "slot-run", source.head, source.treeSha256,
      witnessNonce, Buffer.from(values.command.trim()).toString("base64url")], witnessNonce,
    receipt: { where: values["fleet-where"], owner: values["fleet-owner"], head: source.head } };
  }

  return { bin: "bash", args: [FLEET_SCRIPT, values["fleet-orch"], values["fleet-where"], "slot", tier,
    values["fleet-owner"], tree, ...admission, ...(intent && ticket ? ["--stack-ticket", ticket] : []), "sh", "-lc", values.command], receipt: { where: values["fleet-where"], owner: values["fleet-owner"], head: source.head } };
}

function sameSelection(record, selection) {
  return record.laneKey === selection.laneKey && (!selection.source || record.source?.treeSha256 === selection.source.treeSha256);
}

/** Lanes with no passing record for the selected changed-file scope; head is provenance only. */
export function missingLanes(lanes, records, selection) {
  return lanes.filter((lane) => !records.some((record) => record.command === lane && sameSelection(record, selection)
    && ((record.result === "pass" && record.targeted === undefined)
      || (record.result === "main-preexisting" && verifiedMainFailureEvidence(record))
      || (record.result === "unverified" && verifiedUnparsedMainComparison(record))
      || (record.result === "env-skip" && record.envSkip?.timedOut?.length > 0))));
}

/** The lanes left for CI on this machine: web e2e without the staging identities, Desktop e2e without the harness. */
export function notRunLanes(lanes, records, selection, { identity, harness, worktree }) {
  return lanes.flatMap((lane) => {
    if (!missingLanes([lane], records, selection).length) return [];
    if (records.some(record => record.command === lane && sameSelection(record, selection) && record.result === "fail")) return [];
    const limitation = credentialLimitation(worktree, selection.source?.head, lane);
    if (limitation) return [{ lane, reason: limitation.reason, engineeringCredential: limitation.credential }];
    if (!identity && isWebE2eLane(lane)) return [{ lane, reason: NOT_RUN_NO_IDENTITY }];
    if (!harness && isDesktopE2eLane(lane)) return [{ lane, reason: NOT_RUN_NO_DESKTOP_HARNESS }];
    return [];
  });
}

/** The lanes a cached result covers for the selection, with the head each was reused from; a new match is recorded and a cached record whose key no longer matches is replaced or dropped. */
function reuseCachedLanes(values, lanes, records, selected) {
  const covered = [];
  const written = [];
  const head = selected.source.head;
  const verified = records.filter((record) => !witnessProblem(record));
  for (const lane of missingLanes(lanes, records, selected)) {
    const key = laneKeyFor(values.worktree, { command: lane, base: values.base, config: values.config });
    const existing = records.find((record) => record.command === lane && sameSelection(record, selected) && record.result === CACHED_RESULT);
    const earlier = findReusable(verified, key);
    if (existing && key && existing.cacheKey === key && earlier) {
      covered.push({ lane, from: existing.reusedFrom.head });
    } else if (earlier) {
      written.push({ ...cachedRecord({ command: lane, head, key, source: earlier }), source: selected.source, laneKey: selected.laneKey });
      covered.push({ lane, from: earlier.head });
    }
  }
  const isCached = (record) => record.result === CACHED_RESULT && !record.unaffectedSince && lanes.includes(record.command) && sameSelection(record, selected);
  const stale = (record) => isCached(record) && !covered.some((item) => item.lane === record.command && item.from === record.reusedFrom?.head);
  if (written.length || records.some(stale)) {
    const kept = records.filter((record) => !stale(record));
    storeRecords(values, [...kept, ...written]);
  }
  return covered;
}

const LANE_REPORT_MS = 120_000;
const EVIDENCE_RESULT = { passed: "pass", failed: "fail" };
const NO_DIFF = createHash("sha256").digest("hex");
const COMMIT = /^[a-f0-9]{40}$/;

/** The lanes the changes since `request.lastQa.boundary` can touch, or null when that cannot be proven. */
export function lanesTouchedSince(request, impact) {
  if (impact.outcome === "None") return new Set();
  const map = request.laneSelections?.files ?? request.laneSelections;
  const touched = new Set();
  for (const file of impact.changedFiles ?? []) {
    const lanes = map?.[file];
    if (!Array.isArray(lanes) || lanes.length === 0) return null;
    for (const lane of lanes) touched.add(lane);
  }
  return touched;
}

/** Read the committed change set for workflow and lane evidence, including both names of a rename. */
function committedChangedFiles(worktree, base, head) {
  return git(worktree, ["diff", "--name-only", "--no-renames", "-z", base, head, "--"]).split("\0").filter(Boolean).sort();
}

/** Build a carry selection from the exact committed delta, owning lane report, and saved graph call. */
async function selectCarryRequest(values, request, base, head, lanes) {
  const files = committedChangedFiles(values.worktree, base, head);
  const repo = githubRepository(git(values.worktree, ["config", "--get", "remote.origin.url"]));
  if (!repo) throw new Error("graph lane selection needs the checkout's GitHub origin");
  const graphSelector = graphSelectorFor(values.worktree);
  if (!graphSelector) throw new Error(`the bound provider does not name a graph selector for ${files.join(", ")}`);
  const query = `${graphSelector}(${JSON.stringify({ repo, files })})`;
  const native = values["graph-session"] && values["graph-turn"];
  if ((!native && !values["graph-launcher-result"]) || (native && values["graph-launcher-result"])) {
    throw new Error(`missing ${query}; supply its completed --graph-session and --graph-turn, or --graph-launcher-result`);
  }
  let observed;
  try {
    observed = await observedCarrySelection({ ...values, graphSelector }, { base, changedFiles: files }, assertGraphScope);
  } catch (error) { throw new Error(`${query}: ${error.message}`); }
  const allFiles = [...new Set([...files, ...observed.tests, ...observed.e2e])].sort();
  const recipe = providerDataOr(sessionBinding(values.worktree), "recipes", "mainSync", null);
  const report = values.report && readFileSync(values.report, "utf8").trimStart();
  const laneReport = report?.startsWith("{") ? JSON.parse(report) : null;
  const workflowPath = laneReport?.source?.kind === "github-workflow" ? laneReport.source.path : null;
  const workflow = workflowPath
    ? { path: workflowPath, text: committedFile(values.worktree, head, workflowPath).toString("utf8") } : null;
  const perFile = repositoryCarrySelection(values.worktree, base, head, allFiles, { runner: recipe?.runner, workflow, reportLanes });
  const testSelection = files.flatMap(file => [
    { file, selector: "change-tests", tests: observed.tests },
    { file, selector: "e2e-reference", tests: observed.e2e },
  ]);
  const { evidence: _evidence, ...graphEvidence } = observed.graph;
  const selection = { base, head, complete: true, testSelection, graphEvidence };
  if (observed.graph.result.mode === "RUN_ALL") {
    const full = [...new Set([...lanes, ...Object.values(perFile).flat()])].filter(lane => isWebE2eLane(lane) || isDesktopE2eLane(lane));
    if (full.length) selection.supplementalLanes = full;
  }
  if (files.includes("turbo.json")) {
    const read = sha => {
      try { return committedFile(values.worktree, sha, "turbo.json").toString("utf8"); } catch { return null; }
    };
    const task = turboInputsOnly(read(base), read(head));
    if (task) {
      const candidates = [...new Set([...lanes, ...Object.values(perFile).flat()])];
      selection.turboTasks = { [task]: candidates.filter(lane => lane.split(/\s+/).some(word => word === task || word.endsWith(`:${task}`))) };
      selection.turboInputsGuard = candidates.filter(lane => /turbo[-:]inputs/.test(lane));
    }
  }
  return { ...request, committedSelection: selection, laneSelections: { files: perFile } };
}

/**
 * The lanes an earlier fresh pass covers because nothing since touched them, with the delta's impact (null when it
 * cannot be computed); new matches are recorded and cached records that no longer hold are dropped.
 */
async function reuseUnaffectedLanes(values, lanes, records, selected, already) {
  let request = JSON.parse(readFileSync(values["reuse-unaffected"], "utf8"));
  const boundary = git(values.worktree, ["rev-parse", "--verify", `${request.lastQa.boundary}^{commit}`]);
  // A delta qa-impact cannot classify (a changed file no lane selection names) reuses nothing: every lane runs again.
  let impact = null, proof = null, why = null;
  try {
    if (selected.source.diffSha256 !== NO_DIFF) throw new Error("lane carry needs committed inputs");
    const head = selected.source.head;
    const supplied = [request.committedSelection].flat().some(row => row?.base === boundary && row.head === head);
    const identicalMerge = committedChangedFiles(values.worktree, boundary, head).length === 0 &&
      documentationOnlyMainMerge(values.worktree, boundary, head);
    if (!supplied && !identicalMerge) {
      const prior = records.find(row => row.head === head && row.unaffectedSince === boundary && row.reusedFrom?.head === boundary
        && row.carryProof?.base === boundary && row.carryProof.head === head && row.carryProof.selection?.graph?.graphEvidence)?.carryProof;
      const explicitGraph = values["graph-session"] || values["graph-turn"] || values["graph-launcher-result"];
      request = prior && !explicitGraph
        ? { ...request, laneSelections: prior.selection.repository, committedSelection: prior.selection.graph }
        : await selectCarryRequest(values, request, boundary, head, lanes);
    }
    if (!sameSource(selected.source, sourceIdentity(values.worktree))) throw new Error("source changed while building the carry selection");
    ({ impact, proof } = committedLaneDelta(values.worktree, request, boundary, head));
  } catch (error) { why = error.message; }
  const apply = () => updateUnaffectedCache(values, lanes, readRecords(values.worktree), selected, already,
    { request, boundary, impact, proof, why });
  return values.recordsRefusal ? apply() : withRecordsLock(values.worktree, apply);
}

function updateUnaffectedCache(values, lanes, records, selected, already, { request, boundary, impact, proof, why }) {
  const touched = proof && new Set(proof.selection.lanes.map(carryLaneCommand));
  const covered = [];
  const mainFailures = [];
  const currentMain = touched && records.some(record => record.result === "main-preexisting")
    ? fetchedDefaultBranch((...args) => git(values.worktree, args), { useConfigured: false })?.oid
    : null;
  const includesMain = currentMain && spawnSync("git", ["-C", values.worktree, "merge-base", "--is-ancestor", currentMain, selected.source.head]).status === 0;
  const written = [];
  for (const lane of missingLanes(lanes, records, selected).filter((name) => !already.some((item) => item.lane === name))) {
    if (!touched || touched.has(carryLaneCommand(lane)) || records.some(record =>
      record.command === lane && sameSelection(record, selected) && record.result === "fail")) continue;
    const atBoundary = records.filter(record => record.command === lane && record.provenance !== Provenance.Cached
      && record.head === boundary && record.source?.diffSha256 === NO_DIFF);
    const previousFailure = includesMain && selected.source.diffSha256 === NO_DIFF &&
      atBoundary.find(record => record.result === "main-preexisting" && record.mainSha === currentMain
        && verifiedMainFailureEvidence(record));
    if (previousFailure) {
      mainFailures.push({ lane, record: previousFailure });
      continue;
    }
    const earlier = atBoundary.find(record => record.result === "pass" && !record.targeted && !witnessProblem(record));
    if (!earlier) continue;
    const key = createHash("sha256").update(JSON.stringify({ unaffectedSince: boundary, proof, command: lane })).digest("hex");
    const existing = records.find((record) => record.command === lane && sameSelection(record, selected) && record.cacheKey === key);
    if (!existing) written.push({ ...cachedRecord({ command: lane, head: selected.source.head, key, source: earlier }), unaffectedSince: boundary, carryProof: proof, source: selected.source, laneKey: selected.laneKey });
    covered.push({ lane, from: earlier.head });
  }
  const holds = (record) => covered.some((item) => item.lane === record.command && item.from === record.reusedFrom?.head);
  const stale = (record) => record.unaffectedSince && record.result === CACHED_RESULT && lanes.includes(record.command) && sameSelection(record, selected) && !holds(record);
  if (written.length || records.some(stale)) {
    storeRecords(values, [...records.filter((record) => !stale(record)), ...written]);
  }
  return { covered, mainFailures, impact, request, boundary, why };
}

function selectedScope(values, command, mergedMain) {
  if (Boolean(values.report) === Boolean(values.impact)) throw new Error("exactly one of --report or --impact is required");
  let base;
  try { base = targetBase(values); } catch { /* Use the existing report or QA boundary when there is no comparison tree. */ }
  const fetched = fetchedDefaultBranch((...args) => git(values.worktree, args));
  const containsDefault = !fetched || spawnSync("git", ["-C", values.worktree, "merge-base", "--is-ancestor", fetched.oid, "HEAD"],
    { stdio: "ignore" }).status === 0;
  base = mergedMain?.base ?? base;
  const readerLanes = fileReaderTestLanes(values.worktree, base, mergedMain?.tree);
  const readerCommands = readerLanes.map(({ name, command }) => ({ name, command }));
  const withReaders = commands => [...new Set([...commands, ...readerLanes.map(lane => lane.command)])];
  const changedTests = (mergedMain || containsDefault) && changedTestLanes(values.worktree, base, mergedMain?.tree);
  if (changedTests) {
    const lanes = withReaders(changedTests.map(lane => lane.command));
    if (!command || lanes.includes(command)) {
      const laneKey = createHash("sha256").update(JSON.stringify([base, changedTests, readerCommands])).digest("hex").slice(0, 16);
      return { lanes, laneKey, impact: null, changedTests, readerLanes };
    }
  }
  if (values.impact) {
    const impact = qaImpactRequest(values.worktree, JSON.parse(readFileSync(values.impact, "utf8")));
    const lanes = Array.isArray(impact.lanes) ? withReaders(withStoryTypecheck(values, impact.lanes)) : null;
    if (!lanes || (command && !lanes.includes(command)) || (impact.lanes.length && !/^[a-f0-9]{16}$/.test(impact.laneKey ?? ""))) {
      throw new Error("--impact must select this lane and carry qa-impact.mjs laneKey");
    }
    return { lanes, laneKey: impact.laneKey ?? null, impact, readerLanes };
  }
  const report = readFileSync(values.report, "utf8");
  let workflowCommands = [];
  let workflowSource;
  if (report.trimStart().startsWith("{")) {
    const parsed = JSON.parse(report);
    if (parsed.source?.kind !== "github-workflow") throw new Error("a JSON --report needs a github-workflow source");
    const head = git(values.worktree, ["rev-parse", "HEAD"]);
    const problems = repositoryLaneReportProblems(parsed, values.worktree, head);
    if (problems.length) throw new Error(problems.join("; "));
    workflowSource = parsed.source;
    workflowCommands = parsed.matches.map(({ command: recipe }) => recipe);
    if (new Set(workflowCommands).size !== workflowCommands.length) throw new Error("workflow recipes must identify each lane unambiguously");
  }
  const named = workflowCommands.length ? workflowCommands : reportLanes(report);
  const lanes = named === null ? null : withReaders(withStoryTypecheck(values, named));
  if (lanes === null || (command && !lanes.includes(command))) throw new Error("--report must name this lane or explicitly say nothing changed");
  const laneKey = createHash("sha256").update(JSON.stringify([...named, ...readerCommands])).update("\n").update(report).digest("hex").slice(0, 16);
  return { lanes, laneKey, impact: null, workflowCommands, workflowSource, readerLanes };
}

function targetBase(values) {
  if (values.base) return git(values.worktree, ["rev-parse", "--verify", `${values.base}^{commit}`]);
  return git(values.worktree, ["merge-base", "HEAD", comparisonRef((...args) => git(values.worktree, args))]);
}

/** Bind graph proof to the whole diff, including deletions and untracked additions. */
function targetedScope(values) {
  const base = targetBase(values);
  const diff = (...options) => git(values.worktree, ["diff", "--name-only", "--no-renames", "-z", ...options, base, "--"])
    .split("\0").filter(Boolean);
  const untracked = readGitInventory(values.worktree, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean);
  return {
    base,
    changedFiles: [...new Set([...diff(), ...untracked])].sort(),
    changedSpecs: [...new Set([...diff("--diff-filter=ACMRT"), ...untracked])].filter((file) => E2E_SPEC.test(file)),
  };
}

/** How to record a targeted E2E lane, printed where the lane is missing or its record is refused. */
const TARGETED_RECORD = "run the graph-selected specs for this lane and every E2E spec the change adds or edits under pre-pr-lanes.mjs witness --targeted-specs '<JSON list of those specs>', "
  + "then record the owning lane with pre-pr-lanes.mjs record --witness <its witness JSON> --env <KEY=VALUE it ran with> "
  + "--targeted-specs '<JSON list of those specs>' --graph-query '<the graph test lookup's exact arguments JSON: "
  + "the checkout's repository and the whole changed-file set, deletions included; read every page it names in the same turn>' and one graph proof: --graph-session <native thread> "
  + "--graph-turn <completed turn> in Codex, or --graph-launcher-result <owned Claude launcher result> in Claude; check then prints TARGETED-LANE";

/** Whether the target repository explicitly permits graph-selected local E2E instead of the full lane. */
export function allowsTargetedE2e(worktree) {
  const file = path.join(worktree, "AGENTS.md");
  if (!existsSync(file)) return false;
  const text = readFileSync(file, "utf8");
  return TARGETED_POLICY.every((pattern) => pattern.test(text));
}

function assertGraphScope(values, graph, scope) {
  const args = JSON.parse(graph.query);
  const origin = githubRepository(git(values.worktree, ["config", "--get", "remote.origin.url"]));
  const repositories = origin ? [origin.toLowerCase(), origin.split("/").at(-1).toLowerCase()] : [];
  if (typeof args.repo !== "string" || !repositories.includes(args.repo.toLowerCase())
    || (graph.repository && !repositories.includes(graph.repository.toLowerCase()))) {
    throw new Error("the graph query repository differs from this worktree's GitHub origin");
  }
  if (args.e2e === false) throw new Error("the graph query excluded E2E selection");
  // Matching paths do not authenticate the patch text or its completeness. The change query lets the graph derive hunks from verified commits.
  if (args.hunks != null) throw new Error("the graph query used caller-supplied hunks; select whole files or use the exact committed base and head");

  if (Array.isArray(args.files) && !args.change) {
    const paths = args.files.flatMap((entry) => typeof entry === "string" ? [entry]
      : [entry?.path, ...(entry?.previous_path && entry.status === "renamed" ? [entry.previous_path] : [])]);
    if (paths.every(relativePath) && sameStringList([...new Set(paths)].sort(), scope.changedFiles)) return;
  } else if (args.change && args.files == null) {
    const source = sourceIdentity(values.worktree);
    if (source.diffSha256 === NO_DIFF && args.change.base === scope.base && args.change.head === source.head) return;
  }
  throw new Error("the observed graph query differs from the exact changed-file scope of this worktree");
}

/** The graph-selected and changed specs previously required for a targeted record on this lane. */
function baselineTargetedSpecs(graph, scope, lane) {
  const desktop = isDesktopE2eLane(lane);
  const surface = desktop ? E2eSurface.Desktop : E2eSurface.Web;
  const selected = graph.result[surface];
  if (!Array.isArray(selected)) {
    throw new Error(`the graph result has unread pages: read the remaining pages (${selected?.unread ?? "every page"}) in the same turn, then record again`);
  }
  return [...new Set([...selected, ...scope.changedSpecs.filter((file) => DESKTOP.test(file) === desktop)])].sort();
}

/** Compare a targeted selection with the minimum the lane used to require and the additional PR requirements. */
function targetedSpecRequirements(values, graph, scope, lane, specs) {
  const baseline = baselineTargetedSpecs(graph, scope, lane);
  const surface = isDesktopE2eLane(lane) ? E2eSurface.Desktop : E2eSurface.Web;
  let owed;
  try {
    owed = owedTargetedSpecs(values, scope, surface, graph.result[surface]);
  } catch (error) {
    return { accepted: sameStringList(specs, baseline), expected: baseline,
      warning: `E2E-NOT-RUN ${lane}: could not check the full PR requirements: ${error.message}` };
  }
  const full = owed.find((item) => item.spec === FULL_LANE);
  const expected = [...new Set([...baseline, ...owed.filter((item) => item.spec !== FULL_LANE).map((item) => item.spec)])].sort();
  const missing = expected.filter((file) => !specs.includes(file));
  return {
    accepted: baseline.every((file) => specs.includes(file)) && specs.every((file) => expected.includes(file)),
    expected,
    warning: full ? fullLaneRequired(lane, full.reason) : missing.length ? `E2E-NOT-RUN ${lane}: PR create still requires ${missing.join(", ")}` : null,
  };
}

function owedTargetedSpecs(values, scope, surface, selected) {
  return missingE2eSpecs(values.worktree, { base: scope.base, head: git(values.worktree, ["rev-parse", "HEAD"]),
    binding: sessionBinding(values.worktree), files: scope.changedFiles, graphSelection: { [surface]: selected } }).filter((item) => item.surface === surface);
}

function fullLaneRequired(lane, reason) {
  return `FULL-E2E-REQUIRED ${lane}: ${reason}; run the whole lane and record it without --targeted-specs`;
}

/**
 * The missing E2E lanes that can satisfy PR create with a targeted record, and the warning for every lane owed in full.
 */
export function targetedE2eHints(values, missing) {
  const lanes = missing.filter((lane) => isWebE2eLane(lane) || isDesktopE2eLane(lane));
  if (lanes.length === 0) return { targetable: [], full: [] };
  const scope = targetedScope(values);
  const verdicts = lanes.map((lane) => {
    const surface = isDesktopE2eLane(lane) ? E2eSurface.Desktop : E2eSurface.Web;
    return { lane, full: owedTargetedSpecs(values, scope, surface, []).find((item) => item.spec === FULL_LANE) };
  });
  return { targetable: verdicts.filter((item) => !item.full).map((item) => item.lane),
    full: verdicts.filter((item) => item.full).map((item) => fullLaneRequired(item.lane, item.full.reason)) };
}


export async function targetedRecord(values, lane, readTurn, warn = (line) => process.stderr.write(`${line}\n`)) {
  const baseSupplied = [values["targeted-specs"], values["graph-query"]];
  const nativeSupplied = [values["graph-session"], values["graph-turn"]];
  const launcherSupplied = values["graph-launcher-result"] !== undefined;
  const nativeAny = nativeSupplied.some((item) => item !== undefined);
  const nativeAll = nativeSupplied.every((item) => item !== undefined);
  if (baseSupplied.every((item) => item === undefined) && nativeSupplied.every((item) => item === undefined) && !launcherSupplied) return null;
  if (baseSupplied.some((item) => item === undefined) || (nativeAny && !nativeAll) || (nativeAll === launcherSupplied)) {
    throw new Error(`--targeted-specs and --graph-query need exactly one graph proof; ${TARGETED_RECORD}`);
  }
  if (!isWebE2eLane(lane) && !isDesktopE2eLane(lane) && !containerizedIntent("sh", ["-c", lane])) throw new Error("targeted specs are accepted only for an E2E lane");
  if (!allowsTargetedE2e(values.worktree)) throw new Error("the target repository's AGENTS.md does not allow targeted E2E lanes");
  const specs = parseTargetedSpecs(values["targeted-specs"]);
  const graphQuery = values["graph-query"].trim();
  if (!graphQuery) throw new Error("--graph-query needs the non-empty query that selected the targeted specs");
  const graph = await observedGraphSelection(values, readTurn);
  if (graph.query !== graphQuery) throw new Error("--graph-query differs from the observed graph tool arguments JSON");
  const scope = targetedScope(values);
  assertGraphScope(values, graph, scope);
  const requirement = targetedSpecRequirements(values, graph, scope, lane, specs);
  if (!requirement.accepted) throw new Error(`--targeted-specs differs from the graph-selected, changed and additionally required E2E specs: ${requirement.expected.join(", ")}`);
  if (requirement.warning) warn(requirement.warning);
  return { specs, graphQuery, graph, changedFiles: scope.changedFiles };
}

function sameStringList(left, right) {
  return Array.isArray(left) && left.length === right.length && left.every((item, index) => item === right[index]);
}

/** Valid targeted E2E receipts for the current source and changed-file scope. */
export async function targetedE2eCoverage(values, lanes, records, selected, readTurn, warn = () => {}) {
  if (!allowsTargetedE2e(values.worktree)) return [];
  const scope = targetedScope(values);
  const verify = mergedMainRecordCheck(values.worktree, selected.source?.head, selected.source);
  const covered = [];
  for (const lane of lanes) {
    if (!isWebE2eLane(lane) && !isDesktopE2eLane(lane) && !containerizedIntent("sh", ["-c", lane])) continue;
    const record = records.find((item) => item.command === lane && item.result === "pass" && item.targeted
      && !(item.ranOn?.mergedMain !== undefined ? verify(item).problem : witnessProblem(item))
      && typeof item.targeted.graphQuery === "string" && item.targeted.graphQuery.trim()
      && sameSelection(item, selected) && sameStringList(item.targeted.changedFiles, scope.changedFiles));
    if (!record) continue;
    let current;
    try {
      current = await observedGraphSelection({ ...values, "graph-session": record.targeted.graph?.runtime === "codex" ? record.targeted.graph.sessionId : undefined,
        "graph-turn": record.targeted.graph?.runtime === "codex" ? record.targeted.graph.turnId : undefined,
        "graph-launcher-result": record.targeted.graph?.runtime === "claude" ? record.targeted.graph.evidence?.result?.path : undefined }, readTurn);
      assertGraphScope(values, current, scope);
    }
    catch { continue; }
    if (current.toolCallId !== record.targeted.graph?.toolCallId || current.query !== record.targeted.graphQuery
      || current.runtime !== record.targeted.graph?.runtime || JSON.stringify(current.result) !== JSON.stringify(record.targeted.graph?.result)
      || (current.runtime === "claude" && JSON.stringify(current.evidence) !== JSON.stringify(record.targeted.graph?.evidence))) continue;
    let requirement;
    try { requirement = targetedSpecRequirements(values, current, scope, lane, record.targeted.specs); } catch { continue; }
    if (requirement.accepted) {
      if (requirement.warning) warn(requirement.warning);
      covered.push({ lane, specs: record.targeted.specs });
    }
  }
  return covered;
}

/**
 * The selected lanes plus story-typecheck.mjs when the diff changes a story whose package has
 * no typecheck script: the repository's lane report names no such lane, and PR #9732 shipped a
 * type error in a story that nothing typechecked. The diff is measured from --base,
 * else from HEAD's merge base with origin/main; with neither, no story lane can be derived.
 */
function withStoryTypecheck(values, lanes) {
  let base = values.base;
  if (!base) {
    try { base = targetBase(values); } catch { base = null; }
  }
  const lane = base ? storyTypecheckLane(values.worktree, base) : null;
  return lane && !lanes.includes(lane) ? [...lanes, lane] : lanes;
}

/** Surface PR jobs whose committed commands are outside the lane report and its witnessed runs. */
function adviseAdditionalPrChecks(values, selected, witnessedRecords, targeted) {
  const { worktree } = values;
  const { head } = selected.source;
  let base;
  try { base = targetBase(values); } catch { return; }
  try {
    const changed = committedChangedFiles(worktree, base, head);
    if (!changed.length) return;
    const runs = witnessedRecords.filter(record => record.head === head && sameSource(record.source, selected.source)
      && (record.result === "pass" || verifiedMainFailureEvidence(record)))
      .map(record => ({ command: record.command, commit: record.head, status: "passed" }));
    const targetedInventory = { laneReport: { source: selected.workflowSource } };
    const ruled = witnessedRecords.filter(record => record.result === "not-run" && record.ruling === targeted.id
      && record.rulingSelection?.branch === targeted.selection?.branch);
    runs.push(...ruled.map(record => ({ command: record.command, status: "not-run", ruling: record.ruling, reason: record.reason })));
    const problems = pathWorkflowProblems({ runs, targetedInventory }, changed, workflowsAt(worktree, head), head,
      { includeUnfiltered: true, rulingId: targeted.id });
    if (problems.length) policyAdvisory({ code: "PR_WORKFLOW_CHECKS_UNVERIFIED", worktree,
      found: problems.join("; "), suggest: "Review the named PR workflow jobs and record the applicable checks on the candidate commit" });
  } catch (error) {
    policyAdvisory({ code: "PR_WORKFLOW_CHECKS_UNVERIFIED", worktree,
      found: `Could not inspect committed PR workflows: ${error.message}`, suggest: "Review the candidate's PR workflows and record the applicable checks" });
  }
}

async function main(argv) {
  const [command, ...rest] = argv;
  const { values } = parseArgs({ args: rest, options: {
    worktree: { type: "string" }, head: { type: "string" }, source: { type: "string" }, command: { type: "string" }, result: { type: "string" }, report: { type: "string" }, impact: { type: "string" }, skip: { type: "string" }, "skip-ruling": { type: "string" },
    "main-worktree": { type: "string" }, "main-sha": { type: "string" }, failures: { type: "string" },
    "reuse-cache": { type: "boolean" }, "reuse-unaffected": { type: "string" }, base: { type: "string" }, config: { type: "string", multiple: true },
    "ran-on": { type: "string" }, "proof-commit": { type: "string" }, "git-tree": { type: "string" }, "merged-main": { type: "string" },
    "cloud-result": { type: "string" }, "run-log": { type: "string" },
    "fleet-where": { type: "string" }, "fleet-orch": { type: "string" }, "fleet-owner": { type: "string" }, "fleet-worktree": { type: "string" },
    targeted: { type: "string" }, "targeted-ruling-id": { type: "string" }, "targeted-ruling-source": { type: "string" },
    "targeted-specs": { type: "string" }, "graph-query": { type: "string" }, "graph-session": { type: "string" }, "graph-turn": { type: "string" }, "graph-launcher-result": { type: "string" },
    ticket: { type: "string" }, rulings: { type: "string" }, witness: { type: "string" }, env: { type: "string", multiple: true },
    background: { type: "boolean" }, "timed-out": { type: "string" }, outcomes: { type: "string" },
    receipt: { type: "string" }, "test-importers": { type: "string" },
  } });
  if (!values.worktree) throw new Error("--worktree is required");
  if (values["merged-main"] !== undefined && (command !== "record" || values.result !== "pass" || !values.witness)) {
    throw new Error("--merged-main requires record --result pass with the remote run's --witness and --run-log");
  }
  if (command === "select-tests") {
    const { changedFiles } = targetedScope(values);
    const files = [...new Set(readGitInventory(values.worktree, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0").filter(Boolean))];
    const importers = values["test-importers"] ? JSON.parse(readFileSync(values["test-importers"], "utf8")) : {};
    let warning;
    const selected = worktreeTargetedTests(values.worktree, files, changedFiles, importers, found => { warning = found; });
    // A shared module can be behind more tests than one batch accepts, so these are reported beside the batch's tests.
    const tests = selected.filter(entry => !isIndirect(entry));
    const indirect = selected.filter(isIndirect);
    // The cloud batch records readers separately from graph importers and changed tests.
    const sourceReaders = tests
      .filter(({ reasons }) => reasons.some(reason => /^(?:reads path |scans directory |test guard )/.test(reason)))
      .map(({ test }) => test);
    process.stdout.write(`${JSON.stringify({ changedFiles, tests, sourceReaders, indirectTests: indirect.length ? indirect : undefined, warning }, null, 2)}\n`);
    return 0;
  }
  if (command === "list") {
    process.stdout.write(commitLaneList(values.worktree, values));
    return 0;
  }
  if (["run", "queue", "record", "witness", "native-import"].includes(command)) {
    const refusal = laneWriteRefusal(values.worktree);
    if (refusal) throw new Error(refusal);
  }
  if (command === "queue") {
    const valid = new Set(["worktree", "head", "report", "impact", "fleet-where", "fleet-orch", "fleet-owner", "fleet-worktree"]);
    if (values["fleet-where"] !== "remote" || !values.head || Object.keys(values).some(key => !valid.has(key))) {
      throw new Error("queue needs an exact head, remote fleet target, and one lane report or impact selection");
    }
    testedSource(values.worktree, values.head);
    const { lanes } = selectedScope(values);
    return runRemoteLaneQueue(lanes, lane => main(["run", ...argv.slice(1), "--command", lane]),
      (lane, state) => process.stdout.write(`QUEUE-LANE ${state} ${lane}\n`));
  }
  if (command === "native-import") {
    if (!values.head || !values.receipt) throw new Error("native-import needs --head and --receipt from the completed repository run");
    importNativeReceipt(values.worktree, values.head, readFileSync(values.receipt));
    return 0;
  }
  const recipe = ["witness", "run"].includes(command) ? nativeCiRecipe(values.worktree) : null;
  if (recipe && values.command?.trim() === recipe.command) {
    if (values["targeted-specs"] !== undefined) throw new Error("targeted specs require the explicit CI E2E step");
    if (!values.head) throw new Error("native lane execution needs an exact --head");
    const source = testedSource(values.worktree, values.head);
    if (["fleet-where", "fleet-orch", "fleet-owner", "fleet-worktree"].some(key => values[key] !== undefined)) {
      if (command !== "run") throw new Error("native fleet execution takes fleet options on run");
      const execute = () => nativeFleetRun(values, source, recipe, FLEET_SCRIPT);
      if (values["fleet-where"] !== "remote") return (await execute()).status;
      const run = await retryRemoteAdmission(execute, {
        notify: event => process.stdout.write(`NOT-STARTED-LANE ${recipe.command} (${event.reason}; retrying in ${event.retryInMs / 1000}s)\n`),
      });
      return run.status;
    }
    if (fleetHeavyPolicy(process.env, undefined, values.worktree).barred) {
      process.stderr.write(`REFUSED-LANE ${recipe.command}: ${HEAVY_BAR_MESSAGE}; nothing recorded\n`);
      return HEAVY_BAR_EXIT;
    }
    return nativeLocalRun(values.worktree, source, recipe);
  }
  const localMedium = command === "run" && values["fleet-where"] === "local"
    && fleetSlotFor({ worktree: values.worktree, commands: [values.command ?? ""], requiresHeavy: Boolean(containerizedIntent("sh", ["-c", values.command ?? ""], values.worktree)) }) === "medium";
  const fleetFlag = command === "witness" && ["fleet-where", "fleet-orch", "fleet-owner"].find((key) => values[key] !== undefined);
  if (fleetFlag) throw new Error(`witness runs here and takes no --${fleetFlag}`);
  if ((command === "witness" || (command === "run" && values["fleet-where"] !== "remote")) && !localMedium && values.command?.trim() && fleetHeavyPolicy(process.env, values["fleet-orch"], values.worktree).barred) {
    process.stderr.write(`REFUSED-LANE ${values.command.trim()}: ${HEAVY_BAR_MESSAGE}; nothing recorded\n`);
    return HEAVY_BAR_EXIT;
  }
  if (command === "witness") {
    if (!values.command?.trim()) throw new Error("witness needs --head and --command");
    return witnessRun(values, testedSource(values.worktree, values.head));
  }
  if (command === "run" || command === "record") {
    if (!values.command?.trim() || (command === "record" && !["pass", "fail", "main-preexisting", "env-skip"].includes(values.result))) throw new Error(`${command} needs --head, --command${command === "record" ? " and --result pass|fail|main-preexisting|env-skip" : ""}`);
    if ((values.result === "main-preexisting") !== Boolean(command === "record" && values.failures)) {
      throw new Error("record --result main-preexisting needs --main-sha and --failures, and --failures goes only with it");
    }
    if ((values.result === "env-skip") !== Boolean(command === "record" && values["timed-out"] !== undefined && values.outcomes)) {
      throw new Error("record --result env-skip needs --timed-out <JSON list of test ids> and --outcomes <the run's test results>, and they go only with it");
    }
    if (command === "run" && values.background) {
      const started = startLaneInBackground(git(values.worktree, ["rev-parse", "--absolute-git-dir"]), argv.slice(1).filter((word) => word !== "--background"));
      const remote = values["fleet-where"] === "remote";
      process.stdout.write(`${remote ? "LANE-QUEUED" : "LANE-STARTED"} ${values.command.trim()} pid=${started.pid} log=${started.log}: it records its own result\n`);
      return 0;
    }
    // A run proceeds at the actual HEAD and records it; a result recorded from elsewhere names its commit exactly.
    const source = testedSource(values.worktree, values.head, { strictHead: command === "record" });
    const tested = source.head;
    const cloudEvidence = command === "record" && values["cloud-result"] !== undefined
      ? evidenceFingerprint(values["cloud-result"]) : null;
    const mergedMain = values["merged-main"] !== undefined ? mergedMainProof(values.worktree, tested, values["merged-main"]) : null;
    const ranOn = command === "record" ? remoteRun(values, source, cloudEvidence, mergedMain) : null;
    if (command === "record") {
      if (!ranOn && !values.source && source.diffSha256 !== createHash('sha256').digest('hex')) {
        throw new Error('record of uncommitted inputs needs --source <JSON identity captured by the external runner>');
      }
      if (values.source && !sameSource(JSON.parse(values.source), source)) throw new Error('record --source does not match the current inputs');
    }
    const selected = { ...selectedScope(values, values.command.trim(), mergedMain), source };
    values.changedTestLane = command === "run" && Boolean(selected.changedTests);
    values.recipe = command === "run" && selected.workflowCommands?.includes(values.command.trim());
    if (values.recipe && values["fleet-where"] !== "remote") {
      throw new Error("a workflow recipe is a CI lane identity. Replay its job on the heavy host with run --fleet-where remote, or run its job or matrix entry in the owning harness, then use record with its exact recipe and source evidence");
    }
    let targetedReceipt = null, evidenceProblem;
    if (command === "record") {
      if (values["targeted-specs"] !== undefined) parseTargetedSpecs(values["targeted-specs"]);
      try { targetedReceipt = await targetedRecord(values, values.command.trim()); }
      catch (error) {
        evidenceProblem = error.message;
        policyAdvisory({ code: "LANE_TARGETED_UNVERIFIED", worktree: values.worktree, found: evidenceProblem,
          suggest: "supply the exact graph selection and matching targeted run evidence" });
      }
    }
    if (command === "run" && (values.witness || values.env)) throw new Error("run is its own witness; --witness and --env go with record");
    const witnessable = command === "record" && ["pass", "env-skip"].includes(values.result);
    if (witnessable && ranOn?.source !== "cloud-worker" && !values.witness) {
      policyAdvisory({ code: "LANE_RECORD_UNWITNESSED", worktree: values.worktree,
        found: `${values.result === "pass" ? "a recorded pass" : "record --result env-skip"} of ${values.command.trim()} has no --witness, so it is kept on file and never counts as a pass`,
        suggest: "run the lane under pre-pr-lanes.mjs witness --worktree <path> --head <sha> --command \"<lane command>\" [--env KEY]... "
          + "[--outcomes <file the run writes, for an env-skip>], then record it with --witness and --env KEY=VALUE for each key" });
    }
    if (command === "record" && values["run-log"] !== undefined && !ranOn) throw new Error("--run-log is a remote run's log; it goes with --ran-on or --cloud-result");
    const cloudReceipt = ranOn?.source === "cloud-worker" && !values["run-log"]
      ? ownedCloudLaneReceipt(values.worktree, cloudEvidence) : null;
    const runLog = ranOn && witnessable && !cloudReceipt ? remoteRunLog(values) : null;
    let envSkip;
    if (values.result === "env-skip") {
      let timedOut;
      try { timedOut = JSON.parse(values["timed-out"]); } catch { timedOut = null; }
      const tests = readLaneOutcomes(values.outcomes);
      const problem = environmentalSkipProblem(timedOut, tests);
      if (problem) throw new Error(`ENV-SKIP-REFUSED ${values.command.trim()}: ${problem}`);
      envSkip = { timedOut, passed: tests.filter((item) => item.status === "pass").length, outcomes: evidenceFingerprint(values.outcomes) };
    }
    let witnessed = command === "record" && values.witness
      ? { witness: readEvidence(values.witness).fingerprint, environment: declaredEnvironment(values.env ?? []) } : null;
    if (cloudEvidence && witnessed) throw new Error("--cloud-result is the cloud runner's witness; do not combine it with --witness");
    if (command === "record" && !witnessed && values.env) throw new Error("--env declares a witnessed run's environment; it goes with --witness");
    if ((witnessed || cloudEvidence) && !evidenceProblem) {
      const record = { command: values.command.trim(), head: tested, source, result: values.result, ranOn, runLog, cloudEvidence, cloudReceipt, envSkip,
        targeted: targetedReceipt, ...witnessed };
      const problem = mergedMain ? mergedMainRecordCheck(values.worktree, tested, source)(record).problem : witnessProblem(record);
      if (problem) throw new Error(`record refused: the ${problem}`);
    }
    if (command === "run" && ["targeted-specs", "graph-query", "graph-session", "graph-turn", "graph-launcher-result"].some((key) => values[key] !== undefined)) {
      throw new Error(`targeted E2E execution goes through witness: ${TARGETED_RECORD}`);
    }
    const recordedMain = command === "record" && values.result === "main-preexisting";
    if (!recordedMain && (Boolean(values["main-worktree"]) !== Boolean(values["main-sha"]) || (values["main-worktree"] && command !== "run"))) {
      throw new Error("--main-worktree and --main-sha go together, on run only");
    }
    if (values["main-worktree"] && values["fleet-where"]) throw new Error("a fleet lane run cannot also rerun captured main");
    let mainTested = null;
    const uncleanMain = (detail) => {
      policyAdvisory({ code: "CAPTURED_MAIN_DIRTY", worktree: values.worktree,
        found: `captured main ${values["main-sha"]} is not clean, so it cannot establish a main-preexisting failure (${detail}); the lane runs without the main comparison`,
        suggest: "reset the captured main checkout to the commit and run the lane again to compare with main" });
      mainTested = null;
    };
    try { mainTested = values["main-worktree"] ? testedHead(values["main-worktree"], values["main-sha"]) : null; }
    catch (error) {
      if (!error.message.startsWith('DIRTY-WORKTREE')) throw error;
      uncleanMain(error.message);
    }
    let result = evidenceProblem ? "unverified" : values.result;
    let mainSha;
    let failures;
    let mainFailures;
    let mainWitness;
    let comparisonRoots;
    let mainComparison;
    let mainSource = mainTested ? sourceIdentity(values["main-worktree"], mainTested) : undefined;
    if (recordedMain) {
      if (values["main-worktree"]) throw new Error("record --result main-preexisting takes --main-sha, not --main-worktree");
      mainSha = verifiedMainCommit(values.worktree, values["main-sha"]);
      const compared = JSON.parse(readFileSync(values.failures, "utf8"));
      failures = sharedMainFailures(compared);
      mainFailures = compared.main.map(({ id, assertion }) => ({ id, assertion }));
      mainSource = committedSourceIdentity(values.worktree, mainSha);
    }
    if (mainSource && mainSource.diffSha256 !== createHash('sha256').digest('hex')) {
      if (recordedMain) throw new Error('captured main must be clean to establish a main-preexisting failure');
      uncleanMain(`uncommitted inputs, diff ${mainSource.diffSha256}`);
      mainSource = undefined;
    }
    if (command === "run") {
      const ticket = containerizedIntent("sh", ["-c", values.command],values.worktree) ? originatingStackTicket(values.worktree) : null;
      const wholePackage = fullPackageLaneCommand(values.command.trim());
      const execute = async (tree, expected) => {
        const preflight = lanePreflightProblem(values.command);
        if (preflight) throw new Error(preflight);
        const fleet = fleetLaneInvocation(values, expected, tree, ticket);
        const run = !fleet && (wholePackage || values.changedTestLane || mainSource) ? witnessedLaneRun({ ...values, worktree: tree }, expected)
          : await withStableSource(tree, (current) => {
            if (!sameSource(expected, current)) throw new Error('SOURCE-MOVED before lane startup');
            if (values.recipe || fleet?.witnessNonce) return witnessWorkflowRun(fleet, tree, expected, values.command.trim());
            if (fleet?.receipt && values["fleet-where"] === "remote") return streamFleetLane(fleet, tree);
            if (fleet) return spawnSync(fleet.bin, fleet.args, { cwd: tree, stdio: 'inherit' });
            const launch = hostPayloadLaunch("sh", ["-c", values.command.trim()], { cwd: tree });
            const local = spawnSync(launch.bin, launch.args, { cwd: tree, env: launch.env, stdio: "inherit" });
            if (local.error) throw local.error;
            return local;
          }, { head: expected.head });
        if (!wholePackage && !values.changedTestLane && mainSource && run.recorded) {
          // Preserve the generic lane's console output when it was captured for comparison.
          try { process.stdout.write(witnessedLog(run.recorded)); } catch { /* The witness remains the run's log. */ }
        }
        return { status: run.status, retryable: run.retryable, recorded: run.recorded,
          outcome: laneRunOutcome(run, { fleet: Boolean(fleet?.receipt) && !run.recorded }), fleet: fleet?.receipt };
      };
      const lane = { command: values.command.trim(), head: tested, source, laneKey: selected.laneKey };
      const remote = values["fleet-where"] === "remote";
      const pending = runningRecord(lane);
      const ours = (record) => ["running", "remote-pending", "remote-not-started"].includes(record.result) && record.pid === process.pid;
      const progress = (result, details = {}) => withRecordsLock(values.worktree, () => writeRecords(values.worktree,
        [...readRecords(values.worktree).filter(record => !ours(record)), { ...pending, result, ...details }]));
      if (!remote) progress("running");
      let unchanged = true;
      let fleetReceipt;
      try {
        const execution = remote ? await retryRemoteAdmission(() => {
          progress("remote-pending");
          return execute(values.worktree, source);
        }, { async notify(event) {
          await writeRunLog(`NOT-STARTED-LANE ${lane.command} (${event.reason}; retrying in ${event.retryInMs / 1000}s)\n`);
          progress("remote-not-started", { reason: event.reason, retryAt: new Date(Date.now() + event.retryInMs).toISOString() });
        } }) : await execute(values.worktree, source);
        const { outcome } = execution;
        if (outcome.result === "refused" || outcome.result === "interrupted") {
          const label = outcome.result === "refused" ? "REFUSED-LANE" : "INTERRUPTED-LANE";
          await writeRunLog(`${label} ${lane.command} (${outcome.reason}; ${outcome.result === "refused" ? "the lane never started, nothing recorded" : "neither a pass nor a failure; run it again"})\n`);
          withRecordsLock(values.worktree, () => writeRecords(values.worktree, [...readRecords(values.worktree).filter((record) => !ours(record)),
            ...(outcome.result === "interrupted" ? [{ ...lane, result: "interrupted", reason: outcome.reason, at: new Date().toISOString() }] : [])]));
          return outcome.result === "refused" ? execution.status : (execution.status ?? 130);
        }
        result = outcome.result;
        fleetReceipt = execution.fleet;
        witnessed = execution.recorded;
      }
      catch (error) {
        if (!error.message.startsWith('SOURCE-MOVED')) {
          withRecordsLock(values.worktree, () => writeRecords(values.worktree, readRecords(values.worktree).filter((record) => !ours(record))));
          throw error;
        }
        unchanged = false;
        result = 'fail';
        process.stdout.write(`${error.message} during the run\n`);
        const after = git(values.worktree, ['rev-parse', 'HEAD']);
        if (after !== tested) process.stdout.write(`HEAD-MOVED from ${tested.slice(0, 12)} to ${after.slice(0, 12)} during the run\n`);
      }
      if (result === "fail" && unchanged && mainTested && mainSource) {
        try {
          const mainExecution = await execute(values["main-worktree"], mainSource);
          if (mainExecution.outcome.result === "fail") {
            const comparedMain = verifiedMainCommit(values.worktree, mainTested);
            comparisonRoots = { branch: realpathSync(values.worktree), main: realpathSync(values["main-worktree"]) };
            mainWitness = mainExecution.recorded;
            const read = (record, root) => {
              try { return laneFailures(witnessedLog(record), root); }
              catch { return []; }
            };
            const mainCompared = read(mainWitness, comparisonRoots.main);
            const compared = compareLaneFailures(read(witnessed, comparisonRoots.branch), mainCompared);
            if (compared.classification === "main-preexisting") {
              mainSha = comparedMain;
              failures = compared.failures;
              mainFailures = mainCompared;
              result = "main-preexisting";
            } else {
              mainComparison = { ...compared, mainSha: comparedMain, mainSource };
              if (compared.classification === "unverified") {
                result = "unverified";
                policyAdvisory({ code: "MAIN_COMPARISON_UNVERIFIED", worktree: values.worktree,
                  found: compared.reason, suggest: "inspect both lane logs or rerun with a diagnostic reporter" });
              } else process.stderr.write(`Main comparison at ${comparedMain}: ${compared.reason}\n`);
            }
          }
        } catch (error) {
          process.stderr.write(`Main comparison at ${mainTested}: ${error.message}\n`);
        }
      }
      values.fleetReceipt = fleetReceipt;
      if (result === "pass" && wholePackage && !witnessed) {
        process.stderr.write("CI-NOT-RUN: this full package lane has no witness for the new-PR decision. Use witness on the runner and record its evidence.\n");
      }
    }
    const cacheKey = source.diffSha256 === createHash("sha256").digest("hex") ? laneKeyFor(values.worktree, { command: values.command, base: values.base, config: values.config }) : null;
    await writeRunLog(`recorded ${result} for ${values.command.trim()} at ${JSON.stringify(source)}${mainSha ? ` (compared with captured main ${mainSha})` : ""}${ranOn ? ` (ran on ${ranOn.host} at ${ranOn.proofCommit})` : ""}\n`);
    // Two lanes of one pool finish close together: the read, the change and the write happen under one lock so neither record is lost.
    withRecordsLock(values.worktree, () => {
      const all = readRecords(values.worktree);
      const replaced = (record) => record.command === values.command.trim() && sameSelection(record, selected)
        && (result !== "unverified" || command === "run" || record.result === "unverified");
      const records = all.filter((record) => !replaced(record));
      const rerun = rerunOf(all.filter(replaced));
      records.push({ ...(rerun ? { rerunOf: rerun } : {}), command: values.command.trim(), head: tested, source, laneKey: selected.laneKey, result, provenance: Provenance.Fresh, recordedBy: command, ...(evidenceProblem ? { reason: evidenceProblem } : {}), ...(witnessed ?? {}), ...(cacheKey ? { cacheKey } : {}), ...(mainSha ? { mainSha, mainSource } : {}), ...(failures ? { failures, mainFailures } : {}), ...(mainWitness ? { mainWitness, comparisonRoots } : {}), ...(mainComparison ? { mainComparison } : {}), ...(ranOn ? { ranOn } : {}), ...(runLog ? { runLog } : {}), ...(cloudEvidence ? { cloudEvidence } : {}), ...(cloudReceipt ? { cloudReceipt } : {}), ...(values.fleetReceipt ? { fleet: values.fleetReceipt } : {}), ...(targetedReceipt ? { targeted: targetedReceipt } : {}), ...(envSkip ? { envSkip } : {}), at: new Date().toISOString() });
      writeRecords(values.worktree, records);
    });
    return ["pass", "main-preexisting", "env-skip", "unverified"].includes(result) ? 0 : 1;
  }
  if (command === "check") {
    const source = sourceIdentity(values.worktree);
    const checked = await (async () => {
      const head = source.head;
      const skipRuling = values["skip-ruling"]?.trim() || "no operator ruling recorded";
      if (values.skip && !values["skip-ruling"]?.trim()) {
        policyAdvisory({ code: "LANE_SKIP_UNRULED", worktree: values.worktree,
          found: `--skip ${values.skip} waives lanes with no --skip-ruling`,
          suggest: "name the operator ruling that waives those lanes with --skip-ruling, or run them" });
      }
      const records = readRecords(values.worktree);
      const verify = mergedMainRecordCheck(values.worktree, head, source);
      const merged = new Map(records.filter((record) => record.ranOn?.mergedMain !== undefined)
        .map((record) => [record, verify(record)]));
      const proof = source.diffSha256 === NO_DIFF && [...merged].find(([record, result]) =>
        record.result === "pass" && record.targeted === undefined && !result.problem)?.[1].proof;
      const selected = { ...selectedScope(values, undefined, proof), source };
      const named = selected.lanes;
      const impact = selected.impact;
      for (const reader of selected.readerLanes ?? []) {
        process.stdout.write(`SELECTED-TEST ${reader.name} (${reader.reasons.join(", ")})\n`);
      }
      if (selected.changedTests) {
        process.stdout.write(`CHANGED-TESTS Only the changed tests and story plays are selected: ${selected.changedTests.map(lane => lane.name).join(", ")}. Full suites run after merge.\n`);
      }
      if (impact && !["None", "Lanes only", "Visual QA"].includes(impact.outcome)) throw new Error("the impact file has no valid qa-impact outcome");
      const skip = values.skip ? new RegExp(values.skip, "i") : null;
      values.recordsRefusal = laneWriteRefusal(values.worktree);
      // A record that no longer matches its run witness is kept on file but never counts as a pass.
      const unwitnessed = new Set();
      for (const record of records.filter((item) => item.laneKey === selected.laneKey || merged.has(item))) {
        const problem = merged.has(record) ? merged.get(record).problem : witnessProblem(record);
        if (!problem) continue;
        unwitnessed.add(record);
        process.stdout.write(`WITNESS-MISMATCH-LANE ${record.command} (${problem})\n`);
      }
      const witnessedRecords = records.filter((record) => !unwitnessed.has(record));
      const targeted = targetedLaneDecision(values, named, records);
      adviseAdditionalPrChecks(values, selected, witnessedRecords, targeted);
      const targetedRuns = await targetedE2eCoverage(values, named, witnessedRecords, selected, undefined,
        (warning) => process.stdout.write(`${warning}\n`));
      const targetedRunLanes = targetedRuns.map((item) => item.lane);
      const left = notRunLanes(named.filter((lane) => !skip?.test(lane) && !targeted.left.includes(lane) && !targetedRunLanes.includes(lane)), witnessedRecords, selected,
        { identity: hasStagingE2eIdentity(values.worktree), harness: hasDisplaylessElectronHarness(), worktree: values.worktree });
      const notRun = left.map((item) => item.lane);
      const lanes = named.filter((lane) => !skip?.test(lane) && !targeted.left.includes(lane) && !targetedRunLanes.includes(lane) && !notRun.includes(lane));
      for (const lane of named.filter((lane) => skip?.test(lane))) process.stdout.write(`SKIPPED-LANE ${lane} (${skipRuling})\n`);
      for (const lane of targeted.left) process.stdout.write(`RULED-LANE ${lane} (${targeted.id}, ${targeted.source}: left to CI)\n`);
      for (const { lane, specs } of targetedRuns) process.stdout.write(`TARGETED-LANE ${lane} (${specs.length} specs)\n`);
      const ofScope = records.filter((record) => named.includes(record.command) && sameSelection(record, selected));
      for (const record of ofScope.filter((item) => !unwitnessed.has(item) && item.result === "env-skip" && item.envSkip?.timedOut?.length > 0)) {
        process.stdout.write(`ENV-SKIPPED-LANE ${record.command} (timed out: ${record.envSkip.timedOut.join(", ")}; the other ${record.envSkip.passed} tests passed at ${record.head.slice(0, 12)})\n`);
      }
      const interrupted = interruptedRuns(ofScope);
      for (const record of interrupted) process.stdout.write(`INTERRUPTED-LANE ${record.command} (killed mid-run, started ${record.at}; neither a pass nor a failure: run it again as a background job)\n`);
      for (const record of ofScope.filter((item) => item.result === "running" && !interrupted.includes(item))) {
        process.stdout.write(`RUNNING-LANE ${record.command} (pid ${record.pid}, started ${record.at}; it records its own result)\n`);
      }
      for (const record of ofScope.filter(item => item.result === "remote-not-started" || item.result === "remote-pending")) {
        const detail = record.result === "remote-not-started" ? `slot refused, retry scheduled for ${record.retryAt}` : "remote admission or completion is unconfirmed";
        const label = record.result === "remote-not-started" ? "NOT-STARTED-LANE" : "PENDING-LANE";
        process.stdout.write(`${label} ${record.command} (${detail})\n`);
      }
      if (notRun.length || targeted.left.length) {
        const replaced = [...notRun, ...targeted.left];
        const kept = records.filter((record) => !(replaced.includes(record.command) && sameSelection(record, selected)));
        const at = new Date().toISOString();
        const ruled = targeted.left.map((lane) => ({ command: lane, head, source: selected.source, laneKey: selected.laneKey,
          result: "not-run", ruling: targeted.id, rulingSource: targeted.source, rulingSelection: targeted.selection, reason: "left to CI", at }));
        storeRecords(values, [...kept, ...left.map(({ lane, ...limitation }) => ({ command: lane, head, source: selected.source,
          laneKey: selected.laneKey, result: "not-run", ...limitation, at })), ...ruled]);
        for (const { lane, reason, engineeringCredential } of left) {
          process.stdout.write(`NOT-RUN-LANE ${lane} (${reason})\n`);
          if (engineeringCredential) {
            const evidence = { lane, reason, engineeringCredential, commit: head, laneKey: selected.laneKey };
            process.stdout.write(`ENGINEERING-LANE ${JSON.stringify(evidence)}\n`);
          }
        }
      }
      for (const record of witnessedRecords.filter((item) => lanes.includes(item.command) && sameSelection(item, selected) && item.result === "main-preexisting" && verifiedMainFailureEvidence(item))) {
        process.stdout.write(`MAIN-PREEXISTING-LANE ${record.command} (fails on captured main ${record.mainSha} too)\n`);
      }
      const covered = values["reuse-cache"] ? reuseCachedLanes(values, lanes, records, selected) : [];
      for (const { lane, from } of covered) process.stdout.write(`CACHED-LANE ${lane} (reused from ${from.slice(0, 12)}: same tree, base, config and scope; not a fresh run)\n`);
      const reuse = values["reuse-unaffected"] ? await reuseUnaffectedLanes(values, lanes, records, selected, covered) : null;
      const unaffected = reuse?.covered ?? [];
      for (const { lane, from } of unaffected) process.stdout.write(`CACHED-LANE ${lane} (reused from ${from.slice(0, 12)}: nothing changed since touches this lane; not a fresh run)\n`);
      const knownFailures = reuse?.mainFailures ?? [];
      for (const { lane, record } of knownFailures) {
        process.stdout.write(`MAIN-PREEXISTING-LANE ${lane} (reused from ${record.head.slice(0, 12)}; captured main ${record.mainSha})\n`);
      }
      const missing = missingLanes(lanes, witnessedRecords, selected)
        .filter((lane) => ![...covered, ...unaffected, ...knownFailures].some((item) => item.lane === lane));
      for (const lane of missing) {
        if (selected.workflowCommands?.includes(lane)) {
          process.stdout.write(`MISSING-LANE ${lane}: run the owning workflow job and record its exact recipe with pre-pr-lanes.mjs record --witness <its witness JSON> --report <lane report>, or replay the job on the heavy host with pre-pr-lanes.mjs run --background --fleet-where remote --fleet-orch <orchDir> --fleet-owner <owner> --head <HEAD> --command <this recipe> --report <lane report>\n`);
        } else {
          const argument = selected.changedTests ? quoteLaneArgument(lane) : `"${lane}"`;
          process.stdout.write(`MISSING-LANE ${lane}: run it with pre-pr-lanes.mjs run --background --head <HEAD> --command ${argument} ${values.impact ? "--impact <qa-impact JSON>" : "--report <lane report>"} (a coordinator background job, never inside a worker turn)\n`);
        }
      }
      if (values.recordsLeft) process.stdout.write(`RECORDS-LEFT-TO-WRITER (${values.recordsRefusal})\n`);
      if (reuse?.why) process.stdout.write(`REUSE-NONE (${reuse.why}): every lane and every reviewer role runs again\n`);
      if (reuse) {
        const roles = reviewRolePlan(reuse.impact, reuse.request.graphImporters ?? null);
        process.stdout.write(`REVIEW-ROLES ${roles.affected.join(", ") || "none"} (the delta since ${reuse.boundary.slice(0, 12)} affects these; ${roles.reused.length ? `earlier clean reviews still hold for ${roles.reused.join(", ")}` : "no earlier review still holds"})\n`);
      }
      if (missing.length > 0 && allowsTargetedE2e(values.worktree)) {
        const hints = targetedE2eHints(values, missing);
        for (const line of hints.full) process.stdout.write(`${line}\n`);
        if (hints.targetable.length > 0) process.stdout.write(`TARGETED-E2E: this repository allows a targeted E2E lane in place of the full one for ${hints.targetable.join(", ")}; ${TARGETED_RECORD}\n`);
      }
      // An impact report can still drive focused work. Whole package lanes are considered at PR creation.
      try {
        const notice = packageLaneNotice(values.worktree, head);
        if (notice) process.stdout.write(`CI-NOT-RUN ${notice}\n`);
      } catch (error) {
        process.stdout.write(`CI-NOT-RUN could not check full package lanes: ${error.message}\n`);
      }
      process.stdout.write(`pre-pr lanes: ${lanes.length} lanes, ${missing.length} missing${notRun.length ? `, ${notRun.length} not run locally` : ""}${values["reuse-cache"] || values["reuse-unaffected"] ? `, ${covered.length + unaffected.length} cached` : ""} for changed-file scope ${selected.laneKey ?? "none"}\n`);
      return { exitCode: missing.length === 0 ? 0 : 1 };
    })();
    if (!sameSource(source, sourceIdentity(values.worktree))) throw new Error("worktree source changed while targeted graph evidence was checked");
    return checked.exitCode;
  }
  throw new Error("Usage: pre-pr-lanes.mjs run|witness|record|check ...");
}

/** The bound provider's lane report for this worktree, written to a scratch file in its Git folder for selectedScope. */
function withRepositoryLaneReport(worktree, use) {
  const recipe = providerDataOr(sessionBinding(worktree), "recipes", "verify", null)?.laneReport;
  if (!recipe) return use({});
  const installed = lstatSync(path.join(worktree, "node_modules"), { throwIfNoEntry: false })?.isDirectory();
  const [bin, ...args] = recipe.command;
  const run = installed ? spawnSync(bin, args, { cwd: worktree, encoding: "utf8", timeout: LANE_REPORT_MS, maxBuffer: 64 * 1024 * 1024 }) : null;
  if (run?.status !== 0) return use({ problem: `${recipe.command.join(" ")} ${installed ? "did not finish" : "needs installed dependencies"}` });
  const directory = mkdtempSync(path.join(path.dirname(recordsFile(worktree)), "vibe-lane-list-"));
  try {
    const report = path.join(directory, "report.txt");
    writeFileSync(report, run.stdout);
    return use({ report });
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

/**
 * The Markdown list of HEAD's lanes (lane-list.mjs). `matches` are lanes the caller already selected, and `runs` the
 * runs its evidence holds. Whatever cannot be read becomes a note in the list, never an error.
 */
export function commitLaneList(worktree, { report, impact, matches, runs = [], ...values } = {}) {
  const notes = [];
  const attempt = (what, read, fallback) => {
    try { return read(); } catch (error) {
      notes.push(`${what} could not be read (${error.message.split("\n")[0]}), so this list may be incomplete.`);
      return fallback;
    }
  };
  const head = git(worktree, ["rev-parse", "HEAD"]);
  return attempt("The commit's lanes", () => {
    const scope = (input) => selectedScope({ ...values, worktree, ...input });
    const selected = matches ? { lanes: matches.map(({ command }) => command) }
      : attempt("The lane selection", () => report || impact ? scope({ report, impact }) : withRepositoryLaneReport(worktree, (found) => {
        if (found.problem) notes.push(`The repository's lane report is missing (${found.problem}), so this list may be incomplete.`);
        return found.report ? scope(found) : { lanes: [] };
      }), { lanes: [] });
    const base = targetBase({ ...values, worktree });
    const ci = attempt("The package lanes", () => prCiLanes(worktree, head), { lanes: [] });
    const singles = [...(selected.changedTests || changedTestLanes(worktree, base, head) || []), ...(selected.readerLanes ?? fileReaderTestLanes(worktree, base, head))];
    const { treeSha256 } = committedSourceIdentity(worktree, head);
    const records = attempt("The lane records", () => readRecords(worktree), []);
    const verifyMerged = mergedMainRecordCheck(worktree, head);
    const evidence = runs.filter((run) => run?.commit === head && run.command)
      .map((run) => ({ command: run.command, head, source: { treeSha256 }, result: EVIDENCE_RESULT[run.status] ?? run.status, reason: run.reason, mainSha: run.mainSha, fromEvidence: true }));
    const owner = testScriptOwner(worktree, head);
    const tests = new Map(singles.map(({ name, command }) => [command, { file: name, ...owner(name) }]));
    const recorded = [...records.filter((record) => record.source?.treeSha256 === treeSha256), ...runs.filter((run) => run?.lane && run.commit === head && run.command)].map(({ command }) => command);
    const names = new Map(ci.lanes.map(({ name, command }) => [command, name]));
    const lanes = [...new Set([...selected.lanes, ...names.keys(), ...tests.keys(), ...recorded])]
      .map((command) => ({ command, name: names.get(command), test: tests.get(command) }));
    const identity = hasStagingE2eIdentity(worktree);
    const harness = hasDisplaylessElectronHarness();
    if (git(worktree, ["status", "--porcelain"])) notes.push("The worktree has uncommitted changes; the list covers the commit only.");
    return laneList({ worktree, head, lanes, workflowPath: ci.workflowPath, changedFiles: committedChangedFiles(worktree, base, head), notes,
      records: [...records, ...evidence], treeSha256,
      problemOf: (record) => record.fromEvidence ? null : record.ranOn?.mergedMain === undefined ? witnessProblem(record) : verifyMerged(record).problem,
      limitationOf: (command) => notRunLanes([command], [], { source: { head } }, { identity, harness, worktree })[0]?.reason.split("; ")[0] });
  }, undefined) ?? renderLaneList({ head, groups: [], notes });
}

function targetedLaneDecision(values, lanes, records) {
  const keys = ["targeted", "targeted-ruling-id", "targeted-ruling-source"];
  const branch = readSessionRecord(values.worktree)?.branch;
  const prior = branch && records.findLast((record) => record.rulingSelection?.branch === branch)?.rulingSelection;
  if (keys.every((key) => values[key] === undefined)) {
    if (!prior) return { left: [], id: null, source: null };
    values = { ...values, ...prior.options,
      ticket: values.ticket ?? prior.options.ticket, rulings: values.rulings ?? prior.options.rulings };
  }
  const useFullSelection = (found) => {
    policyAdvisory({ code: "LANE_TARGETED_RULING_UNVERIFIED", worktree: values.worktree, found,
      suggest: "use the full lane selection or cite a current dated ruling that covers the targeted lanes" });
    return { left: [] };
  };
  if (keys.some((key) => values[key] === undefined)) return useFullSelection("--targeted needs --targeted-ruling-id and --targeted-ruling-source");
  const source = values["targeted-ruling-source"];
  const evidence = { targetedTestsRuling: { id: values["targeted-ruling-id"], source } };
  const file = values[source];
  let text;
  try { if (file) text = readFileSync(file, "utf8"); } catch (error) { return useFullSelection(error.message); }
  const verified = targetedTestsRuling(evidence, { [source === "ticket" ? "ticketText" : "rulingsText"]: text });
  if (!verified.id) return useFullSelection(verified.problems.join("; ") || "the recorded ruling does not authorize a targeted lane selection");
  const pattern = new RegExp(values.targeted, "i");
  const kept = lanes.filter((lane) => pattern.test(lane));
  if (kept.length === 0) return useFullSelection("--targeted matched no lane named by the diff");
  const selection = branch ? { branch, options: { ...Object.fromEntries(keys.map(key => [key, values[key]])),
    [source]: path.resolve(file) } } : undefined;
  return { left: lanes.filter((lane) => !kept.includes(lane)), id: verified.id, source, selection };
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.exitCode = failScript(error, 2);
  }
}

/** `sha` when it exactly matches this clone's fetched remote default, even in a stack. */
export function verifiedMainCommit(worktree, sha) {
  if (!COMMIT.test(sha ?? "")) throw new Error("--main-sha must be a full 40-character commit SHA");
  const main = fetchedDefaultBranch((...args) => git(worktree, args), { useConfigured: false });
  if (!main) throw new Error("Could not resolve this clone's fetched default branch");
  if (sha !== main.oid) throw new Error(`--main-sha ${sha} is not this clone's exact fetched ${main.ref.replace(/^refs\/remotes\//, "")} ${main.oid}; compare runs on that commit`);
  return sha;
}

/** An unparsed comparison is usable only while both failing run witnesses still verify. */
function verifiedUnparsedMainComparison(record) {
  const compared = record.mainComparison;
  if (compared?.classification !== "unverified" || !COMMIT.test(compared.mainSha) || !compared.reason
    || !record.witness || !record.mainWitness?.witness) return false;
  if (witnessProblem(record) || witnessProblem({ ...record.mainWitness, command: record.command,
    head: compared.mainSha, source: compared.mainSource, result: "fail" })) return false;
  try {
    const branch = JSON.parse(readEvidence(record.witness.path, record.witness).text);
    const main = JSON.parse(readEvidence(record.mainWitness.witness.path, record.mainWitness.witness).text);
    return Number.isInteger(branch.exitCode) && branch.exitCode !== 0 && Number.isInteger(main.exitCode) && main.exitCode !== 0;
  } catch { return false; }
}
