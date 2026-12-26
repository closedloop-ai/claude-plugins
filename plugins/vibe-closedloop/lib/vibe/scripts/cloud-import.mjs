// The receiving half of a cloud dispatch (cloud-worker.mjs): bring a completed result into the Vibe worktree (by
// `import`, or by git with `import-from-git`), complete a receipt from its verified cloud commit when poll could not
// (`complete-from-commit`), and verify the import witness for PR progression.
// Handoff and independent review coverage are advisory. cloud-worker.mjs re-exports every entry point here and owns the CLI.

import { branchName, defaultBranchName } from "./fetched-default.mjs";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { firstLine } from "./captured-json.mjs";
import { readSessionRecord } from "./session-record.mjs";
import { untrackedTicket } from "./recorded-ticket.mjs";
import { readReviewReceipts, gatePath, handoffGateProblem } from "../../handoff/scripts/handoff-gate-check.mjs";
import { decisionTableProblems } from "../../handoff/scripts/decision-table-gate.mjs";
import { REVIEW_ROLES, reviewReceiptProblems, verifiedReviewModel } from "../../handoff/scripts/review-receipts.mjs";
import { provenanceProblem } from "./cloud-repository.mjs";
import { claudeRunState, TERMINAL, validationCommandKey, validationReceiptName } from "./cloud-receipts.mjs";
import { writeAtomic } from "./owned-state.mjs";
import { policyAdvisory } from "./policy-advisory.mjs";
import { FABLE_REVIEW_MODELS, isDefaultClaudeReviewModel } from "./review-models.mjs";
import { CloudSetupError } from "./cloud-environment.mjs";
import { findRun } from "./cloud-validation-admission.mjs";
import { worktreePrograms } from "../../fleet-orchestrator/scripts/chat-binding.mjs";
import { exactOperatorRuling } from "../../../skills/handoff/scripts/rulings-check.mjs";
import { committedSourceIdentity, sameSource, sourceIdentity, validSourceIdentity } from "./tested-head.mjs";
import { COMMAND_MS, MAX_WALL_MS, dispatchResultBranch, evidencePath, git, gitDir, hydrateCloudRequest, importWitnessPath, readReceipt, receiptPath, requestDigest, requireVibeSession,
  runCommand, saveReceipt, sha256, verifyRepository } from "./cloud-worker.mjs";
import { isSafeResultBranch } from "./cloud-branch.mjs";
import { keepCommits } from "./cloud-commits.mjs";
import { reportResultCommits } from "./cloud-result-commit.mjs";
import { verifyAuthor } from "./cloud-identity.mjs";
import { isAncestor } from "./git-inventory.mjs";

function requireClean(worktree) {
  if (git(worktree, ["status", "--porcelain"])) throw new Error("Vibe worktree must be clean before cloud import");
}

/** Import the cloud delta as local uncommitted changes for Vibe's normal commit and gate, or with `keep` as its own commits. */
export function importResult(request, receipt, { run = runCommand, gitRead = git, keep = false } = {}) {
  const record = requireVibeSession(request.worktree, request.ticket);
  request = hydrateCloudRequest(request, { requireCurrentSource: false });
  verifyRepository(request.worktree, request.repository);
  if (receipt.status !== "completed" || receipt.provider !== request.provider) throw new Error("completed matching cloud task receipt is required");
  const saved = JSON.parse(readFileSync(receiptPath(request.worktree, request.ticket), "utf8"));
  if (!isDeepStrictEqual(saved, receipt) || receipt.requestDigest !== requestDigest(request) || !/^[a-f0-9]{64}$/.test(receipt.requestDigest ?? "")) throw new Error("cloud import requires the exact completed dispatch receipt");
  if (existsSync(importWitnessPath(request.worktree))) throw new Error("cloud result was already imported into this Vibe session");
  requireClean(request.worktree);
  // Receipts from before 1.1.246 recorded no base branch, and their Codex runs started at the local HEAD.
  if (request.provider === "codex" && !receipt.baseBranch && receipt.baseCommit !== dispatchHead(request)) {
    throw new Error("cloud result base differs from the requested commit");
  }
  const branch = verifiedCloudBranch(request, receipt, { run, gitRead });
  const result = { commit: branch.tip, diffSha256: sha256(branch.patch) };
  reportResultCommits(request.worktree, branch.commits, receipt.skippedHooks);
  if (keep) {
    const merge = gitRead(request.worktree, ["rev-list", "--merges", "--max-count=1", `${branch.base}..${branch.tip}`]);
    if (merge) throw new Error(`cloud commit ${merge} is a merge, which cannot be kept as one commit; import without --keep-commits`);
    const from = gitRead(request.worktree, ["rev-parse", "HEAD"]);
    const commits = keepCommits(request.worktree, branch.commits, record.operator);
    try {
      writeImportWitness(request, receipt, result, { commits });
      return { ...importedResult(request, gitRead), changed: gitRead(request.worktree, ["diff", "--name-status", from, "HEAD"]), commits };
    } catch (error) {
      // Without its evidence the import did not happen: the branch and files go back to where they were.
      gitRead(request.worktree, ["reset", "--quiet", "--keep", from]);
      rmSync(importWitnessPath(request.worktree), { force: true });
      throw error;
    }
  }
  const applied = spawnSync("git", ["-C", request.worktree, "apply", "--index", "-"], { cwd: request.worktree, input: branch.patch, encoding: "utf8", timeout: COMMAND_MS, maxBuffer: 8 * 1024 * 1024 });
  if (applied.status !== 0) throw new Error(`cloud result diff did not apply: ${firstLine(applied.stderr || applied.error?.message)}`);
  writeImportWitness(request, receipt, result);
  return importedResult(request, gitRead);
}

/** Write the witness the PR guard reads for an imported cloud result; `extra` says how it was brought in when not by `import`. */
function writeImportWitness(request, receipt, result, extra = {}) {
  const witness = {
    schema: "vibe.cloud-import/1", ticket: request.ticket, provider: request.provider, taskId: receipt.taskId,
    runId: receipt.runId ?? null, sessionId: receipt.sessionId ?? null, requestDigest: receipt.requestDigest,
    receiptSha256: sha256(readFileSync(receiptPath(request.worktree, request.ticket))), result,
    importedSource: sourceIdentity(request.worktree), importedAt: new Date().toISOString(), ...extra,
  };
  writeFileSync(importWitnessPath(request.worktree), `${JSON.stringify(witness, null, 2)}\n`, { mode: 0o600, flag: "wx" });
}

// The reviews that count as independent of a Claude writer, as the import tells them and the check below requires them.
const CLAUDE_IMPORT_REVIEW = "Codex, Opus or explicitly opted-in Fable";

/** What an import reports: the changed files, the witness and the handoff step that comes next. */
function importedResult(request, gitRead) {
  const tableProblems = decisionTableProblems(request.worktree);
  return { provider: request.provider, worktree: request.worktree, changed: gitRead(request.worktree, ["status", "--short"]), witness: importWitnessPath(request.worktree),
    handoff: { decisionTableCurrent: tableProblems.length === 0, decisionTableProblems: tableProblems },
    next: tableProblems.length ? "Reconcile the session decision table against the imported code before handoff."
      : `Run Vibe handoff, the independent review (${CLAUDE_IMPORT_REVIEW} for a Claude import, Claude for a Codex import) and full local lanes before ready or PR.` };
}

/**
 * This run's cloud branch, fetched and checked: it holds at least one commit and starts at the commit the dispatch
 * recorded, however far the base branch has moved since. A receipt with no recorded base uses the merge base with
 * `baseFrom`. Returns the tip, its commits (oldest first) and the binary diff from the base.
 */
function verifiedCloudBranch(request, receipt, { run, gitRead, baseFrom = "HEAD" }) {
  const branch = receipt.resultBranch ?? request.branch;
  if (receipt.resultBranch && branch !== dispatchResultBranch(request.branch, receipt.requestDigest, receipt.replacesRun, receipt.resultNonce)) {
    throw new Error(`cloud branch ${branch} is not the one this run was given`);
  }
  const ref = `refs/remotes/origin/${branch}`;
  const fetched = run("git", ["-C", request.worktree, "fetch", "origin", `refs/heads/${branch}:${ref}`], { cwd: request.worktree, timeout: COMMAND_MS });
  if (fetched.status !== 0) throw new Error(`cloud branch fetch failed: ${firstLine(fetched.stderr || fetched.error?.message)}`);
  const tip = gitRead(request.worktree, ["rev-parse", ref]);
  const recorded = receipt.baseCommit ?? receipt.completedFrom?.base;
  const base = recorded ?? gitRead(request.worktree, ["merge-base", baseFrom, ref]);
  if (recorded && !isAncestor(request.worktree, base, tip)) throw new Error("cloud branch did not start at the requested commit");
  requireRecordedStart(request.worktree, { base, tip, run, gitRead,
    baseBranch: branchName(receipt.baseBranch ?? defaultBranchName((...args) => gitRead(request.worktree, args), { useConfigured: false })) });
  const commits = gitRead(request.worktree, ["rev-list", "--reverse", "--topo-order", `${base}..${ref}`]).split("\n").filter(Boolean);
  if (commits.length < 1) throw new Error(`cloud branch ${branch} has no commits after ${base}`);
  // The bytes stay as they are: a text file need not be UTF-8.
  const patch = run("git", ["-C", request.worktree, "diff", "--binary", base, ref], { cwd: request.worktree, timeout: COMMAND_MS, encoding: "buffer" });
  if (patch.status !== 0 || !patch.stdout.length) throw new Error("cloud branch has no readable diff");
  return { branch, base, tip, commits, patch: patch.stdout };
}

/** Refuse a result built on later base commits: its diff would carry other people's work as this job's. */
function requireRecordedStart(worktree, { baseBranch, base, tip, run, gitRead }) {
  const ref = `refs/remotes/origin/${baseBranch}`;
  const fetched = run("git", ["-C", worktree, "fetch", "--quiet", "origin", `+refs/heads/${baseBranch}:${ref}`], { cwd: worktree, timeout: COMMAND_MS });
  if (fetched.status !== 0 && !/couldn't find remote ref/i.test(fetched.stderr)) {
    throw new Error(`could not read base branch ${baseBranch} from origin: ${firstLine(fetched.stderr || fetched.error?.message)}`);
  }
  let fork;
  // When origin deleted the base, its last fetched commit still shows a later start.
  try { fork = gitRead(worktree, ["merge-base", ref, tip]); }
  catch { return; }
  if (fork !== base && fork !== tip && isAncestor(worktree, base, fork)) {
    throw new Error(`cloud branch started at ${fork} of ${baseBranch}, not the requested commit ${base}`);
  }
}

/** The local HEAD recorded with the request's cloud evidence, before dispatch: a merge base taken with it stays put when the result is brought in. */
function dispatchHead(request) {
  return JSON.parse(readFileSync(evidencePath(request.worktree, request.evidenceSha256), "utf8")).source.head;
}

/** A state change asked for without --confirm: what it would do, changing nothing; the CLI exits non-zero on it. */
export function unconfirmed(action, plan) {
  return { confirmRequired: true, action, changed: false, wouldChange: plan, next: `rerun ${action} with --confirm to make this change` };
}

// A receipt whose task may have finished without poll seeing it: no recorded status (the poll stopped on this machine),
// still running, overdue, or abandoned by a probe.
const COMPLETABLE = new Set([undefined, "pending", "queued", "running", "in_progress", "overdue", "abandoned"]);

/**
 * Mark a Claude cloud receipt completed from its commit when poll could not: the cloud branch's tip is exactly
 * `commit`, it passes import's base check, and the receipt belongs to this request.
 */
export function completeFromCommit(request, { commit, confirm = false, run = runCommand, gitRead = git, now = Date.now } = {}) {
  requireVibeSession(request.worktree, request.ticket);
  request = hydrateCloudRequest(request, { requireCurrentSource: false });
  verifyRepository(request.worktree, request.repository);
  if (request.provider !== "claude") throw new Error("complete-from-commit reads a Claude cloud branch; a Codex task completes through poll");
  if (!/^[a-f0-9]{40}$/.test(commit ?? "")) throw new Error("--commit <the full 40-character commit SHA> is required");
  const receipt = readReceipt(request.worktree, request.ticket);
  if (receipt.requestDigest !== requestDigest(request) || receipt.provider !== request.provider) throw new Error("cloud receipt belongs to another request");
  if (!COMPLETABLE.has(receipt.status)) throw new Error(`cloud receipt is ${receipt.status}; only a running, overdue or abandoned receipt completes from its commit`);
  if (existsSync(importWitnessPath(request.worktree))) throw new Error("cloud result was already imported into this Vibe session");
  const branch = verifiedCloudBranch(request, receipt, { run, gitRead, baseFrom: dispatchHead(request) });
  if (branch.tip !== commit) throw new Error(`cloud branch ${branch.branch} is at ${branch.tip}, not ${commit}; complete from the commit the branch holds`);
  const completed = { ...receipt, status: "completed", finishedAt: new Date(now()).toISOString(),
    completedFrom: { commit, branch: branch.branch, base: branch.base, priorStatus: receipt.status ?? null } };
  delete completed.abandonedAt;
  delete completed.missingResult;
  delete completed.followupFailed;
  if (!confirm) return unconfirmed("complete-from-commit", { receipt: receiptPath(request.worktree, request.ticket), from: receipt.status ?? null, to: "completed", completedFrom: completed.completedFrom });
  saveReceipt(request.worktree, request.ticket, completed);
  return completed;
}

/**
 * Record a completed Claude result the writer already brought in by git: the worktree's diff from the base equals
 * `commit`'s diff from it, and `commit` is the verified cloud branch tip. Writes the witness `import` writes.
 */
export function importFromGit(request, receipt, { commit, confirm = false, run = runCommand, gitRead = git } = {}) {
  requireVibeSession(request.worktree, request.ticket);
  request = hydrateCloudRequest(request, { requireCurrentSource: false });
  verifyRepository(request.worktree, request.repository);
  if (request.provider !== "claude") throw new Error("import-from-git reads a Claude cloud branch; a Codex result imports through import");
  if (!/^[a-f0-9]{40}$/.test(commit ?? "")) throw new Error("--commit <the full 40-character commit SHA> is required");
  if (receipt.requestDigest !== requestDigest(request) || receipt.provider !== request.provider) throw new Error("cloud receipt belongs to another request");
  if (receipt.status !== "completed") throw new Error(`cloud receipt is ${receipt.status ?? "still running"}; record the completion first (poll, or complete-from-commit --commit ${commit})`);
  if (existsSync(importWitnessPath(request.worktree))) throw new Error("cloud result was already imported into this Vibe session");
  // The base the commit's diff is read from: the one the dispatch or complete-from-commit recorded, else the merge base with the
  // dispatch-time HEAD, which bringing the commit in by git does not move.
  const branch = verifiedCloudBranch(request, receipt, { run, gitRead, baseFrom: dispatchHead(request) });
  const base = branch.base;
  if (branch.tip !== commit) throw new Error(`cloud branch ${branch.branch} is at ${branch.tip}, not ${commit}`);
  const local = run("git", ["-C", request.worktree, "diff", "--binary", base], { cwd: request.worktree, timeout: COMMAND_MS, encoding: "buffer" });
  if (local.status !== 0) throw new Error(`worktree diff failed: ${firstLine(local.stderr || local.error?.message)}`);
  if (sha256(local.stdout) !== sha256(branch.patch)) throw new Error(`the worktree's diff from ${base} is not ${commit}'s diff; bring in exactly that commit (staged or committed) and nothing else`);
  const result = { commit, diffSha256: sha256(branch.patch) };
  if (!confirm) return unconfirmed("import-from-git", { witness: importWitnessPath(request.worktree), base, result });
  reportResultCommits(request.worktree, branch.commits, receipt.skippedHooks);
  writeImportWitness(request, receipt, result, { importedBy: "git" });
  return importedResult(request, gitRead);
}

/** Each handoff review receipt's harness, the model its trace proves (null when unproven) and its session identities. */
function reviewRuntimes(worktree) {
  const handoff = JSON.parse(readFileSync(gatePath(worktree), "utf8"));
  const receipts = readReviewReceipts(handoff.receipts);
  const source = sourceIdentity(worktree);
  const reusableRoles = new Set(handoff.reviewCarry ?? []);
  const reports = [];
  const problems = [];
  for (const receipt of receipts) {
    if (!REVIEW_ROLES.includes(receipt.role)) continue;
    const verification = reviewReceiptProblems([receipt], source, { worktree, roles: [receipt.role], reusableRoles });
    if (verification.problems.length) {
      problems.push(...verification.problems);
      continue;
    }
    const model = verifiedReviewModel(receipt);
    reports.push({ runtime: receipt.runtime, model, optedIn: FABLE_REVIEW_MODELS.includes(model)
      && verifiedReviewModel(receipt, { requireOptIn: true }) === model, identities: [receipt.sessionId, receipt.workerId].filter(Boolean) });
  }
  if (!reports.length && problems.length) throw new Error(problems.join("; "));
  return reports;
}

/** Every identity the session's persistent writer has had, so its own review never counts as independent. */
function writerIdentities(worktree) {
  const file = path.join(gitDir(worktree), "vibe-writer.json");
  if (!existsSync(file)) return [];
  const ledger = JSON.parse(readFileSync(file, "utf8"));
  return [ledger.workerId, ...(ledger.migrations ?? []).map((item) => item?.previous?.workerId)].filter(Boolean);
}

/** Recognize evidence from a different writer identity under the shared reviewer model policy. */
function independentReviewProblem(worktree, provider, reviews) {
  const writer = new Set(writerIdentities(worktree));
  const found = reviews(worktree).filter((review) => !(review.identities ?? []).some((identity) => writer.has(identity)));
  if (provider !== "claude") return found.some((review) => review.runtime === "claude"
    && (!FABLE_REVIEW_MODELS.includes(review.model) || review.optedIn === true)) ? null : "independent Claude review is missing";
  const accepted = found.some((review) => review.runtime === "codex" || (review.runtime === "claude"
    && (isDefaultClaudeReviewModel(review.model) || (review.optedIn === true && FABLE_REVIEW_MODELS.includes(review.model)))));
  return accepted ? null : `independent ${CLAUDE_IMPORT_REVIEW} review is missing`;
}

/** Report missing publication evidence while leaving provider and source identity checks to the caller. */
function cloudHandoffEvidence(worktree, provider, { base, bodyFile, title, gate, reviews, priorGate }) {
  const advisories = [];
  let handoffGateSha256;
  const warn = (code, found, suggest) => advisories.push(policyAdvisory({ code, found, suggest, worktree }));
  try {
    const problem = gate(worktree, { base, bodyFile, title });
    if (problem) warn("CLOUD_HANDOFF_EVIDENCE", problem, "record handoff evidence for the current source when available");
    else {
      handoffGateSha256 = sha256(readFileSync(gatePath(worktree)));
      if (priorGate && priorGate !== handoffGateSha256) {
        warn("CLOUD_HANDOFF_EVIDENCE", "handoff evidence changed since import refresh", "refresh the import witness with the current handoff evidence");
      }
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    warn("CLOUD_HANDOFF_EVIDENCE", "handoff gate has not passed", "record handoff evidence for the current source when available");
  }
  let reviewProblem;
  try { reviewProblem = independentReviewProblem(worktree, provider, reviews); }
  catch (error) {
    reviewProblem = error?.code === "ENOENT" ? "independent review evidence is missing"
      : `independent review evidence could not be verified: ${firstLine(error.message)}`;
  }
  if (reviewProblem) warn("CLOUD_INDEPENDENT_REVIEW", reviewProblem, "capture independent review evidence for the current source when available");
  return { handoffGateSha256, advisories };
}

/** The import tree can be committed locally without changing its content identity. */
function matchesImportSource(worktree, witness, source) {
  if (witness.reviewedSource) return sameSource(witness.reviewedSource, source);
  const imported = witness.importedSource;
  return imported.treeSha256 === source.treeSha256
    && (imported.head === source.head || git(worktree, ["merge-base", imported.head, source.head]) === imported.head);
}
function importMatchesReceipt(witness, receipt, ticket, receiptBytes) {
  return receipt.status === "completed" && witness.schema === "vibe.cloud-import/1" && witness.ticket === ticket
    && witness.provider === receipt.provider && witness.taskId === receipt.taskId && witness.requestDigest === receipt.requestDigest
    && witness.runId === (receipt.runId ?? null) && witness.sessionId === (receipt.sessionId ?? null)
    && witness.receiptSha256 === sha256(receiptBytes) && /^[a-f0-9]{64}$/.test(witness.result?.diffSha256 ?? "")
    && (receipt.provider !== "claude" || /^[a-f0-9]{40}$/.test(witness.result?.commit ?? ""))
    && validSourceIdentity(witness.importedSource);
}

/**
 * Remove the exact Claude result ref witnessed by import. The receipt and
 * witness retain the retry target, and the lease protects later ref updates.
 */
export function cleanImportedResultBranch(request, receipt, { run = runCommand, repository = verifyRepository } = {}) {
  if (!["claude", "codex"].includes(receipt?.provider) || !existsSync(importWitnessPath(request.worktree))) return null;
  const branch = receipt.resultBranch;
  if (branch !== dispatchResultBranch(request.branch, receipt.requestDigest, receipt.replacesRun, receipt.resultNonce) ||
      // The run's own nonce in the name proves this dispatch created it; a name without one keeps the original pattern.
      !(/^[0-9a-f]{32}$/.test(receipt.resultNonce ?? "") ? isSafeResultBranch(branch) : /^(?:cloud|codex-cloud)\/[a-z0-9][a-z0-9-]*$/.test(branch))) return null;
  const dispatchRepository = receipt.resultRepository ?? request.repository;
  if (!dispatchRepository) return { branch, status: "pending", reason: "the dispatch did not record its repository" };
  let commit;
  try {
    const witness = JSON.parse(readFileSync(importWitnessPath(request.worktree), "utf8"));
    const receiptBytes = readFileSync(receiptPath(request.worktree, request.ticket));
    if (!isDeepStrictEqual(receipt, JSON.parse(receiptBytes.toString("utf8"))) ||
      !importMatchesReceipt(witness, receipt, request.ticket, receiptBytes)) return null;
    commit = witness.result.commit;
    return removeResultRef(request, { branch, commit, dispatchRepository, run, repository,
      changedTip: "the remote tip differs from the imported commit" });
  } catch {
    return { branch, commit, status: "pending", reason: commit
      ? "could not reach the verified dispatch repository" : "could not read the dispatch receipt and import witness" };
  }
}

function removeResultRef(request, { branch, commit, dispatchRepository, run, repository, changedTip }) {
  const remote = `https://github.com/${repository(request.worktree, dispatchRepository)}.git`;
  const ref = `refs/heads/${branch}`;
  const gitRemote = (...args) => run("git", ["-C", request.worktree, ...args], { cwd: request.worktree, timeout: COMMAND_MS });
  const pending = (reason) => ({ branch, commit, status: "pending", reason });
  const observed = gitRemote("ls-remote", "--exit-code", "--refs", remote, ref);
  if (observed.status === 2) return { branch, commit, status: "removed" };
  if (observed.status !== 0) return pending("could not read the remote result ref");
  const [tip, name, ...rest] = observed.stdout.trim().split("\t");
  if (name !== ref || rest.length || !/^[0-9a-f]{40}$/.test(tip)) return pending("could not verify the remote result ref");
  if (commit && tip !== commit) return pending(changedTip);
  commit = tip;
  const removed = gitRemote("push", `--force-with-lease=${ref}:${commit}`, remote, `:${ref}`);
  return removed.status === 0 ? { branch, commit, status: "removed" } : pending("the leased result ref deletion failed");
}

/**
 * Clean a discarded Claude attempt only after its provider run stops publishing.
 * Legacy names carry no ownership proof. A failed delete retains the observed tip for retry.
 */
export function cleanUnimportedResultBranch(request, receipt, { remote, run = runCommand, repository = verifyRepository } = {}) {
  if (receipt.provider !== "claude" || receipt.requestDigest !== requestDigest(request)) return null;
  if (receipt.branchCleanup?.status === "removed") return receipt.branchCleanup;
  const { resultBranch: branch, resultNonce: nonce, resultRepository: dispatchRepository } = receipt;
  const commit = receipt.branchCleanup?.commit ?? null;
  const pending = (reason) => ({ branch, commit, status: "pending", reason });
  if (!/^[0-9a-f]{32}$/.test(nonce ?? "") || branch !== dispatchResultBranch(request.branch, receipt.requestDigest, receipt.replacesRun, nonce)) {
    return pending("the dispatch has no owned result ref");
  }
  if (!dispatchRepository) return pending("the dispatch did not record its repository");
  try {
    const deadline = Date.now() + 3000;
    const read = (action, input) => {
      const timeout = deadline - Date.now();
      if (timeout <= 0) throw new Error("cleanup provider read timed out");
      return remote(action, input, { timeout, retryTimeouts: false });
    };
    const live = findRun(read, receipt.routineId, receipt.runId ?? receipt.taskId, receipt.sessionId);
    // A fresh read can report completed while the backing cloud session is still running.
    if (!live || !TERMINAL.has(claudeRunState(live).status)) return pending("the provider run has no confirmed terminal state");
  } catch {
    return pending("could not verify the provider run state");
  }
  try {
    return removeResultRef(request, { branch, commit, dispatchRepository, run, repository,
      changedTip: "the remote tip differs from the prior cleanup attempt" });
  } catch {
    return pending("could not reach the verified dispatch repository");
  }
}

/** Return cloud evidence proven to belong to the recorded merged PR, ready for archival. */
export function importedBranchState(worktree, ticket, head) {
  const witnessFile = importWitnessPath(worktree);
  const receiptFile = ticket ? receiptPath(worktree, ticket) : null;
  if (!existsSync(witnessFile) && !(receiptFile && existsSync(receiptFile))) return [];
  if (!receiptFile || !existsSync(witnessFile)) throw new Error("Branch move needs the prior cloud dispatch and import witness together.");
  const receiptBytes = readFileSync(receiptFile);
  const witness = JSON.parse(readFileSync(witnessFile, "utf8"));
  if (!importMatchesReceipt(witness, JSON.parse(receiptBytes), ticket, receiptBytes)
    || !validSourceIdentity(witness.reviewedSource) || !sameSource(witness.reviewedSource, committedSourceIdentity(worktree, head))) {
    throw new Error("Branch move cannot archive cloud evidence for a different pull request head.");
  }
  return [receiptFile, witnessFile];
}

/**
 * Verify the worktree's completed import, immutable dispatch request and completed exact-result lane receipt.
 * Imported work can proceed to local handoff for this ticket without granting a human placement override.
 */
export function verifyCloudImportPlacement(worktree, ticket, requestFile, laneReceiptName) {
  requireVibeSession(worktree, ticket);
  const read = (file) => {
    if (!lstatSync(file).isFile()) throw new Error("cloud import placement evidence must be a regular file");
    return JSON.parse(readFileSync(file, "utf8"));
  };
  const request = hydrateCloudRequest(read(requestFile), { requireCurrentSource: false });
  if (path.resolve(request.worktree) !== path.resolve(worktree) || request.ticket !== ticket) {
    throw new Error("cloud import placement request belongs to another worktree or ticket");
  }
  const receiptBytes = readFileSync(receiptPath(worktree, ticket));
  const receipt = JSON.parse(receiptBytes);
  const witness = read(importWitnessPath(worktree));
  if (requestDigest(request) !== receipt.requestDigest || !importMatchesReceipt(witness, receipt, ticket, receiptBytes)) {
    throw new Error("cloud import placement witness differs from the completed dispatch request");
  }
  const current = sourceIdentity(worktree);
  const reviewed = witness.reviewedSource && sameSource(current, witness.reviewedSource);
  if (!sameSource(current, witness.importedSource) && !reviewed) throw new Error("cloud import placement witness is stale for the worktree");
  const commit = witness.result.commit ?? (reviewed ? current.head : null);
  if (!/^[a-f0-9]{40}$/.test(commit ?? "") || !/^cloud-validate-[a-f0-9]{12}-[a-f0-9]{12}\.json$/.test(laneReceiptName ?? "")) {
    throw new Error("cloud import placement needs the canonical exact-result validation receipt name");
  }
  const laneReceipt = read(path.join(gitDir(worktree), laneReceiptName));
  const report = laneReceipt.validationReport;
  const repository = verifyRepository(worktree, request.repository);
  const laneKeys = Array.isArray(report?.lanes) ? report.lanes.map(({ command }) => typeof command === "string" ? validationCommandKey(command) : null) : [];
  const required = request.validationCommands.map(validationCommandKey);
  if (laneReceipt.status !== "completed" || !laneReceipt.taskId || laneReceipt.commit !== commit
    || !/^[a-f0-9]{64}$/.test(laneReceipt.requestDigest ?? "") || validationReceiptName(commit, laneReceipt.requestDigest) !== laneReceiptName
    || report?.commit !== commit || report.repository !== repository || provenanceProblem(report.provenance, { repository, commit })
    || !report.passed || !laneKeys.length || !report.lanes.every((lane) => lane.passed === true && lane.exitCode === 0)
    || !isDeepStrictEqual(laneReceipt.laneKeys, laneKeys) || required.some((key) => !laneKeys.includes(key))) {
    throw new Error("cloud import placement lane receipt does not prove the imported commit and requested validation lanes");
  }
  return { worktree: path.resolve(worktree), requestFile: path.resolve(requestFile), laneReceiptName, taskId: receipt.taskId };
}

/** Refresh the exact-source witness when handoff evidence exists, preserving usable imports without it. */
export function refreshImportWitness(worktree, { bodyFile, title, base = defaultBranchName((...args) => git(worktree, args)), gate = handoffGateProblem, reviews = reviewRuntimes } = {}) {
  const record = readSessionRecord(worktree);
  const ticket = record?.liveTicket ?? untrackedTicket(worktree, record);
  if (!ticket) throw new Error("cloud import requires a Vibe ticket");
  requireVibeSession(worktree, ticket);
  const witness = JSON.parse(readFileSync(importWitnessPath(worktree), "utf8"));
  const receiptFile = receiptPath(worktree, ticket);
  const receiptBytes = readFileSync(receiptFile);
  const receipt = JSON.parse(receiptBytes);
  if (!importMatchesReceipt(witness, receipt, ticket, receiptBytes)) throw new Error("cloud import witness does not match the completed provider result");
  const current = sourceIdentity(worktree);
  verifyAuthor(worktree, current.head, record.operator);
  const { handoffGateSha256, advisories } = cloudHandoffEvidence(worktree, witness.provider, { base, bodyFile, title, gate, reviews });
  if (!sameSource(current, sourceIdentity(worktree)) || (!handoffGateSha256 && !matchesImportSource(worktree, witness, current))) {
    throw new Error("cloud import witness is stale for the current source");
  }
  if (!handoffGateSha256) return { ...witness, advisories };
  const updated = { ...witness, reviewedSource: current, handoffGateSha256, reviewedAt: new Date().toISOString() };
  writeAtomic(importWitnessPath(worktree), updated);
  return { ...updated, advisories };
}

/** Check cloud result identity and report advisory handoff coverage. */
export function cloudPrProblem(worktree, { base = defaultBranchName((...args) => git(worktree, args)), bodyFile, title, gate = handoffGateProblem, reviews = reviewRuntimes, advisories = [] } = {}) {
  try {
    const record = readSessionRecord(worktree);
    const ticket = record?.liveTicket ?? untrackedTicket(worktree, record);
    if (!ticket) return existsSync(importWitnessPath(worktree)) || readdirSync(gitDir(worktree)).some((file) => /^cloud-worker-.+\.json$/.test(file)) ? "cloud result has no recorded Vibe ticket" : null;
    const receiptFile = receiptPath(worktree, ticket);
    const witnessFile = importWitnessPath(worktree);
    if (!existsSync(receiptFile) && !existsSync(witnessFile)) return null;
    requireVibeSession(worktree, ticket);
    if (!existsSync(receiptFile)) return "cloud import witness has no matching dispatch receipt";
    const receiptBytes = readFileSync(receiptFile);
    const receipt = JSON.parse(receiptBytes);
    if (!existsSync(witnessFile)) {
      const retired = receipt.status === "abandoned" && receipt.errorCode === CloudSetupError.RunNotCreated
        && Number.isFinite(Date.parse(receipt.uncreatedVerifiedAt)) && canVerifyUncreatedDispatch(receipt);
      if (!retired) advisories.push(policyAdvisory({ code: "CLOUD_IMPORT_UNVERIFIED", worktree,
        found: "the cloud task has no imported source witness",
        suggest: "import the matching cloud task before claiming its changes or validation" }));
      return null;
    }
    const witness = JSON.parse(readFileSync(witnessFile, "utf8"));
    if (!importMatchesReceipt(witness, receipt, ticket, receiptBytes)) return "cloud import witness does not match the completed provider result";
    const current = sourceIdentity(worktree);
    if (!matchesImportSource(worktree, witness, current)) return "cloud import witness is stale for the current source; refresh after handoff";
    verifyAuthor(worktree, current.head, record.operator);
    advisories.push(...cloudHandoffEvidence(worktree, receipt.provider, { base, bodyFile, title, gate, reviews,
      priorGate: witness.handoffGateSha256 }).advisories);
    if (!sameSource(current, sourceIdentity(worktree))) return "cloud import witness is stale for the current source; refresh after handoff";
    return null;
  } catch (error) { return `cloud PR readiness could not be verified: ${firstLine(error?.message ?? error)}`; }
}

/** An acknowledgement naming only a session can precede creation of an actual provider run. */
function canVerifyUncreatedDispatch(receipt) {
  return receipt.provider === "claude" && !receipt.logFetched && !receipt.commit && !receipt.remoteStatus
    && typeof receipt.routineId === "string" && receipt.routineId.length > 0
    && /^cse_[A-Za-z0-9]+$/.test(receipt.sessionId ?? "") && receipt.sessionId === receipt.runId && receipt.runId === receipt.taskId;
}

/** Use the owning fleet board and its original operator quotation. */
function hasKeepLocalRuling(worktree, ticket) {
  const programs = worktreePrograms(worktree);
  if (programs.length !== 1) return false;
  const [program] = programs;
  const board = JSON.parse(readFileSync(path.join(program, "board.json"), "utf8"));
  const decision = board.placements?.[ticket];
  if (decision?.placement !== "cloud" || decision.imported || !decision.keepLocal) return false;
  const rulings = path.join(program, "rulings.md");
  return existsSync(rulings) && exactOperatorRuling(readFileSync(rulings, "utf8"), {
    quote: decision.keepLocal.reason, source: decision.keepLocal.source, ticket,
  });
}

/** Retire an abandoned acknowledgement after checking its provider, Git result branch and board ruling.
 * Requests take the worktree and ticket, plus the original dispatch inputs for a legacy receipt without its branch.
 */
export function retireUncreatedDispatch(request, { confirm = false, remote, now = Date.now } = {}) {
  const { worktree, ticket } = request;
  requireVibeSession(worktree, ticket);
  const file = receiptPath(worktree, ticket);
  const bytes = readFileSync(file, "utf8");
  const receipt = JSON.parse(bytes);
  if (receipt.status !== "abandoned" || !canVerifyUncreatedDispatch(receipt) || existsSync(importWitnessPath(worktree))) {
    throw new Error("only an abandoned acknowledgement with no cloud result can be retired as uncreated");
  }
  if (!hasKeepLocalRuling(worktree, ticket)) policyAdvisory({ code: "CLOUD_KEEP_LOCAL_UNRECORDED", worktree,
    found: "the abandoned acknowledgement has no keep-local ruling on its board",
    suggest: "record the placement decision on the board; check the provider and exact result branch before retirement" });
  const run = findRun((action, payload) => {
    const response = remote(action, payload);
    if (!Array.isArray(response?.data)) throw new Error("the provider did not return a run inventory");
    return response;
  }, receipt.routineId, receipt.runId, receipt.sessionId);
  if (run) throw new Error("the provider lists this dispatch; keep its cloud import protection");
  const startedAt = Date.parse(receipt.startedAt);
  if (!Number.isFinite(startedAt) || now() - startedAt < MAX_WALL_MS) throw new Error("the provider could still create this run within its dispatch window");
  try {
    remote("get_run_log", { session_id: receipt.sessionId });
    throw new Error("the provider still recognizes this cloud session; keep its cloud import protection");
  } catch (error) {
    if (error?.httpStatus !== 404) throw error;
  }
  let branch = receipt.resultBranch;
  if (!branch) {
    const original = hydrateCloudRequest(request, { requireCurrentSource: false });
    if (original.provider !== receipt.provider || requestDigest(original) !== receipt.requestDigest) throw new Error("retiring a legacy dispatch requires its original request");
    verifyRepository(worktree, original.repository);
    branch = original.branch;
  }
  if (!isSafeResultBranch(branch)) throw new Error("cannot verify the abandoned dispatch's cloud result branch");
  if (git(worktree, ["ls-remote", "--refs", "origin", `refs/heads/${branch}`])) throw new Error("the cloud result branch exists; keep its cloud import protection");
  if (!confirm) return unconfirmed("retire-uncreated", { receipt: file, errorCode: CloudSetupError.RunNotCreated });
  if (readFileSync(file, "utf8") !== bytes || existsSync(importWitnessPath(worktree))) throw new Error("the cloud dispatch changed during verification");
  const retired = { ...receipt, errorCode: CloudSetupError.RunNotCreated, uncreatedVerifiedAt: new Date(now()).toISOString() };
  saveReceipt(worktree, ticket, retired);
  return retired;
}

/** Return readiness for the matching provider result with any handoff coverage advisories. */
export function readyForPr(request, { bodyFile, title, gate = handoffGateProblem, reviews = reviewRuntimes, receiptReader = (worktree, ticket) => existsSync(receiptPath(worktree, ticket)) ? readReceipt(worktree, ticket) : null } = {}) {
  const record = requireVibeSession(request.worktree, request.ticket);
  request = hydrateCloudRequest(request, { requireCurrentSource: false });
  verifyRepository(request.worktree, request.repository);
  const receipt = receiptReader(request.worktree, request.ticket);
  const advisories = [];
  if (receipt && (receipt.provider !== request.provider || receipt.requestDigest !== requestDigest(request))) {
    throw new Error("cloud receipt belongs to another request");
  }
  if (receipt?.status !== "completed") advisories.push(policyAdvisory({ code: "CLOUD_PR_UNVERIFIED", worktree: request.worktree,
    found: "the completed cloud receipt is missing", suggest: "resume the matching cloud request and import its result before claiming cloud coverage" }));
  const problem = cloudPrProblem(request.worktree, { bodyFile, title, gate, reviews, advisories });
  if (problem) throw new Error(problem);
  return { ready: true, branch: record.branch, advisories, ...(receipt?.status !== "completed" || advisories.some(({ code }) => code === "CLOUD_IMPORT_UNVERIFIED") ? { verification: "unverified" } : {}) };
}
