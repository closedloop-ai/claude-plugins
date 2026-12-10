import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { checkDatabaseChange, classifyDatabaseChange, DATABASE_REVIEW_ROLE, readDatabaseEvidence } from "./database-change-gate.mjs";
import { previousDatabaseFindings } from "./review-receipts.mjs";
import { gateOverrideEntries, readPrBodyFile } from "./gate-override.mjs";
import { recordedOperatorReply } from "./operator-reply.mjs";
import { worktreePrograms } from "../../fleet-orchestrator/scripts/chat-binding.mjs";
import { providerGuardRule, sessionBinding } from "../../vibe/scripts/provider.mjs";
import { committedSourceIdentity, sameSource } from "../../vibe/scripts/tested-head.mjs";

// The assembled edition also knows its provider policy for fleet writers whose worktree is remote.
const BUILT_PROVIDER = fileURLToPath(new URL("../../../provider/provider.json", import.meta.url));
const DATABASE_EVIDENCE_FILE = "vibe-database-evidence.json";
const localGit = worktree => (...args) => execFileSync("git", ["-C", worktree, ...args], {
  encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
});

/** Use a verified common ancestor when comparing a head to its selected destination branch. */
export function databaseComparisonBase(git, base, head) {
  for (const ref of [base, head]) {
    if (!/^[\da-f]{40}$/.test(ref ?? "")) throw new Error("database check needs verified base and head commits");
  }
  return git("merge-base", base, head).trim();
}

/** Resolve the private evidence path for the exact writer checkout. */
export function databaseEvidencePath(git) {
  return path.join(git("rev-parse", "--absolute-git-dir").trim(), DATABASE_EVIDENCE_FILE);
}

function programFor(worktree, supplied) {
  if (supplied) return supplied;
  const programs = worktreePrograms(worktree);
  if (programs.length > 1) throw new Error("database evidence has more than one owning fleet program");
  return programs[0];
}

function costOverride({ result, evidence, git, binding, program, bodyText, verifyReply, policy, worktree }) {
  const ids = evidence.workload.statements.filter(statement => result.costProblems.some(problem => problem.startsWith(`${statement.id}:`)))
    .map(statement => statement.id).sort().join(", ");
  const enforce = policy.receiptRequiredPrograms?.includes(path.basename(program ?? ""));
  if (enforce) return [`production-scale cost receipt is required for this program. Unmeasured statements: ${ids}`];
  const start = +git("show", "-s", "--format=%ct", result.head).trim() * 1000 - 1;
  const prefix = `Approve database cost ${result.base} ${result.head} [${ids}]:`;
  for (const entry of gateOverrideEntries(bodyText, binding)) {
    const reason = /^database cost:\s*(\S.*)$/i.exec(entry.reason)?.[1];
    if (reason && verifyReply(program, `${prefix} ${reason}`, start, { worktree })) return [];
  }
  return [`Unmeasured database statements: ${ids}. The PR body must record "Vibe gate override: <ticket>: database cost: <reason>". Ask the operator to reply in the bound program or owning session with "${prefix} <reason>".`];
}

/** Enforce the workload and cost evidence on the selected Git objects before push or handoff. */
export function databasePublicationProblems({ worktree, git = localGit(worktree), base, head, program, bodyText = "", binding,
  read = readDatabaseEvidence, verifyReply = recordedOperatorReply, policy: policyOverride }) {
  const comparison = classifyDatabaseChange({ git, base: databaseComparisonBase(git, base, head), head });
  if (!comparison.changes.length) return { ...comparison, problems: [], evidence: null };
  program = programFor(worktree, program);
  if (binding === undefined) binding = sessionBinding(worktree);
  const policy = policyOverride ?? providerGuardRule(binding, "databaseGate") ??
    (existsSync(BUILT_PROVIDER) ? readDatabaseEvidence(BUILT_PROVIDER).data?.guards?.databaseGate : undefined) ?? {};
  let evidence;
  try { evidence = read(databaseEvidencePath(git)); }
  catch (error) {
    return { ...comparison, evidence: null, problems: [`read the workload manifest and cost evidence from the worktree's ${DATABASE_EVIDENCE_FILE}: ${error.message}`] };
  }
  const result = checkDatabaseChange({ comparison, workload: evidence.workload, cost: evidence.cost, requiredFlag: policy.flag });
  const problems = result.costProblems.length
    ? costOverride({ result, evidence, git, binding, program, bodyText, verifyReply, policy, worktree })
    : result.problems;
  const reviewed = createHash("sha256").update(JSON.stringify([comparison.base, comparison.head, evidence.workload, evidence.cost])).digest("hex");
  return { ...comparison, evidence, reviewFinding: `database-evidence-${reviewed}`,
    ...(program ? { program } : {}), problems };
}

/** Bind database findings to the verified reviewer output and require a source or operator disposition. */
export function databaseFindingProblems(worktree, review, publication, { verifyReply = recordedOperatorReply } = {}) {
  if (!publication.changes.length) return [];
  const current = committedSourceIdentity(worktree, publication.head);
  if (!sameSource(review.source, current)) return ["database review must cover the committed final head"];
  const git = localGit(worktree);
  const currentFindings = review.findings.filter(item => item.role === DATABASE_REVIEW_ROLE);
  if (!publication.reviewFinding || !currentFindings.some(item => item.id === publication.reviewFinding && !item.blocking)) {
    return ["the final database reviewer must verify the current workload and measurement evidence"];
  }
  const findings = new Map(previousDatabaseFindings(worktree, publication.base, current.head, git)
    .map(finding => [finding.id, finding]));
  for (const finding of currentFindings) {
    if (finding.blocking) findings.set(finding.id, finding);
  }
  const dispositions = publication.evidence?.dispositions;
  function fixed(disposition, finding) {
    if (!finding.observedHead || !/^[\da-f]{40}$/.test(disposition.commit ?? "") || disposition.commit === finding.observedHead
        || !currentFindings.some(item => item.id === finding.id && !item.blocking && item.recheckedCommit === disposition.commit)) return false;
    try {
      git("merge-base", "--is-ancestor", disposition.commit, current.head);
      git("merge-base", "--is-ancestor", finding.observedHead, disposition.commit);
      return git("merge-base", publication.base, disposition.commit).trim() === publication.base && disposition.commit !== publication.base;
    } catch { return false; }
  }
  return [...findings.values()].flatMap(finding => {
    const disposition = Array.isArray(dispositions) ? dispositions.filter(item => item?.id === finding.id) : [];
    const item = disposition[0];
    if (disposition.length === 1) {
      if (item.kind === "fixed" && fixed(item, finding)) return [];
      if (item.kind === "accepted" && typeof item.reason === "string" && item.reason.trim()) {
        const after = +git("show", "-s", "--format=%ct", current.head).trim() * 1000 - 1;
        if (verifyReply(publication.program, `Accept database finding ${current.head} ${finding.id}: ${item.reason}`, after, { worktree })) return [];
      }
    }
    return [`blocking database finding ${finding.id} needs a verified fix commit or an operator's recorded acceptance`];
  });
}

if (isEntryPoint(import.meta.url)) {
  try {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: {
      worktree: { type: "string" }, base: { type: "string" }, head: { type: "string" }, body: { type: "string" },
    } });
    const [action] = positionals;
    if (positionals.length !== 1 || !["classify", "check"].includes(action) || !values.worktree || !values.base || !values.head) {
      throw new Error("Use database-publication.mjs classify|check --worktree <path> --base <ref> --head <ref> [--body <PR body>]");
    }
    const git = localGit(values.worktree);
    const base = git("rev-parse", "--verify", "--end-of-options", `${values.base}^{commit}`).trim();
    const head = git("rev-parse", "--verify", "--end-of-options", `${values.head}^{commit}`).trim();
    const comparisonBase = databaseComparisonBase(git, base, head);
    const result = action === "classify" ? classifyDatabaseChange({ git, base: comparisonBase, head })
      : databasePublicationProblems({ ...values, git, base, head, bodyText: values.body ? readPrBodyFile(values.body) : "" });
    const { evidence, program, ...publicResult } = result;
    if (result.changes.length) publicResult.requiredReview = DATABASE_REVIEW_ROLE;
    process.stdout.write(JSON.stringify(publicResult, null, 2) + "\n");
    if (publicResult.problems?.length) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(error.message + "\n");
    process.exitCode = 1;
  }
}
