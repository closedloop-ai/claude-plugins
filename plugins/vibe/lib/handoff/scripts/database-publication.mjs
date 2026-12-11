import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { checkDatabaseChange, classifyDatabaseChange, DATABASE_REVIEW_ROLE, readDatabaseEvidence } from "./database-change-gate.mjs";
import { previousDatabaseFindings, reviewReceiptProblems } from "./review-receipts.mjs";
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

/** Check workload and cost evidence for the selected Git objects. */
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
  const result = checkDatabaseChange({ comparison, git, workload: evidence.workload, cost: evidence.cost, requiredFlag: policy.flag });
  const problems = result.costProblems.length
    ? costOverride({ result, evidence, git, binding, program, bodyText, verifyReply, policy, worktree })
    : result.problems;
  if (problems.length && result.costProblems.length) problems.push(...result.costProblems);
  const reviewed = createHash("sha256").update(JSON.stringify([comparison.base, comparison.head, evidence.workload, evidence.cost])).digest("hex");
  return { ...comparison, evidence, reviewFinding: `database-evidence-${reviewed}`,
    notApplicable: result.notApplicable, ...(result.costApplicability !== undefined ? { costApplicability: result.costApplicability } : {}),
    ...(program ? { program } : {}), problems };
}

/** Bind database findings to the verified reviewer output and require a source or operator disposition. */
export function databaseFindingProblems(worktree, review, publication, { verifyReply = recordedOperatorReply } = {}) {
  if (!publication.changes.length) return [];
  const current = committedSourceIdentity(worktree, publication.head);
  if (!sameSource(review.source, current)) return ["database review must cover the committed final head"];
  const git = localGit(worktree);
  const currentFindings = review.findings.filter(item => item.role === DATABASE_REVIEW_ROLE);
  const problems = [];
  const evidenceReviewed = publication.reviewFinding && currentFindings.some(item => item.id === publication.reviewFinding && !item.blocking);
  if (!evidenceReviewed) {
    problems.push("the final database reviewer must verify the current workload and measurement evidence");
  }
  const findings = new Map(previousDatabaseFindings(worktree, publication.base, current.head, git)
    .map(finding => [finding.id, finding]));
  for (const finding of currentFindings) {
    if (finding.blocking) findings.set(finding.id, finding);
  }
  const recorded = publication.evidence?.dispositions;
  const dispositions = Array.isArray(recorded) ? recorded : [];
  let notBefore;
  const accepted = (message) => {
    notBefore ??= +git("show", "-s", "--format=%ct", current.head).trim() * 1000 - 1;
    return verifyReply(publication.program, message, notBefore, { worktree });
  };
  function fixed(disposition, finding) {
    if (!finding.observedHead || !/^[\da-f]{40}$/.test(disposition.commit ?? "") || disposition.commit === finding.observedHead
        || !currentFindings.some(item => item.id === finding.id && !item.blocking && item.recheckedCommit === disposition.commit)) return false;
    try {
      git("merge-base", "--is-ancestor", disposition.commit, current.head);
      git("merge-base", "--is-ancestor", finding.observedHead, disposition.commit);
      return git("merge-base", publication.base, disposition.commit).trim() === publication.base && disposition.commit !== publication.base;
    } catch { return false; }
  }
  const grouped = new Set();
  const noted = new Set();
  const validReason = (text) => typeof text === "string" && Boolean(text.trim());
  const rechecked = new Map([...findings.keys()].flatMap(id => {
    if (!evidenceReviewed || !/^[\w.-]+$/.test(id) || currentFindings.some(item => item.id === id && item.blocking)) return [];
    const check = currentFindings.find(item => item.id === id && !item.blocking && item.recheckedCommit === current.head);
    return check && validReason(check.evidence) ? [[id, check.evidence]] : [];
  }));
  const groupReply = (ids, reason) => `Accept database findings ${current.head} [${[...ids].sort().join(", ")}] ${publication.reviewFinding}: ${reason}`;
  const ask = (ids, reason) => {
    const rechecks = ids.map(id => `${id} — ${rechecked.get(id)}`).join("\n");
    problems.push(`Database reviewer rechecks on this head:\n${rechecks}\nAsk the operator to reply in the owning chat with:\n${groupReply(ids, reason)}`);
    ids.forEach(id => noted.add(id));
  };
  const entriesFor = id => dispositions.filter(item => item?.id === id || Array.isArray(item?.ids) && item.ids.includes(id));
  for (const group of dispositions.filter(item => Array.isArray(item?.ids))) {
    const { ids, reason } = group;
    if (group.kind !== "accepted" || group.id !== undefined || !ids.length || new Set(ids).size !== ids.length || !validReason(reason) ||
        ids.some(id => !rechecked.has(id) || entriesFor(id).length !== 1)) {
      problems.push("grouped database acceptance needs unique, unresolved finding IDs rechecked by the current specialist, a reason and one disposition per finding");
    } else if (accepted(groupReply(ids, reason))) {
      ids.forEach(id => grouped.add(id));
    } else ask(ids, reason);
  }
  const unresolved = [...findings.values()].flatMap(finding => {
    if (grouped.has(finding.id)) return [];
    const disposition = entriesFor(finding.id);
    const item = disposition[0];
    if (disposition.length === 1 && item.id === finding.id && !Array.isArray(item.ids)) {
      if (item.kind === "fixed" && fixed(item, finding)) return [];
      if (item.kind === "accepted" && validReason(item.reason) &&
          accepted(`Accept database finding ${current.head} ${finding.id}: ${item.reason}`)) return [];
    }
    return [`blocking database finding ${finding.id} needs a verified fix commit or an operator's recorded acceptance`];
  });
  const offered = [...rechecked.keys()].filter(id => !noted.has(id) && !entriesFor(id).length);
  if (offered.length) ask(offered, "<reason>");
  return [...problems, ...unresolved];
}

/** Check the specialist's explicit review receipt and any verified dispositions. */
function finalReviewProblems(worktree, publication, receipt) {
  const source = committedSourceIdentity(worktree, publication.head);
  if (!receipt) return ["capture the final database review receipt and pass its path with --receipt"];
  let record;
  try { record = readDatabaseEvidence(receipt); }
  catch (error) { return [`the final database review receipt could not be read (${error.code ?? error.name})`]; }
  const verified = reviewReceiptProblems([record], source, { worktree, roles: [DATABASE_REVIEW_ROLE] });
  if (verified.problems.length) return verified.problems;
  return databaseFindingProblems(worktree, { source, findings: verified.findings }, publication);
}

function fixFor(problem) {
  if (/workload manifest|vibe-database-evidence/i.test(problem)) {
    return "Update workload in vibe-database-evidence.json with the required caller and benchmark coverage. Add the measured cost evidence there for this comparison.";
  }
  if (/cost receipt|unmeasured|EXPLAIN and timing/i.test(problem)) {
    return "Run the repository benchmark for the listed statements on the production-scale seed. Record EXPLAIN and timings from both commits and both flag states.";
  }
  if (/Database reviewer rechecks|grouped database acceptance/i.test(problem)) {
    return "Record one accepted disposition with the named IDs and reason, then obtain the matching operator reply in the owning chat.";
  }
  if (/finding .*needs/i.test(problem)) {
    return "Record a fix commit and have the specialist recheck it, or record the operator acceptance for the finding.";
  }
  if (/review/i.test(problem)) {
    return "Run the database specialist on the selected commit and evidence, then capture its current launcher receipt.";
  }
  return "Verify the selected Git refs and restore access to the committed comparison.";
}

// These commands are copied into a private review brief and may contain paths with shell metacharacters.
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";

function reviewReport(result, problems, action, values, receipt) {
  const command = ["node", fileURLToPath(import.meta.url), action,
    "--worktree", values.worktree, "--base", result.base ?? values.base, "--head", result.head ?? values.head,
    ...(values.body ? ["--body", values.body] : []),
    ...(action === "review" ? ["--receipt", receipt ?? "database-review-receipt.json"] : []),
  ].map(shellQuote).join(" ");
  const findings = problems.map(problem => ({
    id: `database-check-${createHash("sha256").update(problem).digest("hex").slice(0, 12)}`,
    blocking: true,
    evidence: problem,
    fix: fixFor(problem),
    fixCommand: command,
  }));
  return { ...result, status: findings.length ? "blocking-review-findings" : result.changes.length ? "clear" : "not-required", findings };
}

function runCli(argv) {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: {
    worktree: { type: "string" }, base: { type: "string" }, head: { type: "string" },
    body: { type: "string" }, receipt: { type: "string" },
  } });
  const [action] = positionals;
  if (positionals.length !== 1 || !["classify", "check", "review"].includes(action) ||
      !values.worktree || !values.base || !values.head || (values.receipt && action !== "review")) {
    throw new Error("Use database-publication.mjs classify|check|review --worktree <path> --base <ref> --head <ref> [--body <PR body>] [--receipt <review receipt>]");
  }
  try {
    const git = localGit(values.worktree);
    const base = git("rev-parse", "--verify", "--end-of-options", `${values.base}^{commit}`).trim();
    const head = git("rev-parse", "--verify", "--end-of-options", `${values.head}^{commit}`).trim();
    if (action === "classify") {
      const result = classifyDatabaseChange({ git, base: databaseComparisonBase(git, base, head), head });
      return { ...result, ...(result.changes.length ? { requiredReview: DATABASE_REVIEW_ROLE } : {}) };
    }
    const { evidence, program, problems, ...comparison } = databasePublicationProblems({
      ...values, git, base, head, bodyText: values.body ? readPrBodyFile(values.body) : "",
    });
    const result = { ...comparison, ...(comparison.changes.length ? { requiredReview: DATABASE_REVIEW_ROLE } : {}) };
    const review = action === "review" && comparison.changes.length
      ? finalReviewProblems(values.worktree, { ...result, evidence, program }, values.receipt) : [];
    const receipt = action === "review" ? values.receipt ??
      path.join(path.dirname(databaseEvidencePath(git)), "vibe-database-final-review.json") : undefined;
    return reviewReport(result, [...problems, ...review], action, values, receipt);
  } catch (error) {
    if (action === "classify") throw error;
    return reviewReport({ changes: [] }, [`database check could not establish the evidence: ${error.message}`], action, values, values.receipt);
  }
}

if (isEntryPoint(import.meta.url)) {
  try { process.stdout.write(JSON.stringify(runCli(process.argv.slice(2)), null, 2) + "\n"); }
  catch (error) {
    process.stderr.write(error.message + "\n");
    process.exitCode = 1;
  }
}
