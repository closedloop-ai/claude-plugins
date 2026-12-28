// The read side of the handoff gate: whether the exact source that passed the
// final pull-request inventory, with its body and verifier run evidence, is
// still what a pull request would open. The PR-create guard and the cloud
// worker read it; vibe's handoff-gate.mjs records the witness. With member
// tickets recorded on the session, the witness keeps the member
// list, so a member added afterwards makes it stale, and the PR body must name
// every member (the title has a length budget, so it need not). A unit's review of the completed work, its PRD and
// its plan (handoff-gate.mjs --review, --prd, --plan) are bound the same way.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { sameSource, sourceIdentity } from "../../vibe/scripts/tested-head.mjs";
import { evidenceFingerprint, evidenceObject, readEvidence } from "./handoff-evidence.mjs";
import { reviewReceiptProblems } from "./review-receipts.mjs";
import { memberNameProblems } from "./ticket-names.mjs";
import { readSessionRecord, sessionLiveTicket } from "../../vibe/scripts/session-record.mjs";
import { BodyFileError, readPrBodyFile, sessionGateOverride, OVERRIDE_CHECKS } from "./gate-override.mjs";
import { decisionTableProblems } from "./decision-table-gate.mjs";
import { proofGateProblems, proofTicketText } from "./proof-receipts.mjs";
import { currentLiveTicket, fingerprintedReader } from "../../../skills/handoff/scripts/path-citations.mjs";
import { hasObservedTrackerRead } from "../../../skills/handoff/scripts/ruling-evidence.mjs";
import { defaultBranchName } from "../../vibe/scripts/fetched-default.mjs";
import { writeAtomic } from "../../vibe/scripts/owned-state.mjs";

const GATE_FILE = "vibe-handoff-gate.json";
export const EVIDENCE_KEYS = Object.freeze(["body", "runs", "ticket", "rulings", "audit", "matrix", "review"]);
const DOCUMENT_EVIDENCE = Object.freeze({ members: "member ticket", prds: "PRD", plans: "plan" });

/** Read each receipt once, retaining the exact fingerprints the handoff witness records. */
export function readReviewEvidence(files) {
  if (!Array.isArray(files)) throw new Error("review receipts must be a list");
  return files.map((file) => {
    const evidence = typeof file === "string" ? readEvidence(file) : readEvidence(file.path, file);
    return { fingerprint: evidence.fingerprint, receipt: evidenceObject(evidence) };
  });
}

/** Review objects from authenticated receipt files or independently retained fingerprints. */
export function readReviewReceipts(files) {
  return readReviewEvidence(files ?? []).map((entry) => entry.receipt);
}

function git(worktree, args) {
  return execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

/** Resolve an explicit base or the fetched origin default, rejecting the feature branch and HEAD. */
export function resolvePrBase(worktree, base, head) {
  const branch = head ? head.split(":").at(-1).replace(/^refs\/heads\//, "") : git(worktree, ["branch", "--show-current"]);
  const name = base || handoffDefaultBranch(worktree);
  if (typeof name !== "string" || !/^[A-Za-z0-9._/-]+$/.test(name) || name === "HEAD" || name.startsWith("-") || name.startsWith("refs/") || name.includes("..")) {
    throw new Error("name the fetched default or explicit PR base branch");
  }
  const branchName = name.replace(/^origin\//, "");
  if (branchName === branch) throw new Error("the PR base cannot be the current feature branch");
  const ref = `refs/remotes/origin/${branchName}`;
  return { name: branchName, ref, oid: git(worktree, ["rev-parse", "--verify", `${ref}^{commit}`]) };
}

/** Use the same checkout configuration and remote default for recording and rechecking handoff. */
export function handoffDefaultBranch(worktree) {
  const branch = defaultBranchName((...args) => git(worktree, args));
  return git(worktree, ["check-ref-format", "--branch", branch]);
}

/** Private witness path belonging to the exact worktree, not the repository. */
export function gatePath(worktree, gitRead = (args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8" }).trim()) {
  const gitDir = gitRead(["rev-parse", "--absolute-git-dir"]);
  return path.join(gitDir, GATE_FILE);
}

/** Recheck the ticket and private evidence that authorized each exceptional path at inventory time. */
export function pathCitationProblem(worktree, citations = [], evidence = []) {
  if (!citations.length) return null;
  const session = readSessionRecord(worktree);
  if (session?.status !== "active" || citations.some(row => row.ticket !== sessionLiveTicket(session))) {
    return "path citation belongs to a different or inactive ticket session";
  }
  if (citations.some(row => row.source === "session" && !session.pathCitations?.some(claim =>
    claim.ticket === row.ticket && claim.path === row.path && claim.cites === row.criterion && claim.text === row.text))) {
    return "the session's recorded path citation changed since inventory";
  }
  if (!evidence.length || evidence.some(saved => evidenceFingerprint(saved.path).sha256 !== saved.sha256)) {
    return "path citation evidence changed since inventory";
  }
  if (citations.some(row => row.ruling)) {
    const consumed = [];
    const read = file => {
      const text = fingerprintedReader(consumed)(file);
      const actual = consumed.at(-1);
      if (!evidence.some(saved => saved.path === actual.path && saved.sha256 === actual.sha256)) throw new Error("tracker evidence changed");
      return text;
    };
    try {
      const live = currentLiveTicket(worktree, sessionLiveTicket(session), read);
      if (live && hasObservedTrackerRead(worktree, live, read)) return null;
    } catch { /* A missing or unreadable read cannot authorize publication. */ }
    return "protected path citations need a current tracker read from the ticket worker; refresh it and rerun inventory";
  }
  return null;
}

/** Current witness problem. The PR-create boundary also verifies proof receipts for new pull requests. */
export function handoffGateProblem(worktree, { base, bodyFile, title, creatingPullRequest = false, warn = console.warn } = {}) {
  try { readPrBodyFile(bodyFile, 8 * 1024 * 1024); }
  catch (error) { if (error instanceof BodyFileError) return error.message; throw error; }
  let record;
  try {
    const file = gatePath(worktree);
    if (!existsSync(file)) return "handoff gate has not passed";
    record = JSON.parse(readFileSync(file, "utf8"));
    const branch = execFileSync("git", ["-C", worktree, "branch", "--show-current"], { encoding: "utf8" }).trim();
    if (record.branch !== branch || !record.inventoryPassed || !record.prBodyPassed || !record.prEvidencePassed) {
      return "handoff gate has no passing pull-request inventory for this branch";
    }
    if (!sameSource(record.source, sourceIdentity(worktree))) return "handoff gate is stale for the current source";
    if ((record.inventoryOverride && !sessionGateOverride(worktree, record.source.head, OVERRIDE_CHECKS.HandoffGate)) ||
        (record.visualQa?.override && sessionGateOverride(worktree, record.source.head, OVERRIDE_CHECKS.VisualQa)?.quote !== record.visualQa.override)) {
      return "handoff operator exception changed or cannot be verified";
    }
    const citationProblem = pathCitationProblem(worktree, record.pathCitations, record.pathCitationEvidence);
    if (citationProblem) return citationProblem;
    const tableProblems = decisionTableProblems(worktree);
    if (tableProblems.length) return `handoff decision table needs reconciliation: ${tableProblems.join("; ")}`;
    if (base && base.replace(/^origin\//, "") !== record.base?.name) return "PR base does not match the handoff gate";
    const { base: currentBase, main: currentDefault } = mergeTargets(worktree, base);
    if (record.base?.name !== currentBase.name || record.main?.name !== currentDefault?.name) return "PR base does not match the handoff gate";
    if (record.base?.oid !== currentBase.oid || record.main?.oid !== currentDefault?.oid) {
      const conflict = checkedMergeProblem(worktree, { base: currentBase, main: currentDefault });
      if (conflict) return conflict;
    }
    if (!bodyFile || realpathSync(bodyFile) !== record.evidence?.body?.path) return "PR body file does not match the handoff gate";
    for (const key of EVIDENCE_KEYS) {
      const saved = record.evidence?.[key];
      if (saved && JSON.stringify(evidenceFingerprint(saved.path)) !== JSON.stringify(saved)) return `handoff ${key} evidence changed`;
    }
    if (JSON.stringify(sessionMembers(worktree)) !== JSON.stringify(record.memberTickets ?? [])) return "the session's member tickets changed since the handoff gate";
    const naming = memberNameProblems(record.memberTickets ?? [], title, readFileSync(bodyFile, "utf8"));
    if (naming.length) return naming.join("; ");
    for (const [key, label] of Object.entries(DOCUMENT_EVIDENCE)) {
      if ((record.evidence?.[key] ?? []).some(saved => JSON.stringify(evidenceFingerprint(saved.path)) !== JSON.stringify(saved))) return `handoff ${label} evidence changed`;
    }
    if (creatingPullRequest) {
      // A pushed head never counts as accepted proof here. Read only the passed heads bound into this witness.
      const proofs = proofGateProblems(worktree, { base: record.base?.oid, bodyText: readFileSync(bodyFile, "utf8"),
        ticketText: proofTicketText(record.evidence?.ticket?.path, (record.evidence?.members ?? []).map((saved) => saved.path)), runs: JSON.parse(readFileSync(record.evidence.runs.path, "utf8")),
        rulingsText: record.evidence?.rulings ? readEvidence(record.evidence.rulings.path).text : undefined,
        accepted: { passed: Array.isArray(record.proofAccepted?.passed) ? record.proofAccepted.passed : [] } });
      if (proofs.length) return `handoff proof receipts: ${proofs.join("; ")}`;
    }
    // Recheck individually authenticated evidence. Older witnesses only recorded team completion.
    const verifiedReceipts = record.verifiedReviewReceipts ?? (record.reviewPassed ? record.receipts : []);
    const warnings = [];
    if (verifiedReceipts !== undefined && !Array.isArray(verifiedReceipts)) {
      warnings.push({ role: "unknown review role", file, reason: "saved review receipts are not a list" });
    }
    for (const saved of Array.isArray(verifiedReceipts) ? verifiedReceipts : []) {
      const receiptFile = (typeof saved === "string" ? saved : saved?.path) ?? "(review receipt path unavailable)";
      let role = saved?.role ?? "unknown review role";
      let evidenceFile = receiptFile;
      try {
        const [receipt] = readReviewReceipts([saved]);
        role = receipt.role;
        evidenceFile = receipt.trace?.path ?? receiptFile;
        for (const problem of reviewReceiptProblems([receipt], receipt.source, { worktree, roles: [role], historical: true }).problems) {
          const changedFile = /Evidence changed: (.+)$/.exec(problem)?.[1];
          warnings.push({ role, file: changedFile ?? evidenceFile, reason: problem });
        }
      } catch (error) { warnings.push({ role, file: evidenceFile, reason: error.message }); }
    }
    if (warnings.length) {
      for (const { role, file: evidenceFile, reason } of warnings) warn(`HANDOFF_REVIEW_EVIDENCE_WARNING ${role} ${evidenceFile}: ${reason}`);
      try { writeAtomic(file + ".review-warnings.json", { source: record.source, warnings }); }
      catch (error) { warn(`Could not record handoff review warnings: ${error.message}`); }
    }
    return null;
  } catch {
    return "handoff gate could not verify the current source";
  }
}

/** Resolve both refs once so the merge check and its witness use the same immutable commits. */
export function mergeTargets(worktree, base) {
  const resolvedBase = resolvePrBase(worktree, base);
  const branch = handoffDefaultBranch(worktree);
  // Keep the witness field name for readers of existing handoff receipts.
  return { base: resolvedBase, main: resolvedBase.name === branch ? null : resolvePrBase(worktree, branch) };
}

/** Git's merge engine checks exact commits, never mutable remote ref names. */
export function checkedMergeProblem(worktree, targets) {
  const selected = [targets.base, ...(targets.main ? [targets.main] : [])];
  for (const target of selected) {
    const result = spawnSync("git", ["-C", worktree, "merge-tree", "--write-tree", target.oid, "HEAD"], { encoding: "utf8" });
    if (result.status !== 0) return `branch does not merge cleanly with ${target.name}: ${result.stderr || result.stdout}`;
  }
  return null;
}

/** A read-only preflight; publication fetches the current default branch first. */
export function mergeabilityProblem(worktree, base) {
  try { return checkedMergeProblem(worktree, mergeTargets(worktree, base)); }
  catch (error) { return `current base or default branch cannot be verified: ${error.message}`; }
}


/** Surface a review report's current findings for the orchestrator. */
export function reviewFindingProblems(report, source) {
  if (!Array.isArray(report?.findings) || !sameSource(report.source ?? {}, source)) {
    return ["review findings report must cover the current source and list findings"];
  }
  return report.findings.flatMap((finding, index) => {
    if (finding?.blocking !== true) return [];
    return [`blocking review finding ${finding?.id ?? index + 1} remains on the current source`];
  });
}

/** The member tickets the session records, sorted, so the witness can tell when they change. */
export function sessionMembers(worktree) {
  return [...(readSessionRecord(worktree)?.memberTickets ?? [])].sort();
}

export { memberNameProblems };
