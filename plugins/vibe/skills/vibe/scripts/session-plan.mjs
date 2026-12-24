#!/usr/bin/env node
// Renders a vibe session's local plans as the body of the session's
// implementation plan document on the bound tracker (operator ruling,
// 2026-10-19). The plans are the top-level `.md` files in the session's plan
// folder (`local-plans.mjs paths`), one per request, joined in request ID
// order; revisions and review evidence in its subfolders stay local. Each plan
// passes publishable-text.mjs, the live ticket's safety rules: a refused line
// writes nothing and exits 1 with every problem, so the same writer fixes its
// local plan before anything is published.
//
// Usage: session-plan.mjs --worktree <path> [--out <file>] [--published <file>]
//        session-plan.mjs paths --worktree <path>
//        session-plan.mjs check-existing-path --worktree <path> [--request-id <id>]
//        session-plan.mjs check-database-design --worktree <path>
//
// Prints one JSON object: `{ ok, empty, plans, out, digest }`, plus `current`
// with `--published` (the latest plan document version's text saved by the ticket
// worker): true when it matches the rendered body apart from whitespace, so a
// whitespace-only edit is not a material change. `empty: true` means the
// session has no plan yet and nothing is written.
//
// The body starts with SELF_APPROVED_MARKER: vibe sets a plan document's status but
// never its approver, so its APPROVED means built and checked, not a human
// approval, and none of its exclusions is a ruling unless it cites a human
// source (handoff's rulings-check.mjs --plan). A writer once skipped two
// tickets on an uncited Out-of-scope line of such a plan.

import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { knownLocalPlanPrefixes, localPlanPaths, sessionLocalPlanPrefix } from "./local-plans.mjs";
import { checkPublishableText } from "./publishable-text.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { decisionTableRows, sessionDecisionTable } from "../../../lib/vibe/scripts/session-artifact-paths.mjs";
import { proseLines } from "../../../shared/markdown-lines.mjs";
import { existingPathComparisonProblems } from "../../../lib/vibe/scripts/existing-path-comparison.mjs";
import { withoutProductionSection } from "../../handoff/scripts/executed-check.mjs";

const { git } = await vibeCore("lib/vibe/scripts/session-record.mjs");
const { scriptExitCode } = await vibeCore("lib/vibe/scripts/provider.mjs");

const PLAN_SEPARATOR = "\n\n---\n\n";
export const SELF_APPROVED_MARKER = "> Self-approved: vibe sets this plan's status and no human approved it; an exclusion here counts only where it cites a ticket AC, a PRD or an operator ruling.";

/**
 * Returns the one machine-private directory used by the ticket worker and plan gates.
 * The stable opaque key keeps evidence available across worker turns without exposing
 * a checkout path or placing any worker-authored file in protected Git metadata.
 */
export function sessionPlanEvidencePaths(worktree, home = os.homedir()) {
  const checkoutKey = createHash("sha256").update(realpathSync(path.resolve(worktree))).digest("hex").slice(0, 24);
  const root = path.join(home, ".codex", "vibe", "plan-evidence", checkoutKey);
  return {
    root,
    rendered: path.join(root, "vibe-live-plan.md"),
    published: path.join(root, "vibe-live-plan-published.md"),
    planDocument: path.join(root, "vibe-live-plan-document.json"),
    childEvidence: path.join(root, "vibe-child-evidence.json"),
    liveTicket: path.join(root, "vibe-live-ticket.md"),
    liveTicketDocument: path.join(root, "vibe-live-ticket-document.json"),
    users: path.join(root, "vibe-users"),
    flagSnapshot: path.join(root, "vibe-flag-snapshot.new.json"),
    dispatchInputs: path.join(root, "vibe-dispatch-inputs.json"),
    environmentResult: path.join(root, "vibe-environment-result"),
    environmentResultFile: path.join(root, "vibe-environment-result", "vibe-environment-result.json"),
    prBody: path.join(root, "pr-body.md"),
    prEvidence: path.join(root, "vibe-pr-evidence.json"),
    prEvidenceComment: path.join(root, "pr-evidence-comment.md"),
  };
}

/**
 * The session's plans: top-level regular `.md` files of the local plan folder, in request ID order, each
 * repo-relative when the folder is in the worktree and absolute when it is in the git directory.
 */
export function localPlanFiles(worktree) {
  const prefix = sessionLocalPlanPrefix(worktree);
  const folder = localPlanPaths(worktree).plans;
  const plans = new Map(planNames(folder).map((name) => [name, prefix ? `${prefix}${name}` : path.join(folder, name)]));
  if (!prefix) {
    const top = git(worktree, ["rev-parse", "--show-toplevel"]);
    const canonicalNames = new Set(plans.keys());
    for (const legacyPrefix of knownLocalPlanPrefixes(null)) {
      const legacy = path.join(top, legacyPrefix);
      for (const name of legacyPlanNames(legacy)) {
        if (canonicalNames.has(name)) continue;
        if (plans.has(name)) throw new Error(`Multiple legacy plan folders contain the request ${name}.`);
        plans.set(name, `${legacyPrefix}${name}`);
      }
    }
  }
  return [...plans.entries()].sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true })).map(([, file]) => file);
}

function planNames(folder) {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(".md"))
    .map((entry) => entry.name);
}

/** Existing provider-layout plans are read in place after adoption into a provider-neutral worktree. */
function legacyPlanNames(folder) {
  for (const dir of [path.dirname(folder), folder]) {
    try {
      if (!lstatSync(dir).isDirectory()) throw new Error("Legacy plan folder must be a regular directory.");
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  }
  return planNames(folder);
}

function normalizedPlan(body) {
  return body.replace(/\r\n/g, "\n").split("\n").map((line) => line.trimEnd()).join("\n")
    .replace(/\n{3,}/g, "\n\n").trim();
}

/** Whitespace-insensitive identity of a plan body; equal digests mean no material change. */
export function planDigest(body) {
  return createHash("sha256").update(normalizedPlan(body)).digest("hex");
}

/** One local plan as it is published: its text, and the problems that refuse it. */
function publishablePlan(worktree, file, { roots, privateWords, comparisonOnly = false }) {
  const absolute = path.isAbsolute(file) ? file : path.join(worktree, file);
  if (lstatSync(absolute).isSymbolicLink()) return { text: "", problems: [{ file, line: 0, kind: "plan is a symlink" }] };
  const text = readFileSync(absolute, "utf8");
  const problems = existingPathComparisonProblems(text);
  if (comparisonOnly) return { text: "", problems: problems.map((problem) => ({ file, ...problem })) };
  const checked = checkPublishableText(text, { roots, privateWords });
  return { text: checked.text.trim(), problems: [...problems, ...checked.problems].map((problem) => ({ file, ...problem })) };
}

/**
 * Builds the plan document body from the session's plans. `roots` and `privateWords`
 * are the publishable-text context. Returns `{ plans, body, problems }`; each
 * problem names the plan file and its line.
 */
export function renderSessionPlan(worktree, { roots, privateWords, comparisonOnly = false }) {
  const plans = localPlanFiles(worktree);
  const problems = [];
  const bodies = plans.map((file) => {
    const plan = publishablePlan(worktree, file, { roots, privateWords, comparisonOnly });
    problems.push(...plan.problems);
    return plan.text;
  });
  return { plans, body: plans.length && !comparisonOnly ? `${SELF_APPROVED_MARKER}\n\n${bodies.join(PLAN_SEPARATOR)}\n` : "", problems };
}

/**
 * The session's local plans in the worktree that make up, in order, the whole plan document text the ticket worker last
 * saved from the tracker. A plan never published is not proved. When any of that text has no local plan, one was edited
 * or removed since, and nothing is proved.
 */
export function publishedPlanFiles(worktree, home = os.homedir()) {
  const { published } = sessionPlanEvidencePaths(worktree, home);
  if (!lstatSync(published, { throwIfNoEntry: false })?.isFile()) return new Set();
  const saved = withoutProductionSection(readFileSync(published, "utf8").replace(SELF_APPROVED_MARKER, "").replace(/\r\n/g, "\n"));
  let rest = `${normalizedPlan(saved)}${PLAN_SEPARATOR}`;
  const context = { roots: checkoutRoots(worktree), privateWords: [os.userInfo().username] };
  const proved = localPlanFiles(worktree).filter((file) => {
    const plan = publishablePlan(worktree, file, context);
    const own = `${normalizedPlan(plan.text)}${PLAN_SEPARATOR}`;
    if (plan.problems.length || !plan.text || !rest.startsWith(own)) return false;
    rest = rest.slice(own.length);
    return true;
  });
  return new Set(rest ? [] : proved);
}

/** Identify the exact bytes the launcher's design finding must cover. */
function databaseDesign(plans, worktree, role, needsReview) {
  const text = plans.map(file => {
    const absolute = path.resolve(worktree, file);
    return lstatSync(absolute).isFile() ? readFileSync(absolute, "utf8") : "";
  }).join(PLAN_SEPARATOR);
  if (!needsReview(text)) return null;
  return { role, finding: `database-design-${planDigest(text)}`,
    receipt: path.join(sessionPlanEvidencePaths(worktree).root, "database-design-review.json") };
}

/** The checkout paths that become repo-relative: the session worktree, then the main checkout. */
function checkoutRoots(worktree) {
  const top = git(worktree, ["rev-parse", "--show-toplevel"]);
  const common = git(worktree, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const main = path.dirname(common);
  return [worktree, top, realpathSync(top), main, realpathSync(main)];
}

/** A build request needs its own plan and a real row in the shared session table. */
function buildArtifactProblems(worktree, requestId) {
  const { plan } = localPlanPaths(worktree, { requestId });
  const table = sessionDecisionTable(worktree);
  const problems = [];
  const check = (file, description, hasContent) => {
    try {
      if (lstatSync(file).isFile() && realpathSync(file) === file && hasContent(readFileSync(file, "utf8"))) return;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    problems.push({ file: path.basename(file), line: 0, kind: description });
  };
  check(plan, "the current request plan is missing or empty", text => Boolean(text.trim()));
  check(table, "the session decision table needs a decision row",
    text => decisionTableRows([...proseLines(text)].map(([, line]) => line).join("\n"))
      .some(row => /^(?:DT|ROW|DEC)-[A-Za-z0-9][A-Za-z0-9.-]*$/.test(row.id)));
  return problems;
}

async function main() {
  const { DATABASE_REVIEW_ROLE, databaseDesignNeeded } = await vibeCore("lib/handoff/scripts/database-change-gate.mjs");
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { worktree: { type: "string" }, "request-id": { type: "string" }, out: { type: "string" }, published: { type: "string" } },
  });
  if (!values.worktree) throw new Error("--worktree is required.");
  const worktree = realpathSync(path.resolve(values.worktree));
  if (values["request-id"] !== undefined && positionals[0] !== "check-existing-path") {
    throw new Error("--request-id is for check-existing-path.");
  }
  const evidence = sessionPlanEvidencePaths(worktree);
  if (positionals[0] === "paths") {
    mkdirSync(evidence.root, { recursive: true, mode: 0o700 });
    mkdirSync(evidence.users, { recursive: true, mode: 0o700 });
    chmodSync(evidence.root, 0o700);
    chmodSync(evidence.users, 0o700);
    return { ok: true, ...evidence };
  }
  if (positionals[0] === "check-existing-path") {
    const { plans, problems } = renderSessionPlan(worktree, { comparisonOnly: true });
    if (values["request-id"] !== undefined) problems.push(...buildArtifactProblems(worktree, values["request-id"]));
    const plan = databaseDesign(plans, worktree, DATABASE_REVIEW_ROLE, databaseDesignNeeded);
    return { ok: problems.length === 0, plans, problems, ...(plan ? { databaseReview: plan } : {}) };
  }
  if (positionals[0] === "check-database-design") {
    const plans = localPlanFiles(worktree);
    const design = databaseDesign(plans, worktree, DATABASE_REVIEW_ROLE, databaseDesignNeeded);
    if (!design) return { ok: true, plans, findings: [] };
    let evidence = null;
    if (existsSync(design.receipt)) {
      try {
        const { evidenceObject, readEvidence } = await vibeCore("lib/handoff/scripts/handoff-evidence.mjs");
        const { reviewReceiptProblems } = await vibeCore("lib/handoff/scripts/review-receipts.mjs");
        const receipt = evidenceObject(readEvidence(design.receipt));
        const verified = reviewReceiptProblems([receipt], receipt.source, { worktree, roles: [DATABASE_REVIEW_ROLE] });
        if (!verified.problems.length) {
          const findings = verified.findings.filter(item => item.blocking);
          if (findings.length || verified.findings.some(item => item.id === design.finding && !item.blocking)) {
            return { ok: true, plans, databaseReview: design, findings };
          }
        }
        evidence = "the database design review is stale or incomplete";
      } catch {
        evidence = "the database design review receipt cannot be read";
      }
    }
    return { ok: true, plans, databaseReview: design, findings: [{ id: design.finding, blocking: true,
      evidence: evidence ?? "the database design review receipt is missing",
      fix: "Run the database specialist on these plans and capture the matching launcher receipt." }] };
  }
  if (positionals.length) throw new Error(`Unknown command ${positionals[0]}.`);
  const { plans, body, problems } = renderSessionPlan(worktree, {
    roots: checkoutRoots(worktree),
    privateWords: [os.userInfo().username],
  });
  if (problems.length) {
    return { ok: false, empty: false, plans, problems };
  }
  if (!plans.length) {
    return { ok: true, empty: true, plans };
  }
  const out = path.resolve(values.out ?? evidence.rendered);
  mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
  writeFileSync(out, body, { mode: 0o600 });
  chmodSync(out, 0o600);
  const digest = planDigest(body);
  const result = { ok: true, empty: false, plans, out, digest };
  if (values.published) {
    result.current = planDigest(readFileSync(path.resolve(values.published), "utf8")) === digest;
  }
  return result;
}

if (isEntryPoint(import.meta.url)) {
  main().then(result => {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = result.ok ? 0 : 1;
  }).catch(error => {
    process.stdout.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })}\n`);
    process.exitCode = scriptExitCode(error, 1);
  });
}
