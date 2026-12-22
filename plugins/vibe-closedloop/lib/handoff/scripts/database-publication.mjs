import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { checkDatabaseChange, classifyDatabaseChange, DATABASE_REVIEW_ROLE, readDatabaseEvidence, statementTiming } from "./database-change-gate.mjs";
import { anchorsQuery, changedQueries } from "./changed-queries.mjs";
import { reviewReceiptProblems } from "./review-receipts.mjs";
import { reviewFollowUpRecorded, reviewPassFor } from "./code-review-pass.mjs";
import { evidenceObject, readEvidence } from "./handoff-evidence.mjs";
import { sessionGateOverride } from "./gate-override.mjs";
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

const approvalPrefix = (check, { base, head }, named) => `Approve ${check} ${base} ${head} [${named.join(", ")}]:`;

/** Clear named statements with the operator's recorded reply, or say which reply is needed. */
function databaseOverride({ result, problems, check, label, evidence, program, verifyReply, worktree }) {
  const named = evidence.workload.statements.filter(statement => problems.some(problem => problem.startsWith(`${statement.id}:`)))
    .map(statement => statement.id).sort();
  const prefix = approvalPrefix(check, result, named);
  const approved = Boolean(sessionGateOverride(worktree, result.head, check, { program, prefix, verifyReply }));
  return { named, approved, problems: approved ? []
    : [`${label}: ${named.join(", ")}. Record the operator's verbatim "${prefix} <reason>" reply in the session.`, ...problems] };
}

const REFUSALS = {
  "database cost": { state: "has no timing", fix: "Measure it" },
  "database slowdown": { state: "is too slow", fix: "Fix the query" },
};

/**
 * Why this comparison may not open a pull request: one line per query it adds or edits that is over the slowdown
 * limit or untimed, and has no operator approval naming it. Every other database finding is only reported.
 */
function pullRequestRefusals({ comparison, git, evidence, requiredFlag, reported = {}, ...approval }) {
  const queries = changedQueries(git, comparison);
  if (!queries.length) return [];
  const { workload, cost } = evidence ?? {};
  const current = workload?.base === comparison.base && workload.head === comparison.head;
  const statements = current && Array.isArray(workload.statements)
    ? workload.statements.filter(item => typeof item?.id === "string" && item.id.trim()) : [];
  const unrecorded = !evidence ? "there is no evidence file" : !current ? "the evidence is for other commits" : "the evidence has no statement for it";
  const found = queries.flatMap(query => {
    const place = `${query.file}:${query.line}`;
    const inFile = statements.filter(item => item.file === query.file);
    const anchored = item => typeof item.sql === "string" && item.sql.trim() && !/[\r\n]/.test(item.sql) && query.source().includes(item.sql);
    const named = inFile.filter(item => anchored(item) && anchorsQuery(query, item.sql));
    const recorded = named.length ? named : inFile.filter(item => !anchored(item));
    if (!recorded.length) return [{ check: "database cost", id: place, place, detail: unrecorded }];
    return recorded.flatMap(item => {
      const { production, untimed, slowdowns } = statementTiming(item, { workload, cost, requiredFlag, comparison, git });
      return !production ? [] : [["database cost", untimed], ["database slowdown", slowdowns]].filter(([, details]) => details.length)
        .map(([check, details]) => ({ check, id: item.id, place: `${place} (${item.id})`,
          detail: details.map(detail => detail.replace(`${item.id}: `, "")).join("; ") }));
    });
  });
  return Object.entries(REFUSALS).flatMap(([check, { state, fix }]) => {
    const rows = found.filter(row => row.check === check);
    if (!rows.length) return [];
    const named = [...new Set(rows.map(row => row.id))].sort();
    const prefix = approvalPrefix(check, comparison, named);
    const approved = [prefix, ...(named.every(id => reported[check]?.includes(id)) ? [approvalPrefix(check, comparison, reported[check])] : [])]
      .some(text => sessionGateOverride(approval.worktree, comparison.head, check, { ...approval, prefix: text }));
    return approved ? [] : rows.map(row => `${row.place} ${state}: ${row.detail}. ${fix}, or record the operator's reply "${prefix} <reason>".`);
  });
}

/** Check workload and cost evidence for the selected Git objects. */
export function databasePublicationProblems({ worktree, git = localGit(worktree), base, head, program, binding,
  read = readDatabaseEvidence, verifyReply = recordedOperatorReply, policy: policyOverride }) {
  const comparison = classifyDatabaseChange({ git, base: databaseComparisonBase(git, base, head), head });
  if (!comparison.changes.length) return { ...comparison, problems: [], refusals: [], evidence: null };
  let ownerProblem;
  try { program = programFor(worktree, program); }
  catch (error) { ownerProblem = error.message; }
  if (binding === undefined) binding = sessionBinding(worktree);
  const policy = policyOverride ?? providerGuardRule(binding, "databaseGate") ??
    (existsSync(BUILT_PROVIDER) ? readDatabaseEvidence(BUILT_PROVIDER).data?.guards?.databaseGate : undefined) ?? {};
  const refusalsWith = values => pullRequestRefusals({ comparison, git, requiredFlag: policy.flag, program, verifyReply, worktree, ...values });
  let evidence;
  try { evidence = read(databaseEvidencePath(git)); }
  catch (error) {
    return { ...comparison, evidence: null, refusals: refusalsWith({ evidence: null }), problems: [`read the workload manifest and cost evidence from the worktree's ${DATABASE_EVIDENCE_FILE}: ${error.message}`] };
  }
  const result = checkDatabaseChange({ comparison, git, workload: evidence.workload, cost: evidence.cost, requiredFlag: policy.flag });
  const advisories = result.advisories ?? [];
  const costProblems = result.costProblems.filter(problem => !advisories.includes(problem));
  const { slowdownProblems = [], comparisons = [] } = result;
  const separate = new Set([...costProblems, ...slowdownProblems, ...advisories]);
  const problems = [...(ownerProblem ? [ownerProblem] : []), ...result.problems.filter(problem => !separate.has(problem))];
  const reported = {};
  const approval = { result, evidence, program, verifyReply, worktree };
  if (costProblems.length) {
    const cost = databaseOverride({ ...approval, problems: costProblems, check: "database cost", label: "Unmeasured database statements" });
    reported["database cost"] = cost.named;
    problems.push(...(policy.receiptRequiredPrograms?.includes(path.basename(program ?? ""))
      ? [`production-scale cost receipt is required for this program. Unmeasured statements: ${cost.named.join(", ")}`, ...costProblems]
      : cost.problems));
  }
  if (slowdownProblems.length) {
    const slowdown = databaseOverride({ ...approval, problems: slowdownProblems, check: "database slowdown", label: "Database statements over the slowdown limit" });
    reported["database slowdown"] = slowdown.named;
    problems.push(...slowdown.problems);
    for (const item of comparisons) {
      if (slowdown.approved && slowdownProblems.some(problem => problem.startsWith(`${item.statement}: flag ${item.flagState} `))) item.approved = true;
    }
  }
  problems.push(...advisories);
  const reviewed = createHash("sha256").update(JSON.stringify([comparison.base, comparison.head, evidence.workload, evidence.cost])).digest("hex");
  return { ...comparison, evidence, reviewFinding: `database-evidence-${reviewed}`,
    notApplicable: result.notApplicable, comparisons, ...(advisories.length ? { advisories } : {}),
    ...(result.indexWriteBlocking ? { indexWriteBlocking: result.indexWriteBlocking } : {}),
    ...(result.costApplicability !== undefined ? { costApplicability: result.costApplicability } : {}),
    ...(program ? { program } : {}), problems, refusals: refusalsWith({ evidence, reported }) };
}

/** Verify that the database member reviewed this exact head and workload evidence. */
export function finalReviewProblems(worktree, publication, receipt) {
  const source = committedSourceIdentity(worktree, publication.head);
  if (!receipt) return ["pass the database team member's review receipt with --receipt"];
  try {
    const input = readEvidence(receipt);
    let record = evidenceObject(input);
    if (record.kind === "native-follow-up") {
      if (record.role !== DATABASE_REVIEW_ROLE || !sameSource(record.source ?? {}, source) ||
          record.databaseEvidence !== publication.reviewFinding ||
          !reviewFollowUpRecorded(worktree, record.admission, input.fingerprint)) {
        return ["database follow-up differs from the completed role, head or database evidence"];
      }
      const original = evidenceObject(readEvidence(record.review.path, record.review));
      if (record.sessionId !== original.sessionId || record.reviewTurnId !== original.requestId || record.role !== original.role ||
          record.worktree !== original.worktree || !sameSource(record.source, original.source)) {
        return ["database follow-up belongs to a different reviewer session"];
      }
      record = original;
    }
    const verified = reviewReceiptProblems([record], source, { worktree, roles: [DATABASE_REVIEW_ROLE] });
    if (verified.problems.length) return verified.problems;
    const pass = record.reviewPass && reviewPassFor(worktree, record.reviewPass);
    const reviewed = pass
      ? sameSource(source, pass.source ?? {}) && pass.databaseEvidence === publication.reviewFinding
      : record.findings?.some(item => item.id === publication.reviewFinding);
    return reviewed ? [] : ["the database reviewer must cover the current workload and measurement evidence"];
  } catch (error) { return [`the database review receipt could not be verified (${error.code ?? error.name})`]; }
}

function fixFor(problem) {
  if (/workload manifest|vibe-database-evidence/i.test(problem)) {
    return "Update workload in vibe-database-evidence.json with the required caller and benchmark coverage. Add the measured cost evidence there for this comparison.";
  }
  if (/DDL evidence/i.test(problem)) {
    return "Measure apply time, lock mode, table rewrites and blocked writes on the production-scale seed.";
  }
  if (/slowdown limit/i.test(problem)) {
    return "Bring the query back within the limit, or record the operator's approval naming it and why the slowdown can't be avoided.";
  }
  if (/recorded as a new query/.test(problem)) return "Confirm the query is new, or time the query it replaces on base.";
  if (/x the base/.test(problem)) return "Report the measured difference. Repeat unresolved runs on a quieter host.";
  if (/cost receipt|unmeasured|EXPLAIN and timing|timing and lockMode/i.test(problem)) {
    return "Run the repository benchmark and record the evidence required for each statement and applicable cell.";
  }
  if (/review/i.test(problem)) {
    return "Supply the database team member’s receipt for the selected commit and evidence.";
  }
  return "Verify the selected Git refs and restore access to the committed comparison.";
}

// These commands are copied into a private review brief and may contain paths with shell metacharacters.
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";

function reviewReport(result, problems, action, values, receipt) {
  const command = ["node", fileURLToPath(import.meta.url), action,
    "--worktree", values.worktree, "--base", result.base ?? values.base, "--head", result.head ?? values.head,
    ...(action === "review" ? ["--receipt", receipt ?? "database-review-receipt.json"] : []),
  ].map(shellQuote).join(" ");
  const findings = problems.map(problem => ({
    id: `database-check-${createHash("sha256").update(problem).digest("hex").slice(0, 12)}`,
    blocking: !result.advisories?.includes(problem),
    evidence: problem,
    fix: fixFor(problem),
    fixCommand: command,
  }));
  const status = findings.some(finding => finding.blocking) ? "blocking-review-findings"
    : findings.length ? "advisory-review-findings" : result.changes.length ? "clear" : "not-required";
  return { ...result, status, findings };
}

function runCli(argv) {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: {
    worktree: { type: "string" }, base: { type: "string" }, head: { type: "string" },
    receipt: { type: "string" },
  } });
  const [action] = positionals;
  if (positionals.length !== 1 || !["classify", "check", "review"].includes(action) ||
      !values.worktree || !values.base || !values.head || (values.receipt && action !== "review")) {
    throw new Error("Use database-publication.mjs classify|check|review --worktree <path> --base <ref> --head <ref> [--receipt <review receipt>]");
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
      ...values, git, base, head,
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
  try {
    const report = runCli(process.argv.slice(2));
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    // Nonzero only when a pull request must not open; every other finding is a report.
    if (report.refusals?.length) {
      process.stderr.write(`Do not open a pull request:\n${report.refusals.join("\n")}\n`);
      process.exitCode = 1;
    }
  }
  catch (error) {
    process.stderr.write(error.message + "\n");
    process.exitCode = 1;
  }
}
