// A vibe PR needs its current private handoff witness, or the operator's
// documented ticketed exception for a known handoff gate bug. Its diff also
// needs visual QA when it touches the repository's UI paths
// (required-visual-qa.mjs): the findings file the handoff gate bound into the
// witness must still be the same and cover the PR head. An override covers
// only the checks it names (`Vibe gate override: <ticket>: <check>[, <check>]:
// <reason>`); a bare one covers nothing and visual QA is never implied. A PR
// with 41 UI files once opened with no visual QA under an override given for
// unrelated tool false positives. A call that overrides head ownership or the
// session record has no gate witness, so it names its findings inline, as
// merge-guard.mjs reads them: `VISUAL_QA_FINDINGS=<findings.json> gh pr create ...`.
// Any new PR in scope needs whole-lane results or the user's decision for that head. A change to a registered refusing
// check needs that check replayed against real work (refusing-check-replay.mjs).
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { bktPrAt, commandCalls, ghPrAt, UNKNOWN_VALUE } from "./command-calls.mjs";
import { shellArgumentSpelling } from "./command-segments.mjs";
import { deny, eventCwd } from "./hook-dispatch.mjs";
import { inVibeSession } from "./foreground-guard.mjs";
import { incidentPublicationProblem } from "../skills/fleet-orchestrator/scripts/incident.mjs";
import { classifyDatabaseChange } from "../lib/handoff/scripts/database-change-gate.mjs";
import { databaseComparisonBase } from "../lib/handoff/scripts/database-publication.mjs";
import { gatePath, handoffGateProblem, resolvePrBase } from "../lib/handoff/scripts/handoff-gate-check.mjs";
import { cloudPrProblem } from "../lib/vibe/scripts/cloud-worker.mjs";
import { checkoutOrigin, isBitbucketRemote } from "../lib/vibe/scripts/code-host.mjs";
import { githubRepository } from "../lib/vibe/scripts/github-remote.mjs";
import { fetchedDefaultBranch } from "../lib/vibe/scripts/fetched-default.mjs";
import { upstreamBranchName } from "../lib/vibe/scripts/upstream-branch.mjs";
import { isProviderBroken, recordedBinding } from "../lib/vibe/scripts/provider.mjs";
import { assertIsolatedTestRead } from "../lib/vibe/scripts/test-state-isolation.mjs";
import { conversationSkill, hookRuntime } from "./hook-session-scope.mjs";
import { changedPaths, declaresUiPaths, visualQaFindingsProblems, visualQaRequired, VISUAL_QA_STEP } from "../lib/vibe/scripts/required-visual-qa.mjs";
import { deliveryPlacementProblem, deliveryRepository, fleetRowHasPullRequest } from "../lib/fleet-orchestrator/scripts/delivery-placement.mjs";
import { validChat, worktreePrograms } from "../lib/fleet-orchestrator/scripts/chat-binding.mjs";
import os from "node:os";
import { BodyFileError, OVERRIDE_CHECKS, overriddenChecks, readPrBodyFile } from "../lib/handoff/scripts/gate-override.mjs";
import { declaresPackageLanes, declaredWorkflowLanes, prCiLaneStatus } from "../lib/handoff/scripts/full-ci-check.mjs";
import { refusalReplayProblem } from "../lib/handoff/scripts/refusing-check-replay.mjs";
import { e2eGateProblems } from "../lib/handoff/scripts/e2e-gate-check.mjs";
import { nativeCiRecipe } from "../lib/handoff/scripts/native-lane-evidence.mjs";
import { prLaneLocalLimitation } from "../skills/vibe/scripts/pre-pr-lanes.mjs";
import { prCiDecision } from "../skills/vibe/scripts/session-questions.mjs";

const VIBE_BRANCH = "vibe/";
const overrideHint = (check) => `if every real check and review passed and known Vibe gate bugs are the only blocker (operator ruling 2026-11-08), add \`Vibe gate override: <ticket>[, <ticket>...]: ${check}: <reason>\` naming each bug ticket and the check it overrides to the PR body file`;
const LOCAL_RETRY = "run gh pr create on this machine from a checkout of the target repository so the guard can find the session that owns the head";
const LITERAL_CWD_RETRY = "cd to a literal checkout path, then run gh pr create";
const CLOUD_RETRY = "pass the handoff gate, then finish the cloud task with cloud-worker.mjs import, the independent review (Codex or Fable 5.2 for a Claude import, Claude for a Codex import) and refresh-import, and rerun gh pr create";
const PLAIN_GH_RETRY = "run gh pr create as a plain command, not inside nested shells, from a checkout of the target repository";
const PR_CREATE_DATA_OPTIONS = new Set(["--body", "-b", "--title", "-t", "--template", "-T",
  "--assignee", "-a", "--reviewer", "-r", "--label", "-l", "--milestone", "-m", "--project", "-p"]);

/** Whether a shell call opens a PR through GitHub CLI. */
export function createsPullRequest(command) {
  return prCreateCalls(command, process.cwd()).length > 0;
}

/** Resolve each PR call against its execution scope, so child cwd and variables cannot escape. */
export function prCreateCalls(command, initialCwd) {
  const calls = [];
  for (const call of commandCalls(command, initialCwd, { trackArguments: true })) {
    const { words, cwd, remote, uncertainCwd, unresolvedTarget, unresolvedExecutable } = call;
    if (unresolvedExecutable) {
      calls.push({ cwd, remote, uncertainCwd, unresolvedTarget, unresolvedExecutable });
      continue;
    }
    if (bktPrAt(words, "create") >= 0) {
      calls.push({ cwd, remote, uncertainCwd, nativeBitbucket: true, repositoryOverrides: [], head: null });
      continue;
    }
    const actionAt = Math.max(ghPrAt(words, "create"), ghPrAt(words, "new"));
    if (actionAt < 0) continue;
    let base = null;
    let bodyFile = null;
    let bodyArgumentProblem = null;
    let head = null;
    let title;
    const repositoryOverrides = [];
    const argumentProblems = new Map();
    const resolve = (name, index, raw) => {
      const value = call.valueAt(index, raw);
      if (value === null) argumentProblems.set(name, `${name} ${JSON.stringify(shellArgumentSpelling(raw) ?? "(missing)")}`);
      else argumentProblems.delete(name);
      return value;
    };
    const body = (index, raw) => {
      // Keep the diagnostic tied to the argument even when expansion produced no known path.
      const value = call.valueAt(index, raw);
      bodyArgumentProblem = value === "-" ? "standard input (-)" : value === null ? shellArgumentSpelling(raw) ?? "(missing)" : null;
      return value === "-" ? null : value;
    };
    for (let i = 1; i < actionAt; i += 1) {
      const word = words[i];
      if (word === "--repo" || word === "-R") repositoryOverrides.push(resolve("--repo", ++i, words[i]));
      else if (word.startsWith("--repo=")) repositoryOverrides.push(resolve("--repo", i, word.slice(7)));
      else if (/^-R.+/.test(word)) repositoryOverrides.push(resolve("--repo", i, word.slice(word.startsWith("-R=") ? 3 : 2)));
    }
    for (let i = actionAt + 2; i < words.length; i += 1) {
      const word = words[i];
      if (["--base", "-B", "--body-file", "-F", "--head", "-H", "--repo", "-R"].includes(word)) {
        const value = words[++i];
        if (word === "--base" || word === "-B") base = resolve("--base", i, value);
        else if (word === "--head" || word === "-H") head = resolve("--head", i, value) ?? "";
        else if (word === "--repo" || word === "-R") repositoryOverrides.push(resolve("--repo", i, value));
        else bodyFile = body(i, value);
      } else if (word.startsWith("--base=")) base = resolve("--base", i, word.slice(7));
      else if (word.startsWith("--body-file=")) bodyFile = body(i, word.slice(12));
      else if (word.startsWith("--head=")) head = resolve("--head", i, word.slice(7));
      else if (word.startsWith("--repo=")) repositoryOverrides.push(resolve("--repo", i, word.slice(7)));
      else if (/^-R.+/.test(word)) repositoryOverrides.push(resolve("--repo", i, word.slice(word.startsWith("-R=") ? 3 : 2)));
      else if (word === "--title" || word === "-t") title = words[++i];
      else if (word.startsWith("--title=")) title = word.slice(8);
      else if (PR_CREATE_DATA_OPTIONS.has(word)) i += 1;
      else {
        const attached = /^-([BFHt])(?:=(.*)|(.+))$/.exec(word);
        if (attached) {
          const value = attached[2] ?? attached[3];
          if (attached[1] === "B") base = resolve("--base", i, value);
          else if (attached[1] === "F") bodyFile = body(i, value);
          else if (attached[1] === "t") title = value;
          else head = resolve("--head", i, value);
        }
      }
    }
    const explicitRepository = repositoryOverrides.at(-1);
    repositoryOverrides.length = 0;
    if (explicitRepository !== undefined && explicitRepository !== "") repositoryOverrides.push(explicitRepository);
    else {
      // GH_REPO as gh will see it; a value the command line sets but the guard cannot read stays unproven.
      const environmentRepository = Object.hasOwn(call.exported, "GH_REPO") ? call.exported.GH_REPO : process.env.GH_REPO;
      if (environmentRepository === UNKNOWN_VALUE) repositoryOverrides.push(null);
      else if (typeof environmentRepository === "string" && environmentRepository !== "") repositoryOverrides.push(environmentRepository);
    }
    const inlineFindings = Object.hasOwn(call.env, "VISUAL_QA_FINDINGS") ? call.exported.VISUAL_QA_FINDINGS : null;
    calls.push({ cwd, base, head, title, bodyFile: bodyFile ? path.resolve(cwd, bodyFile) : null,
      findings: typeof inlineFindings === "string" && inlineFindings !== "" && inlineFindings !== UNKNOWN_VALUE ? path.resolve(cwd, inlineFindings) : null,
      repositoryOverrides, remote, uncertainCwd, unresolvedTarget, bodyArgumentProblem, argumentProblems: [...argumentProblems.values()] });
  }
  return calls;
}

/**
 * Whether a session-less PR from `cwd` is vibe work, judged by that worktree alone: null outside a
 * git repository, true on a vibe/ branch, else false. Other worktrees' session records never
 * decide, because an abandoned session keeps an `active` record indefinitely (PR #371 review: a
 * repository with any such record refused every scoped conversation's PRs in all its worktrees).
 */
export function vibeWorktree(cwd) {
  try { git(cwd, ["rev-parse", "--git-dir"]); }
  catch { return null; }
  try { return git(cwd, ["branch", "--show-current"]).startsWith(VIBE_BRANCH); }
  catch { return false; }
}

/** An explicit CLI or GH_REPO target must match the Git repository used for head proof. */
function repositoryMatches(cwd, overrides) {
  if (overrides.length === 0) return true;
  try {
    const actual = githubRepository(git(cwd, ["remote", "get-url", "origin"]))?.toLowerCase();
    if (!actual) return false;
    return overrides.every(value => {
      const selected = /^(?:github\.com\/)?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec(value ?? "");
      return selected?.[1].toLowerCase() === actual;
    });
  } catch { return false; }
}

/** The session record of a worktree: null without one, "corrupt" when unreadable. Reads files only. */
function worktreeRecord(worktree) {
  let gitDir = path.join(worktree, ".git");
  try {
    if (lstatSync(gitDir).isFile()) {
      const pointer = /^gitdir: (.+)$/m.exec(readFileSync(gitDir, "utf8"))?.[1]?.trim();
      if (!pointer) return null;
      gitDir = path.resolve(worktree, pointer);
    }
  } catch { return null; }
  const file = path.join(gitDir, "vibe-session.json");
  if (!existsSync(file)) return null;
  assertIsolatedTestRead(file);
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return "corrupt"; }
}

/** A marker for another branch cannot own this head; an unreadable selected marker stays uncertain. */
function worktreeHeadOwner(worktree, head) {
  const record = worktreeRecord(worktree);
  if (record === null) return head.startsWith(VIBE_BRANCH) ? { cwd: worktree } : { nonVibe: true };
  if (record === "corrupt" || typeof record !== "object") return { uncertain: true };
  if (record.branch === head || (record.branch === undefined && head.startsWith(VIBE_BRANCH))) return { cwd: worktree };
  if (typeof record.branch === "string") return head.startsWith(VIBE_BRANCH) ? { unownedVibe: true } : { nonVibe: true };
  return { uncertain: true };
}

/**
 * From inside a recorded session worktree, a head that contains the session's unmerged commits is
 * that session's work under any branch name. Session work is the worktree's HEAD and the recorded
 * branch's tip; merged means reachable from origin's default branch, and without that ref, work
 * past the record's `baseCommit` is unmerged.
 */
function carriesSessionWork(cwd, headCommit) {
  try {
    const record = worktreeRecord(git(cwd, ["rev-parse", "--show-toplevel"]));
    const tips = [git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"])];
    if (record && typeof record === "object" && typeof record.branch === "string") {
      try { tips.push(git(cwd, ["rev-parse", "--verify", `refs/heads/${record.branch}^{commit}`])); } catch { /* A renamed branch leaves HEAD. */ }
    }
    const main = defaultBranchCommit(cwd);
    const base = record && typeof record === "object" && /^[0-9a-f]{40}$/.test(record.baseCommit ?? "") ? record.baseCommit : null;
    return tips.some(tip => {
      if (main ? isAncestor(cwd, tip, main) : !base || base === tip) return false;
      return isAncestor(cwd, tip, headCommit);
    });
  } catch { return false; }
}

function defaultBranchCommit(cwd) {
  return fetchedDefaultBranch((...args) => git(cwd, args))?.oid ?? null;
}

function isAncestor(cwd, ancestor, descendant) {
  try { git(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]); return true; }
  catch { return false; }
}

/** Find the local worktree that owns the PR head, or prove a local non-Vibe branch has no owner. */
function prHeadTarget(cwd, head, repositoryOverrides) {
  if (!repositoryMatches(cwd, repositoryOverrides)) return null;
  const sessionCwd = inVibeSession(cwd);
  if (head === null) {
    // A session worktree's own PR is its session's work whatever its current branch is called.
    if (sessionCwd) return { cwd };
    try {
      const branch = git(cwd, ["branch", "--show-current"]);
      return branch ? worktreeHeadOwner(cwd, branch) : { cwd };
    } catch { return { cwd }; }
  }
  if (typeof head !== "string" || !head || head.startsWith("-") || head.includes(":")) return null;
  let target;
  let headCommit;
  try {
    git(cwd, ["check-ref-format", "--branch", head]);
    // `--head` may name the remote branch the worktree's branch is pushed to under another name (#438); it stands for
    // that local branch, so its owner and handoff gate are the local branch's.
    const local = localBranchExists(cwd, head) ? head : pushedUpstreamBranch(cwd, head) ?? head;
    try { headCommit = git(cwd, ["rev-parse", "--verify", `refs/heads/${local}^{commit}`]); }
    catch {
      if (head.startsWith(VIBE_BRANCH)) return null;
      const remoteHead = git(cwd, ["rev-parse", "--verify", `refs/remotes/origin/${head}^{commit}`]);
      return sessionCwd && carriesSessionWork(cwd, remoteHead) ? { cwd } : { nonVibe: true };
    }
    for (const entry of git(cwd, ["worktree", "list", "--porcelain"]).split(/\n\s*\n/)) {
      const worktree = /^worktree (.+)$/m.exec(entry)?.[1];
      if (!worktree) continue;
      if (entry.split("\n").includes(`branch refs/heads/${local}`)) { target = worktreeHeadOwner(worktree, local); break; }
      const record = worktreeRecord(worktree);
      if (record && typeof record === "object" && record.branch === local) { target = { uncertain: true }; break; }
    }
    target ??= local.startsWith(VIBE_BRANCH) ? { unownedVibe: true } : { nonVibe: true };
  } catch { return null; }
  if (target.nonVibe && sessionCwd && carriesSessionWork(cwd, headCommit)) return { cwd };
  return target;
}

function localBranchExists(cwd, branch) {
  try { git(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]); return true; }
  catch { return false; }
}

/**
 * The command worktree's current branch when `head` names its pushed upstream on origin: the branch tracks
 * `origin` with `refs/heads/<head>` and the fetched `refs/remotes/origin/<head>` exists. Otherwise null.
 */
function pushedUpstreamBranch(cwd, head) {
  try {
    const branch = git(cwd, ["branch", "--show-current"]);
    if (!branch) return null;
    if (upstreamBranchName(cwd, branch) !== head) return null;
    git(cwd, ["rev-parse", "--verify", `refs/remotes/origin/${head}^{commit}`]);
    return branch;
  } catch { return null; }
}

/**
 * Why the PR from `cwd` (head `head`, or the worktree's HEAD) to `base` lacks visual QA, or null: a diff under the
 * repository's UI paths needs the findings file the handoff gate in `witnessWorktree` bound, unchanged since, for
 * this head's tree; with no witness (an override path), the `inlineFindings` file the command names, read only with
 * `cwd`'s accepted visual-qa-critic record for the head. A diff the guard cannot read is treated as needing it.
 */
function prVisualQaProblem({ cwd, head = null, base, binding, witnessWorktree = null, inlineFindings = null, bodyFile }) {
  if (!declaresUiPaths(binding)) return null;
  const run = (...args) => git(cwd, args);
  let headCommit;
  let baseOid;
  let verdict;
  try {
    headCommit = run("rev-parse", "--verify", `${head ? prHeadRef(cwd, head) : "HEAD"}^{commit}`);
    baseOid = resolvePrBase(cwd, base, head).oid;
    verdict = visualQaRequired(binding, changedPaths(run, baseOid, headCommit));
  } catch {
    verdict = { required: true, reason: "the guard cannot read the PR diff, so it is treated as changing UI" };
  }
  if (!verdict.required) return null;
  let findings = null;
  let expected;
  try {
    const witness = witnessWorktree ? gatePath(witnessWorktree) : null;
    const saved = witness && existsSync(witness) ? JSON.parse(readFileSync(witness, "utf8")).visualQa?.findings : null;
    if (saved?.path) {
      expected = saved;
      findings = saved.path;
    }
  } catch {
    return `visual QA is required (${verdict.reason}): the handoff gate's visual QA findings could not be verified`;
  }
  if (!witnessWorktree) findings = inlineFindings;
  if (!findings) {
    return witnessWorktree
      ? `visual QA is required (${verdict.reason}): the handoff gate bound no visual QA findings; ${VISUAL_QA_STEP}, then rerun the handoff gate with --visual-qa`
      : `visual QA is required (${verdict.reason}): no visual QA findings were named; ${VISUAL_QA_STEP}, then rerun as VISUAL_QA_FINDINGS=<findings.json> gh pr create ... with findings for the PR head`;
  }
  const problems = headCommit ? visualQaFindingsProblems(findings, headCommit, run, binding,
    { paths: verdict.paths, body: bodyFile ? readPrBodyFile(bodyFile) : "", base: baseOid,
      criteriaOnly: true, gateWitness: gatePath(witnessWorktree ?? cwd), gateBranch: head ? pushedUpstreamBranch(cwd, head) ?? head : run("branch", "--show-current") },
    witnessWorktree ?? cwd, expected) : ["the PR head cannot be read"];
  return problems.length ? `visual QA is required (${verdict.reason}): ${problems.join("; ")}` : null;
}

/**
 * The new-PR lane decision, E2E witness and replay checks. Every head in scope reaches this gate. Records come from
 * the worktree whose HEAD is the PR head, or the command worktree when no checkout has that head.
 */
function prReadinessProblem(call, target, binding, event, home) {
  let headCommit;
  try { headCommit = git(call.cwd, ["rev-parse", "--verify", `${call.head ? prHeadRef(call.cwd, call.head) : "HEAD"}^{commit}`]); }
  catch {
    try {
      return call.host?.kind === "bitbucket" || declaresPackageLanes(call.cwd, "HEAD") || declaredWorkflowLanes(call.cwd, "HEAD")
        ? refuse("the PR head cannot be read to check its test lanes") : null;
    }
    catch { return null; }
  }
  const worktree = git(call.cwd, ["worktree", "list", "--porcelain"]).split(/\n\s*\n/)
    .find((entry) => entry.split("\n").includes(`HEAD ${headCommit}`))?.match(/^worktree (.+)$/m)?.[1] ?? target?.cwd ?? call.cwd;
  try {
    const bodyText = () => call.bodyFile ? readPrBodyFile(call.bodyFile) : "";
    const { problem, missing } = prCiLaneStatus(worktree, headCommit, { bodyText, binding, branch: call.head ?? undefined });
    const base = () => resolvePrBase(call.cwd, call.base, call.head).oid;
    const check = (name, run) => {
      try { return [run()].flat().filter(Boolean); }
      catch (error) { return [`${name} could not be checked: ${error.message}`]; }
    };
    const scope = { base, head: headCommit, bodyText, binding };
    const outstanding = [problem, ...check("e2e runs", () => e2eGateProblems(worktree, scope)),
      ...check("refusing-check replays", () => refusalReplayProblem(worktree, scope))].filter(Boolean);
    if (missing.length) {
      const { choice, question, transcriptUnavailable } = prCiDecision({ worktree, head: headCommit, lanes: missing, home,
        chat: validChat(event.session_id), transcript: event.transcript_path, runtime: hookRuntime(event),
        localLimitation: (lane) => prLaneLocalLimitation(lane, worktree) });
      if (choice !== "open") {
        const lanes = missing.map(({ kind, name, command }) => kind === "package" ? command : name).join(", ");
        let next = "Wait for the user's recorded reply.";
        if (choice === "run") next = "The user chose to run the missing checks.";
        if (transcriptUnavailable) next = "Retry from the chat with a readable transcript to record the user's choice.";
        const firstPackage = missing.find(({ kind }) => kind === "package");
        const native = firstPackage && nativeCiRecipe(worktree, binding ?? undefined);
        const guidance = [
          native && `Run ${native.command} with a receipt-capable repository runner. For a separate clone, use pre-pr-lanes.mjs native-import with that run receipt.`,
          firstPackage
            ? `For a forced package lane, run full-ci-check.mjs report for the lane report, then node pre-pr-lanes.mjs run --worktree <worktree> --head ${headCommit} --report <lane report> --command '${firstPackage.command}'.`
            : "Use full-ci-check.mjs report for the run commands.",
        ].filter(Boolean).join(" ");
        const result = refuse([`CI decision required for ${headCommit.slice(0, 12)}. Missing witnessed checks: ${lanes}. ${next} ${guidance}`, ...outstanding].join("\n"));
        return question ? { ...result, systemMessage: question } : result;
      }
    }
    return outstanding.length ? refuse(outstanding.join("\n")) : null;
  } catch (error) {
    if (error instanceof BodyFileError) return refuse(error.message);
    return refuse(`the PR head's CI workflow runs, e2e runs and refusing-check replays could not be checked: ${error.message}`);
  }
}

/** The local ref `head` stands for: its local branch, else the local branch pushed under that name, else origin's. */
function prHeadRef(cwd, head) {
  if (localBranchExists(cwd, head)) return `refs/heads/${head}`;
  const local = pushedUpstreamBranch(cwd, head);
  return local ? `refs/heads/${local}` : `refs/remotes/origin/${head}`;
}

/** A Vibe-named head the guard cannot resolve stays refused rather than falling back to the command cwd. */
function vibeNamedHead(head) {
  return typeof head === "string" && head.split(":").at(-1).startsWith(VIBE_BRANCH);
}

/** Refuse PR publication in a vibe session without the final handoff witness. */
export function prCreateGuard(event, home = os.homedir()) {
  const command = event?.tool_input?.command;
  if (typeof command !== "string") return null;
  return checkPublication(event, prCreateCalls(command, eventCwd(event)), home);
}

/** Apply the same publication gates to a repository-bound host CLI operation. */
export function hostPublicationGate(host, { worktree, head, base, title, bodyFile, findings }) {
  return checkPublication({ cwd: worktree }, [{
    cwd: worktree, head, base, title, bodyFile, findings, repositoryOverrides: [], host,
  }], os.homedir());
}

function checkPublication(event, calls, home) {
  if (calls.length === 0) return null;
  const startingCwd = eventCwd(event);
  const targets = calls.map(call => call.remote || call.uncertainCwd || call.unresolvedExecutable
    ? null : prHeadTarget(call.cwd, call.head, call.repositoryOverrides));
  const recorded = inVibeSession(startingCwd) || vibeWorktree(startingCwd) === true ||
    calls.some(call => !call.remote && !call.uncertainCwd &&
      (inVibeSession(call.cwd) || vibeWorktree(call.cwd) === true)) ||
    targets.some(target => target?.uncertain ||
      (target?.cwd && (inVibeSession(target.cwd) || vibeWorktree(target.cwd) === true)));
  const scope = conversationSkill(event, home);
  if (!scope && !recorded && !calls.some(call => call.host)) {
    for (const call of calls) {
      const problem = incidentPrCheck(call);
      if (problem) return problem;
    }
    return null;
  }
  const placement = (call, worktree) => {
    try {
      return deliveryPlacementProblem({ content: call.bodyFile ? readPrBodyFile(call.bodyFile) : "", operation: "pull-request",
        repository: call.host?.repository ?? deliveryRepository(call.cwd), chat: validChat(event.session_id), worktree,
        ...(call.host?.kind === "bitbucket" ? { isOpenPullRequest: (_, number) => {
          try { return call.host.pullRequest(number).state === "OPEN"; } catch { return null; }
        } } : {}) });
    } catch (error) {
      if (error instanceof BodyFileError) return error.message;
      throw error;
    }
  };
  for (const [index, call] of calls.entries()) {
    if (call.nativeBitbucket || (!call.host && !call.remote && !call.uncertainCwd && isBitbucketRemote(checkoutOrigin(call.cwd)))) {
      return deny("Use env-ctl.mjs pr from the Bitbucket checkout to verify the PR handoff");
    }
    if (call.unresolvedExecutable) {
      if (call.remote || call.uncertainCwd || inVibeSession(call.cwd) || vibeWorktree(call.cwd) === true) {
        return refuse(`${call.unresolvedExecutable} in ${call.cwd}`, PLAIN_GH_RETRY);
      }
      continue;
    }
    if (call.remote) return refuse("remote or unresolved shell cwd cannot prove a local vibe handoff gate", LOCAL_RETRY);
    if (call.uncertainCwd) {
      return refuse(`unresolved shell cwd ${call.unresolvedTarget ?? "unknown"} from ${call.cwd} cannot prove a local vibe handoff gate`, LITERAL_CWD_RETRY);
    }
    if (call.bodyArgumentProblem !== null && call.bodyArgumentProblem !== undefined) {
      return refuse(`PR body-file ${JSON.stringify(call.bodyArgumentProblem)} could not be read as a resolved file`, "pass one literal readable path to --body-file or -F, then rerun gh pr create");
    }
    if (call.argumentProblems?.length) return refuse(`${call.argumentProblems.join(", ")} could not be resolved`, LOCAL_RETRY);
    let target = targets[index];
    if (!target && !vibeNamedHead(call.head)) {
      // An unresolvable non-Vibe head (remote-only, a fork, another repository) is judged by the
      // command worktree, as before head resolution existed.
      if (inVibeSession(call.cwd)) target = { cwd: call.cwd };
      else if (vibeWorktree(call.cwd) === false) continue;
    }
    const chat = validChat(event?.session_id);
    const creatingPullRequest = !fleetRowHasPullRequest({ cwd: target?.cwd ?? call.cwd, branch: call.head, chat });
    if (creatingPullRequest) {
      const incident = incidentPrCheck(call);
      if (incident) return incident;
    }
    const readiness = creatingPullRequest
      ? prReadinessProblem(call, target, recordedBinding({ worktree: call.cwd, conversation: event?.session_id ?? null, home }), event, home)
      : null;
    const report = (...checks) => {
      const refusals = [readiness, ...checks].filter(Boolean);
      if (!refusals.length) return null;
      const [first, ...rest] = refusals;
      return { ...first, reason: [first.reason, ...rest.map(({ reason }) => reason.replace(/^gh pr create refused: /, ""))].join("\n") };
    };
    if (target?.nonVibe) {
      if (readiness) return readiness;
      continue;
    }
    let covered;
    try { covered = overriddenChecks(call.bodyFile ? readPrBodyFile(call.bodyFile) : "", recordedBinding({ worktree: call.cwd, conversation: event?.session_id ?? null, home })); }
    catch (error) {
      if (isProviderBroken(error)) throw error;
      if (error instanceof BodyFileError) return refuse(error.message, "pass one literal readable path to --body-file or -F, then rerun gh pr create");
      throw error;
    }
    const override = (check) => covered.has(check);
    const missingVisualQa = (worktree, head, witnessWorktree = null) => {
      if (override(OVERRIDE_CHECKS.VisualQa)) return null;
      const problem = prVisualQaProblem({ cwd: worktree, head, base: call.base, witnessWorktree, inlineFindings: call.findings, bodyFile: call.bodyFile,
        binding: recordedBinding({ worktree, conversation: event?.session_id ?? null, home }) });
      return problem ? refuse(problem, overrideHint(OVERRIDE_CHECKS.VisualQa)) : null;
    };
    const missingPlacement = () => {
      if (!scope && worktreeRecord(target?.cwd ?? call.cwd)?.status !== "active") return null;
      const problem = placement(call, target?.cwd ?? call.cwd);
      return problem ? refuse(problem, "record where the work will be delivered before opening a pull request") : null;
    };
    if (target?.unownedVibe || target?.uncertain) {
      if (override(OVERRIDE_CHECKS.HeadOwnership)) {
        const problem = report(missingPlacement(), missingVisualQa(call.cwd, call.head));
        if (problem) return problem;
        continue;
      }
      return report(refuse(target.unownedVibe ? "no vibe session record for the PR head branch" : "PR head ownership cannot be verified", overrideHint(OVERRIDE_CHECKS.HeadOwnership)));
    }
    if (!target) return report(refuse("PR head branch cannot be proved local and unrelated to a vibe session", LOCAL_RETRY));
    if (!inVibeSession(target.cwd)) {
      if (vibeWorktree(target.cwd) === false) {
        if (readiness) return readiness;
        continue;
      }
      if (override(OVERRIDE_CHECKS.SessionRecord)) {
        const problem = report(missingPlacement(), missingVisualQa(target.cwd, call.head));
        if (problem) return problem;
        continue;
      }
      return report(refuse("no vibe session record in the command worktree", overrideHint(OVERRIDE_CHECKS.SessionRecord)));
    }
    // Cloud import readiness, its own rerun of the handoff gate included, is a separate protection the override does not clear.
    const cloudProblem = cloudPrProblem(target.cwd, { base: call.base, bodyFile: call.bodyFile, title: call.title });
    const problem = handoffGateProblem(target.cwd, { base: call.base, bodyFile: call.bodyFile, title: call.title, creatingPullRequest });
    const waiver = override(OVERRIDE_CHECKS.HandoffGate);
    const database = problem && waiver ? databaseHandoffRefusal(target.cwd, call.base, problem) : null;
    const handoff = problem && !waiver
      ? refuse(problem, `run the final handoff gate on the published source, or ${overrideHint(OVERRIDE_CHECKS.HandoffGate)}`) : database;
    // Without a passing handoff witness, verify inline visual findings separately.
    const blocked = report(cloudProblem ? refuse(cloudProblem, CLOUD_RETRY) : null, handoff,
      missingPlacement(), missingVisualQa(target.cwd, null, problem ? null : target.cwd));
    if (blocked) return blocked;
  }
  return null;
}

// The general handoff override does not opt a database change out of the database review.
function databaseHandoffRefusal(worktree, base, handoff) {
  try {
    const read = (...args) => git(worktree, args);
    const head = read("rev-parse", "--verify", "HEAD^{commit}");
    const target = resolvePrBase(worktree, base).oid;
    const changes = classifyDatabaseChange({ worktree, base: databaseComparisonBase(read, target, head), head }).changes;
    return changes.length ? refuse(handoff, "pass the database handoff checks on the published head") : null;
  } catch (error) {
    return refuse(`database handoff could not be verified: ${error.message}`, "verify the PR refs and rerun the handoff gate");
  }
}

function incidentPrCheck(call) {
  if (!call.cwd || call.remote || call.uncertainCwd) return null;
  try {
    const ref = call.head ? prHeadRef(call.cwd, call.head) : "HEAD";
    if (!worktreePrograms(call.cwd).length && !call.head) return null;
    const head = git(call.cwd, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
    const checkout = call.head ? git(call.cwd, ["worktree", "list", "--porcelain"]).split(/\n\s*\n/)
      .find(entry => entry.split("\n").includes(`branch ${ref}`))?.match(/^worktree (.+)$/m)?.[1] ?? call.cwd : call.cwd;
    if (!worktreePrograms(checkout).length) return null;
    const result = incidentPublicationProblem(checkout, head, call.base);
    return result ? refuse(result, "run incident.mjs hotfix from the owning program") : null;
  } catch (error) {
    return worktreePrograms(call.cwd).length
      ? refuse(`incident preflight could not be checked: ${error.message}`, "verify deployment refs and run incident.mjs hotfix")
      : null;
  }
}

/** Every vibe-gating refusal names a supported way forward, so a tooling bug never leaves only a manual step. */
function refuse(reason, retry) {
  return deny(retry ? `gh pr create refused: ${reason}; ${retry}` : `gh pr create refused: ${reason}`);
}

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}
