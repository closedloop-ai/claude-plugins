// PreToolUse guard for Bash: `gh pr merge` (a merge, an enqueue or armed
// auto-merge) runs only on a pull request the signed-in account authored. An
// orchestrator once enqueued a teammate's pull request under the operator's
// account because a worker misattributed it.
//
// Another author's pull request is merged only after the operator approves
// it: rerun as `MERGE_AUTHOR_OK=<author login> gh pr merge ...`. When gh
// cannot answer, the guard stays silent and says why on stderr.
//
// The pull request is looked up in the repository gh itself will use: -R or
// --repo, then GH_REPO, then the directory the command runs in after its cd,
// pushd and env -C, and only then the session's. A directory it cannot prove
// is refused with a request for -R; guessing the session's repository once
// checked one repository's #413 against another's.
//
// A pull request whose diff touches the repository's UI paths
// (required-visual-qa.mjs) is merged only with visual QA findings for its
// current head, named inline: `VISUAL_QA_FINDINGS=<findings.json> gh pr merge
// ...`. A user-visible PR was reported ready to merge with no visual QA on any
// head.
//
// Changed test expectations with no source never stop a merge. They print one warning
// that the person sees, and the merge goes on.
//
// Runs from pre-tool-use.mjs. MERGE_GUARD_GH overrides the gh binary.

import { capturedJson } from "../lib/vibe/scripts/captured-json.mjs";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { bktPrAt, commandCalls, ghPrAt, UNKNOWN_VALUE } from "./command-calls.mjs";
import { shellArgumentSpelling } from "./command-segments.mjs";
import { deny, eventCwd } from "./hook-dispatch.mjs";
import { harnessActor } from "../lib/vibe/scripts/harness-identity.mjs";
import { isProviderBroken, parseLeadBinding, ProviderState, recordedBinding } from "../lib/vibe/scripts/provider.mjs";
import { declaresUiPaths, neverRendered, visualQaFindingsProblems, visualQaRequired, VISUAL_QA_STEP } from "../lib/vibe/scripts/required-visual-qa.mjs";
import { sessionDecisionTable } from "../lib/vibe/scripts/session-artifact-paths.mjs";
import { comparisonStoryReader, STORY_MODULE } from "../lib/vibe/scripts/validation-diff.mjs";
import { bitbucketCiDefinition, pipelineEvidenceProblem } from "../lib/vibe/scripts/bitbucket-ci.mjs";
import { gatePath } from "../lib/handoff/scripts/handoff-gate-check.mjs";
import { expectationRulings, mergeExpectationWarning } from "../lib/handoff/scripts/test-expectation-evidence.mjs";
import { fleetWriterRegistrations } from "../lib/vibe/scripts/capture-ledger.mjs";
import { checkoutCodeHost } from "../lib/vibe/scripts/code-host.mjs";
import { githubRepository } from "../lib/vibe/scripts/github-remote.mjs";
import { fleetCriticFindings, remoteCriticFindings } from "../lib/vibe/scripts/visual-critic-evidence.mjs";
import { read as readHelpers } from "../lib/fleet-orchestrator/scripts/helpers.mjs";
import { readConfig, resolveWorkDir } from "../lib/codex-fleet-monitor/scripts/work-dir.mjs";
import { visualQaException } from "../skills/handoff/scripts/rulings-check.mjs";
import { remoteWriterRead } from "../skills/fleet-orchestrator/scripts/writer-retirement.mjs";

const VALUE_FLAGS = new Set(["-R", "--repo", "-b", "--body", "-F", "--body-file", "-t", "--subject", "--match-head-commit", "-A", "--author-email"]);
const PULL_REQUEST_URL = /^https?:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/\d+(?:[/?#]|$)/;

/**
 * Each local `gh pr merge` in `command` run from `cwd`: `{ target, repo, allowed, cwd, byDirectory,
 * unresolved }`. `target` is null for the current branch's pull request; `repo` is the -R value,
 * else the GH_REPO gh will see, else null; `byDirectory` is whether gh takes the repository from
 * `cwd`; `unresolved` says why the repository cannot be told, or is null.
 */
export function mergeCalls(command, { cwd = process.cwd(), environment = process.env } = {}) {
  const calls = [];
  for (const call of commandCalls(command, cwd, { environment, expandEnvironment: false, trackArguments: true })) {
    if (call.unresolvedExecutable || call.remote) continue;
    const { words } = call;
    const at = ghPrAt(words, "merge");
    if (at < 0) continue;
    let target = null;
    let flagRepo;
    let targetProblem = null;
    let optionParsing = true;
    let disableAuto = false;
    const repoOption = (index, raw) => ({ raw: shellArgumentSpelling(raw), value: call.valueAt(index, raw) });
    for (let index = 1; index < words.length; index += 1) {
      if (index === at || index === at + 1) continue;
      if (optionParsing && words[index] === "--") { optionParsing = false; continue; }
      const [flag, inline] = words[index].split(/=(.*)/s);
      if (optionParsing && flag === "--disable-auto") disableAuto = inline === undefined || inline === "true";
      else if (optionParsing && VALUE_FLAGS.has(flag)) {
        let value = inline;
        if (value === undefined) {
          index += 1;
          value = words[index];
        }
        if (flag === "-R" || flag === "--repo") flagRepo = repoOption(index, value);
      } else if (optionParsing && /^-R.+/.test(words[index])) flagRepo = repoOption(index, words[index].slice(2));
      else if (index > at + 1 && (!optionParsing || !words[index].startsWith("-")) && target === null) {
        const resolved = call.valueAt(index);
        target = resolved ?? shellArgumentSpelling(words[index]);
        if (resolved === null) targetProblem = `the PR target ${target} cannot be resolved`;
      }
    }
    const localOverride = (name) => Object.hasOwn(call.env, name) && typeof call.exported[name] === "string" ? call.exported[name] : null;
    const selected = repository(call, flagRepo, target, environment);
    calls.push({ target, ...selected, unresolved: targetProblem ?? selected.unresolved,
      allowed: localOverride("MERGE_AUTHOR_OK"), findings: localOverride("VISUAL_QA_FINDINGS"), cwd: call.cwd, disableAuto });
  }
  return calls;
}

/**
 * The deny reason for `command` run from `cwd`, or null. `gh(args, { cwd })` returns gh's stdout
 * for a lookup run in `cwd`; `environment` is the session's; `binding` is the session's provider binding,
 * whose UI paths decide whether the pull request needs visual QA. `warn(line)` receives each merge's test expectation warning.
 */
export function mergeProblem(command, gh, { cwd, environment = process.env, binding = null, readRemote = readWriterHost, warn = () => {} }) {
  const calls = mergeCalls(command, { cwd, environment });
  if (calls.length === 0) return null;
  for (const call of calls) {
    const unresolved = call.unresolved ?? (call.byDirectory ? missingDirectory(call) : null);
    if (unresolved) {
      return `gh pr merge ${call.target ?? "for this branch"} refused: cannot tell which repository it targets (${unresolved}); rerun with -R <owner/repo>`;
    }
  }
  const me = gh(["api", "user", "--jq", ".login"], { cwd }).trim();
  for (const call of calls) {
    const target = [...(call.target ? [call.target] : []), ...(call.repo ? ["-R", call.repo] : [])];
    const args = ["pr", "view", ...target, "--json", "author,headRefName,baseRefOid,headRefOid,body,number"];
    const view = capturedJson(gh(args, { cwd: call.cwd }));
    const { author, headRefName } = view;
    if (author?.login && author.login !== me && call.allowed !== author.login) {
      return `pull request ${call.target ?? "for this branch"} is ${author.login}'s (branch ${headRefName}), not ${me}'s: never merge, enqueue or arm auto-merge on another author's pull request without asking the operator; once they approve, rerun as MERGE_AUTHOR_OK=${author.login} gh pr merge ...`;
    }
    // `--disable-auto` only turns auto-merge off, so it never needs visual QA findings; the author check still applies.
    if (call.disableAuto) continue;
    const visual = mergeVisualQaProblem(call, gh, binding, headRefName, environment, readRemote);
    if (visual) return visual;
    const { checkout, remote } = view.number ? headBranchCheckout(call, headRefName, environment) : {};
    const warning = remote ? mergeExpectationWarning(null, view, () => ({
      remoteGit: remoteMergeGit(remote, headRefName, view.headRefOid, readRemote),
      rulings: expectationRulings(null, () => [readFileSync(path.join(remote.program, "rulings.md"), "utf8")]),
    })) : mergeExpectationWarning(checkout ?? call.cwd, view);
    if (warning) warn(warning);
  }
  return null;
}

/**
 * Why `call` would merge a pull request that changes the repository's UI paths without visual QA findings for its
 * current head, or null. A file list that stays short after reading every page is treated as changing UI.
 */
function mergeVisualQaProblem(call, gh, binding, headBranch, environment, readRemote, bitbucket = null) {
  const { checkout, unresolved, remote } = headBranchCheckout(call, headBranch, environment);
  const name = bitbucket ? `Bitbucket PR #${call.target} merge` : `gh pr merge ${call.target ?? "for this branch"}`;
  if (unresolved) return `${name} refused: cannot resolve the registered checkout for the repository and head branch; retire the stale or duplicate writer row (board.mjs <orchDir> retire <writer> --reason <why>), or run the merge from the checkout that holds the head`;
  // Either side's UI paths require visual QA, whether the head's record is in a local checkout or on the writer's host.
  let { declaring, refusal } = declaringSides(name, binding, () => (checkout ? recordedBinding({ worktree: checkout }) : null));
  if (refusal || (!remote && declaring.length === 0)) return refusal ?? null;
  const args = ["pr", "view", ...(call.target ? [call.target] : []), ...(call.repo ? ["-R", call.repo] : []), "--json", "files,changedFiles,headRefOid,body"];
  let view;
  // Unlike the author check, a lookup failure refuses: a UI pull request must never merge unseen.
  try {
    if (bitbucket) {
      const paths = bitbucket.host.changedFiles(call.target);
      view = { ...bitbucket.pullRequest, files: paths.map(path => ({ path })), changedFiles: paths.length };
    } else view = capturedJson(gh(args, { cwd: call.cwd }));
  }
  catch (error) { return `${name} refused: visual QA cannot be checked because ${bitbucket ? "bkt" : "gh"} could not list the pull request's files (${String(error?.message ?? error).split("\n")[0]}); rerun when ${bitbucket ? "bkt" : "gh"} can answer`; }
  const { files, changedFiles, headRefOid, body } = view ?? {};
  let paths = Array.isArray(files) ? files.map((file) => file?.path).filter((file) => typeof file === "string") : [];
  let complete = Array.isArray(files) && Number.isInteger(changedFiles) && paths.length >= changedFiles;
  // gh pr view lists at most 100 files; a larger pull request is read page by page before it is judged.
  if (!complete && Number.isInteger(changedFiles)) {
    const listed = pagedFiles(call, gh, changedFiles);
    if (listed) [paths, complete] = [listed, true];
  }
  let gateWitness = checkout ? () => readFileSync(gatePath(checkout), "utf8") : null;
  let expected = checkout ? undefined : null;
  let git = checkout ? (...gitArgs) => execFileSync("git", ["-C", checkout, ...gitArgs],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 8 * 1024 * 1024, timeout: 15_000 }) : null;
  if (remote) {
    if (complete && paths.every(file => neverRendered(file))) return null;
    let recorded;
    try {
      ({ binding: recorded, expected, gateWitness, git } = remoteMergeEvidence(remote, headBranch, headRefOid, readRemote));
    } catch {
      return `${name} refused: visual QA cannot be checked from outside the remote writer checkout; run from its checkout`;
    }
    // A record that is no binding settles nothing.
    const settled = isBinding(recorded);
    ({ declaring, refusal } = declaringSides(name, binding, () => (settled || recorded?.state === ProviderState.Unprobed ? recorded : null)));
    if (refusal) return refusal;
    if (!settled && declaring.length === 0) {
      return `${name} refused: the remote writer's session record names no provider, so visual QA cannot be ruled out; run from its checkout`;
    }
  }
  let base = view?.baseRefOid;
  let baseRead = Boolean(base) || Boolean(bitbucket);
  const pullRequestBase = () => {
    if (baseRead) return base;
    baseRead = true;
    try {
      const refs = capturedJson(gh([...args.slice(0, -1), "baseRefOid,headRefOid"], { cwd: call.cwd }));
      if (refs?.headRefOid === headRefOid) base = refs.baseRefOid;
    } catch { /* Without a base, the original path verdict and the gate pass still decide. */ }
    return base;
  };
  if (complete && git && paths.some(file => STORY_MODULE.test(file))) pullRequestBase();
  const readStory = comparisonStoryReader(git, base, headRefOid);
  const excepted = () => operatorException(call, headBranch, headRefOid, environment);
  for (const side of declaring.length ? declaring : [binding]) {
    const verdict = complete ? visualQaRequired(side, paths, readStory)
      : { required: true, reason: "GitHub listed only part of its changed files, so it is treated as changing UI" };
    if (!verdict.required) continue;
    if (!call.findings) {
      if (excepted()) continue;
      const retry = bitbucket ? "code-host-cli.mjs merge --findings <findings.json>" : "VISUAL_QA_FINDINGS=<findings.json> gh pr merge ...";
      return `${name} refused: visual QA is required (${verdict.reason}); ${VISUAL_QA_STEP}, then rerun as ${retry} with findings for head ${headRefOid}`;
    }
    const check = (table) => visualQaFindingsProblems(path.resolve(call.cwd, call.findings), String(headRefOid ?? ""), null, side,
      { paths: verdict.paths, body: body ?? "", gateWitness, gateBranch: headBranch, ...table }, checkout, expected);
    // The gate's own record answers first. The decision table answers only while it is the one the PR head was committed with.
    let problems = check({ decisionTableWorktree: null });
    if (problems.length && checkout && tableOfCommit(checkout, git, headRefOid)) {
      problems = check({ decisionTableWorktree: checkout, base: knownCommit(git, pullRequestBase()), baseGit: git });
    }
    if (problems.length && !excepted()) return `${name} refused: visual QA is required (${verdict.reason}): ${problems.join("; ")}`;
  }
  return null;
}

/** Whether the program of the writer registered for this repository and branch records the operator's exception for `head`. */
function operatorException(call, branch, head, environment) {
  const repo = callRepository(call);
  return fleetWriterRegistrations(environment).some(({ program, writer }) => {
    if (writer.retiredAt || writer.branch !== branch || (repo && String(writer.repo ?? "").toLowerCase() !== repo)) return false;
    try { return Boolean(visualQaException(readFileSync(path.join(program, "rulings.md"), "utf8"), writer.tickets, head)); }
    catch { return false; }
  });
}

/** The lowercase `owner/repo` the merge names, or "" when it only names a pull request of its directory. */
function callRepository(call) {
  return String(call.repo ?? githubRepository(String(call.target ?? "").split("/pull/")[0]) ?? "")
    .replace(/^github\.com\//i, "").toLowerCase();
}

/** Whether `checkout` is at exactly `head` and its session decision table was last changed before that commit was made. */
function tableOfCommit(checkout, git, head) {
  try {
    if (git("rev-parse", "--verify", "HEAD").trim() !== head) return false;
    const table = sessionDecisionTable(realpathSync(checkout));
    if (realpathSync(table) !== table) return false;
    // A renamed folder keeps its files' times, so its own change time counts too.
    const { mtimeMs, ctimeMs } = statSync(table);
    const changed = Math.max(mtimeMs, ctimeMs, statSync(path.dirname(table)).ctimeMs);
    // Commit times are whole seconds, so a table saved in the commit's own second may be newer than the commit.
    return changed < Number(git("show", "-s", "--format=%ct", head).trim()) * 1000;
  } catch {
    return false;
  }
}

/** `sha` when the checkout holds that commit, else null, so a base it never fetched is not read as a wrong one. */
function knownCommit(git, sha) {
  if (!sha) return null;
  try {
    git("cat-file", "-e", `${sha}^{commit}`);
    return sha;
  } catch {
    return null;
  }
}

/** Every changed file of the pull request from the paginated files API, or null when that listing fails or comes up short. */
function pagedFiles(call, gh, changedFiles) {
  try {
    const { url } = capturedJson(gh(["pr", "view", ...(call.target ? [call.target] : []), ...(call.repo ? ["-R", call.repo] : []), "--json", "url"], { cwd: call.cwd })) ?? {};
    const pr = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(url ?? "");
    if (!pr) return null;
    const listed = String(gh(["api", "--paginate", `repos/${pr[1]}/${pr[2]}/pulls/${pr[3]}/files`, "--jq", ".[].filename"], { cwd: call.cwd }))
      .split("\n").filter(Boolean);
    return listed.length >= changedFiles ? listed : null;
  } catch {
    return null;
  }
}

/** Whichever of the session's binding and the head's recorded one declare UI paths, or the refusal when either cannot be read. */
function declaringSides(name, binding, recorded) {
  try { return { declaring: [binding, recorded()].filter(declaresUiPaths) }; } catch (error) {
    if (!isProviderBroken(error)) throw error;
    return { refusal: `${name} refused: visual QA cannot be checked because a provider cannot be read (${error.message})` };
  }
}

/** Whether a session record's provider names a bound provider or none. */
function isBinding(recorded) {
  try { return Boolean(parseLeadBinding(JSON.stringify(recorded))); } catch { return false; }
}

/** Read only from the fleet program's configured writer host. */
function readWriterHost(program, args) {
  return remoteWriterRead(readConfig(resolveWorkDir(program)).REMOTE_HOST, args);
}

function matchesRemote(config, repo) {
  return config.trim().split("\n").some((line) =>
    githubRepository(line.slice(line.indexOf(" ") + 1))?.toLowerCase() === repo.toLowerCase());
}

/** Read only from a registered checkout whose branch, head and repository match the PR. */
function remoteMergeGit({ program, writer }, branch, head, readRemote) {
  const git = (...args) => readRemote(program, ["git", "-C", writer.worktree, ...args]);
  if (git("branch", "--show-current") !== branch || git("rev-parse", "--verify", "HEAD") !== head
    || !matchesRemote(git("config", "--get-regexp", "^remote\\..*\\.url$"), writer.repo)) {
    throw new Error("registered checkout changed repository, branch or head");
  }
  return git;
}

/** Resolve the same remote acceptance and writer checkout that an on-host merge would use. */
function remoteMergeEvidence(remote, branch, head, readRemote) {
  const { program, writer } = remote;
  const read = args => readRemote(program, args);
  const git = remoteMergeGit(remote, branch, head, readRemote);
  const gitDir = git("rev-parse", "--absolute-git-dir");
  return {
    git,
    binding: JSON.parse(read(["jq", "-c", ".provider // null", path.join(gitDir, "vibe-session.json")])),
    expected: fleetCriticFindings(readHelpers(program), writer.worktree, head) ?? remoteCriticFindings(read, gitDir, head) ?? null,
    gateWitness: () => read(["cat", gatePath(writer.worktree, () => gitDir)]),
  };
}

/**
 * The checkout holding the PR head branch. Outside Git, recover it from an unambiguous registration for the
 * explicit repository and branch. The shared findings reader verifies its witness against the PR head.
 */
function headBranchCheckout(call, branch, environment) {
  if (!branch) return {};
  const repo = callRepository(call);
  const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
  const matchesRepo = (cwd) => {
    if (!repo) return true;
    try {
      if (call.kind === "bitbucket") {
        const target = checkoutCodeHost(cwd);
        return target.kind === "bitbucket" && target.repository.toLowerCase() === repo;
      }
      return matchesRemote(git(cwd, "config", "--get-regexp", "^remote\\..*\\.url$"), repo);
    } catch { return false; }
  };
  try {
    const listed = git(call.cwd, "worktree", "list", "--porcelain");
    const holder = listed.split(/\n\n+/).map((block) => ({ dir: /^worktree (.+)$/m.exec(block)?.[1], ref: /^branch (.+)$/m.exec(block)?.[1] }))
      .find((entry) => entry.dir && entry.ref === `refs/heads/${branch}`);
    if (holder && matchesRepo(holder.dir)) return { checkout: holder.dir };
  } catch { /* The merge command can name the repository from outside Git. */ }
  if (call.kind === "bitbucket") return { unresolved: true };
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return {};
  const candidates = new Set();
  const remote = new Map();
  let localRegistrations = 0;
  for (const { program, writer } of fleetWriterRegistrations(environment)) {
    if (writer.retiredAt || writer.branch !== branch
      || String(writer.repo ?? "").toLowerCase() !== repo || !path.isAbsolute(writer.worktree ?? "")) continue;
    if (writer.where === "remote") {
      remote.set(`${program}\0${writer.worktree}`, { program, writer });
      continue;
    }
    localRegistrations += 1;
    try {
      const checkout = realpathSync(writer.worktree);
      if (git(checkout, "branch", "--show-current").trim() === branch && matchesRepo(checkout)) candidates.add(checkout);
    } catch { /* A stale registration cannot supply the witness. */ }
  }
  if (candidates.size === 1 && remote.size === 0) return { checkout: [...candidates][0] };
  if (remote.size === 1 && localRegistrations === 0) return { remote: remote.values().next().value };
  return { unresolved: localRegistrations > 0 || remote.size > 0 };
}

/** Check authorship, visual QA, and required exact-head Pipelines before a Bitbucket merge. `warn(line)` receives its test expectation warning. */
export function bitbucketMergeProblem(host, { worktree, number, expectedHead, findings, environment = process.env, warn = () => {} }) {
  const pr = host.pullRequest(number);
  if (pr.state !== "OPEN") return `Bitbucket PR #${number} is ${pr.state}`;
  if (!expectedHead || pr.headRefOid !== expectedHead) return "The Bitbucket pull request head changed or no expected head was supplied";
  const actor = host.identity();
  if (!actor || !pr.author?.login) return "Could not verify the Bitbucket PR author and bkt identity";
  if (pr.author.login !== actor && environment.MERGE_AUTHOR_OK !== pr.author.login) {
    return `Bitbucket PR #${number} belongs to ${pr.author.login}. Get operator approval and set MERGE_AUTHOR_OK=${pr.author.login}`;
  }
  const call = { cwd: worktree, kind: "bitbucket", repo: host.repository, target: number, findings };
  const binding = recordedBinding({ worktree, conversation: harnessActor(environment)?.id ?? null });
  const problem = mergeVisualQaProblem(call, null, binding, pr.headRefName, environment, null, { host, pullRequest: pr })
    ?? pipelineEvidenceProblem(host, bitbucketCiDefinition(worktree, expectedHead), expectedHead, pr.headRefName, number);
  const warning = problem ? null : mergeExpectationWarning(worktree, pr);
  if (warning) warn(warning);
  return problem;
}

/** The PreToolUse result for a Bash call: a deny for a merge mergeProblem refuses, its warnings, or null. Throws when gh cannot answer. */
export function mergeGuard(event) {
  const command = event?.tool_input?.command;
  if (typeof command !== "string") return null;
  const cwd = eventCwd(event);
  if (commandCalls(command, cwd).some(call => bktPrAt(call.words, "merge") >= 0)) {
    return deny("Use code-host-cli.mjs merge from the Bitbucket checkout to verify the PR head and merge checks");
  }
  if (mergeCalls(command, { cwd }).length === 0) return null;
  // Every GH_REPO the command would see is passed as -R, so the session's must not override a directory lookup.
  const { GH_REPO: _sessionRepo, ...env } = process.env;
  const gh = (args, options) => execFileSync(process.env.MERGE_GUARD_GH || "gh", args, { cwd: options.cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20_000 });
  try {
    const warnings = [];
    const problem = mergeProblem(command, gh, { cwd, binding: recordedBinding({ worktree: cwd, conversation: event?.session_id ?? null }),
      warn: line => warnings.push(line) });
    if (problem) return deny(problem);
    // Codex shows the person only a systemMessage; context alone reaches just the agent in both harnesses.
    const text = warnings.join("\n");
    return text ? { systemMessage: text, context: text } : null;
  } catch (error) {
    if (!isProviderBroken(error)) throw error;
    return { ...deny(`gh pr merge refused: ${error.message}`), repairRequired: true };
  }
}

/** Where gh takes the repository from for one call: `{ repo, byDirectory, unresolved }`. */
function repository(call, flagRepo, target, environment) {
  const known = (repo) => ({ repo, byDirectory: false, unresolved: null });
  const unknown = (unresolved) => ({ repo: null, byDirectory: false, unresolved });
  if (call.substituted) return unknown("a command substitution in the gh command");
  if (flagRepo !== undefined) return flagRepo.value ? known(flagRepo.value) : unknown(`-R ${flagRepo.raw || "with no value"}`);
  const ghRepo = Object.hasOwn(call.exported, "GH_REPO") ? call.exported.GH_REPO : environment.GH_REPO;
  if (ghRepo === UNKNOWN_VALUE) return unknown("GH_REPO is set from a value the guard cannot read");
  if (ghRepo) return known(ghRepo);
  if (target !== null && PULL_REQUEST_URL.test(target)) return known(null);
  if (call.uncertainCwd) return unknown(`cd ${call.unresolvedTarget ?? "to an unknown directory"}`);
  return { repo: null, byDirectory: true, unresolved: null };
}

/** Why `call.cwd` cannot run gh, or null: a cd to a missing directory leaves gh elsewhere or not run. */
function missingDirectory(call) {
  try {
    return statSync(call.cwd).isDirectory() ? null : `${call.cwd} is not a directory`;
  } catch {
    return `${call.cwd} does not exist`;
  }
}
