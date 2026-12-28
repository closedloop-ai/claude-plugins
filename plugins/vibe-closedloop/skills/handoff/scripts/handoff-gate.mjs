#!/usr/bin/env node
// A pull request may open only for the exact source that passed the final
// pull-request inventory, including its body and verifier run evidence. This
// records that witness; lib/handoff/scripts/handoff-gate-check.mjs reads it.
// A fleet unit's member tickets (`--member <slug>=<body>`) are
// audited with the session's ticket and bound into the witness the same way.
// With members recorded on the session, the gate needs `--title`, and the
// body must name every member; the witness keeps the member list,
// so a member added afterwards (`vibe-sessions.mjs touch --member-ticket`)
// makes it stale. At PR creation the hook passes the command's `--title`, which
// the witness binds; the body, not the title, names the members.
// A unit (member tickets or a PRD) also needs `--review <review.json>` and its
// PRD as `--prd <slug>=<body>` (and any plan as `--plan`): the criteria audit
// runs unit-review.mjs over them and reports gaps in the measured evidence.
// The witness binds their fingerprints and records any criteria findings.
// A diff under the repository's UI paths also needs `--visual-qa <findings.json>` for this source's tree with
// every touched-surface finding disposed of (lib/vibe/scripts/required-visual-qa.mjs); the witness records the verdict and the
// findings fingerprint used by merge and review checks.
// Evidence that cites a targeted-tests ruling from the program's rulings file
// (targeted-tests-ruling.mjs), or a unit review whose `dispositions` cite it,
// needs that file as `--rulings`; it is bound too.

import { acceptedCriticFindings } from "../../../lib/vibe/scripts/visual-critic-evidence.mjs";
import { read as readHelpers } from "../../../lib/fleet-orchestrator/scripts/helpers.mjs";
import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";
import { targetedTestsRuling } from "./targeted-tests-ruling.mjs";
import { prRulesFor } from "./pr-facts.mjs";
import { capturedJson, firstLine } from "../../../lib/vibe/scripts/captured-json.mjs";
import { redactSecrets } from "../../../lib/vibe/scripts/secret-redaction.mjs";
import { readGitInventory } from "../../../lib/vibe/scripts/git-inventory.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { bodyCriteriaIds } from "./criteria-list.mjs";
import { reusableReviewRoles } from "./review-impact.mjs";
import { comparisonStoryReader, STORY_MODULE, validationDiff, ValidationChange } from "../../../lib/vibe/scripts/validation-diff.mjs";

const { sameSource, sourceIdentity } = await vibeCore("lib/vibe/scripts/tested-head.mjs");
const { evidenceFingerprint, readEvidence } = await vibeCore("lib/handoff/scripts/handoff-evidence.mjs");
const { publicationReviewWarnings, reviewCoverageWarning, reviewReceiptProblems, reviewReceiptWarnings } = await vibeCore("lib/handoff/scripts/review-receipts.mjs");
const { branchReviewPasses } = await vibeCore("lib/handoff/scripts/code-review-pass.mjs");
const { EVIDENCE_KEYS, checkedMergeProblem, gatePath, handoffDefaultBranch, memberNameProblems, mergeTargets, pathCitationProblem, readReviewEvidence, reviewFindingProblems, sessionMembers } = await vibeCore("lib/handoff/scripts/handoff-gate-check.mjs");
const { exitOnProviderBroken, sessionBinding } = await vibeCore("lib/vibe/scripts/provider.mjs");
const { changedPaths, readVisualQaFindings, recordVerifiedDispositions, visualQaRequired } = await vibeCore("lib/vibe/scripts/required-visual-qa.mjs");
const { placementLineProblem } = await vibeCore("lib/fleet-orchestrator/scripts/delivery-placement.mjs");
const { readSessionRecord } = await vibeCore("lib/vibe/scripts/session-record.mjs");
const { passedGateHeads, proofGateProblems, proofTicketText, recordGatePass } = await vibeCore("lib/handoff/scripts/proof-receipts.mjs");
const { e2eGateProblems } = await vibeCore("lib/handoff/scripts/e2e-gate-check.mjs");
const { OVERRIDE_CHECKS, sessionGateOverride, readPrBodyEvidence } = await vibeCore("lib/handoff/scripts/gate-override.mjs");
const FETCH_TIMEOUT_MS = 120_000;
const AUDIT_TIMEOUT_MS = 120_000;
// Inventory can deepen a shallow checkout and run its existing fallback searches.
const INVENTORY_TIMEOUT_MS = 40 * 60_000;

/** Refresh the checkout's default comparison branch before recording a publication witness. */
function fetchDefaultBranch(worktree) {
  const branch = handoffDefaultBranch(worktree);
  const result = spawnSync("git", ["-C", worktree, "fetch", "--quiet", "origin", `refs/heads/${branch}:refs/remotes/origin/${branch}`],
    { encoding: "utf8", timeout: FETCH_TIMEOUT_MS });
  reportStepTimeout(result, `current ${branch} fetch`, FETCH_TIMEOUT_MS);
  if (result.status !== 0) {
    throw new Error(`current ${branch} fetch failed: ${String(result.stderr || result.error?.message || result.stdout).trim().split("\n")[0]}`);
  }
}

/** Preserve the step's identity when spawnSync returns a timeout with empty output. */
function reportStepTimeout(result, step, timeout) {
  if (result.error?.code === "ETIMEDOUT") throw new Error(`${step} timed out after ${timeout / 1000}s`, { cause: result.error });
}

/** Report a bounded first-line preview without printing secrets or control characters. */
function auditPreview(stream) {
  const line = String(stream ?? "").split(/[\r\n\u2028\u2029]/, 1)[0];
  return JSON.stringify(redactSecrets(line).slice(0, 200));
}

/** The criteria audit's unit review arguments: the review of the completed work and the PRD and plan bodies it reads. */
export function unitReviewArgs({ review, prds = [], plans = [] }) {
  return [...(review ? ["--review", review] : []), ...prds.flatMap((prd) => ["--prd", prd]),
    ...plans.flatMap((plan) => ["--plan", plan])];
}

/** Parse verifier evidence without allowing duplicate importer envelopes to disappear in JSON.parse. */
export function parseRunsEvidence(file, bytes = readEvidence(file).text) {
  let index = 0;
  const whitespace = () => { while (/\s/.test(bytes[index] ?? "")) index += 1; };
  const string = () => {
    const start = index;
    index += 1;
    let escaped = false;
    while (index < bytes.length) {
      const char = bytes[index++];
      if (escaped) { escaped = false; continue; }
      if (char === "\\") { escaped = true; continue; }
      if (char === '"') return JSON.parse(bytes.slice(start, index));
    }
    throw new Error("unterminated JSON string");
  };
  const value = () => {
    whitespace();
    if (bytes[index] === '"') { string(); return; }
    if (bytes[index] === "{") { object(); return; }
    if (bytes[index] === "[") { array(); return; }
    const start = index;
    while (index < bytes.length && !/[\s,}\]]/.test(bytes[index])) index += 1;
    if (start === index) throw new Error("invalid JSON value");
  };
  const array = () => {
    index += 1;
    whitespace();
    if (bytes[index] === "]") { index += 1; return; }
    while (index < bytes.length) {
      value();
      whitespace();
      if (bytes[index] === "]") { index += 1; return; }
      if (bytes[index++] !== ",") throw new Error("invalid JSON array");
    }
    throw new Error("unterminated JSON array");
  };
  const object = () => {
    index += 1;
    const keys = new Set();
    whitespace();
    if (bytes[index] === "}") { index += 1; return; }
    while (index < bytes.length) {
      whitespace();
      if (bytes[index] !== '"') throw new Error("invalid JSON object key");
      const key = string();
      if (keys.has(key)) throw new Error(`verifier evidence has duplicate JSON key ${key}`);
      keys.add(key);
      whitespace();
      if (bytes[index++] !== ":") throw new Error("invalid JSON object");
      value();
      whitespace();
      if (bytes[index] === "}") { index += 1; return; }
      if (bytes[index++] !== ",") throw new Error("invalid JSON object");
    }
    throw new Error("unterminated JSON object");
  };
  value();
  whitespace();
  if (index !== bytes.length) throw new Error("trailing JSON input");
  try {
    return JSON.parse(bytes);
  } catch (error) {
    throw new Error(`invalid verifier evidence JSON: ${error.message}`);
  }
}

/** Why a pull-request inventory result cannot be recorded as passing, or null; a body-only result is never inventory evidence. */
export function inventoryGateProblem(inventory, allowDiffRuleOverride = false) {
  if (inventory.inventory === null) return `pull-request inventory is missing: ${inventory.inventoryProblem}`;
  if (!inventory.blocking?.prBody || !inventory.blocking?.prEvidence
    || (!inventory.ok && !(allowDiffRuleOverride && onlyDiffRulesBlocked(inventory)))) {
    return "pull-request inventory did not pass body and verifier evidence checks";
  }
  return null;
}

/** A ticketed inventory override does not cover any other failed check or missing result. */
function onlyDiffRulesBlocked(inventory) {
  return inventory.blocking?.diffRulesClear === false
    && Array.isArray(inventory.diffRules?.blocking) && inventory.diffRules.blocking.length > 0
    && Object.entries(inventory.blocking).every(([name, passed]) => name === "diffRulesClear" || passed === true);
}

/**
 * The visual QA verdict for the source at `head` against `baseOid` ({ required, reason, problems }): a diff
 * under the repository's UI paths needs `findings` for this source's tree (lib/vibe/scripts/required-visual-qa.mjs). Uncommitted
 * UI files cannot be covered, because visual QA runs on a commit. `criteria` returns the ids an intended overflow may
 * cite from the ticket and member bodies.
 */
export function visualQaGate(worktree, baseOid, head, findings, binding = sessionBinding(worktree), criteria = () => new Set()) {
  const git = (...args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
  const listed = (...args) => git(...args, "-z").split("\0").filter(Boolean);
  const uncommitted = [...listed("diff", "--name-only", "--no-renames", "HEAD"), ...readGitInventory(worktree, ["ls-files", "--others", "--exclude-standard", "-z"]).trim().split("\0").filter(Boolean)];
  const committed = visualQaRequired(binding, changedPaths(git, baseOid, head), comparisonStoryReader(git, baseOid, head));
  let dirty;
  if (uncommitted.some(file => STORY_MODULE.test(file))) {
    try { dirty = validationDiff(worktree, head).byPath; } catch { /* Keep the original path verdict. */ }
  }
  const pending = visualQaRequired(binding, uncommitted.filter(file => dirty?.get(file) !== ValidationChange.Play));
  const verdict = { ...(!committed.required && pending.required ? pending : committed),
    paths: [...new Set([...committed.paths, ...pending.paths])] };
  if (!verdict.required) return { ...verdict, problems: [] };
  const open = pending.paths;
  const problems = open.length ? [`uncommitted UI changes (${open.join(", ")}) have no visual QA: commit them, then run visual QA on that head`] : [];
  // A disclosed exception covers the missing capture only. Supplied findings and dirty UI still need verification.
  const override = !open.length && !findings && sessionGateOverride(worktree, head, OVERRIDE_CHECKS.VisualQa);
  if (override) return { ...verdict, problems, override: override.quote };
  const checked = readVisualQaFindings(findings, head, git, binding, { paths: verdict.paths, base: baseOid, criteria }, worktree);
  // Later checks without the repository or the decision table read this gate's verdict on the dispositions, bound
  // into the witness (recordHandoffGate); a run that does not pass withdraws it.
  const dispositions = recordVerifiedDispositions(findings, { ...checked, problems: [...problems, ...checked.problems] });
  return { ...verdict, fingerprint: checked.fingerprint, dispositions, carriedCaptures: checked.carriedCaptures, problems: [...problems, ...checked.problems] };
}

/** Recover accepted fleet evidence, preferring this source and including earlier team passes on this branch. */
function fleetHandoffReceipts(fleet, worktree, source, suppliedRoles) {
  const root = realpathSync(worktree);
  const selected = new Map();
  const passes = new Set(branchReviewPasses(worktree).filter(pass => pass.team && !pass.followUp).map(pass => pass.file));
  for (const helper of Object.values(readHelpers(fleet))) {
    const exact = sameSource(helper.source ?? {}, source);
    if (!helper.acceptedAt || helper.abandonedAt || helper.worktree !== root || (!exact && !passes.has(helper.reviewPass))
        || !helper.role || suppliedRoles.has(helper.role)) continue;
    // Older native helpers saved the runtime sidecar next to the canonical receipt.
    const sidecar = helper.runtimeEvidence?.path;
    const receipt = helper.reviewReceipt ?? (sidecar?.endsWith(".runtime.json")
      ? sidecar.slice(0, -".runtime.json".length) : null);
    if (!receipt) continue;
    const current = selected.get(helper.role);
    if (!current || (exact && !current.exact) || (exact === current.exact && current.at < helper.acceptedAt)) {
      selected.set(helper.role, { at: helper.acceptedAt, exact, receipts: [receipt] });
    } else if (exact === current.exact && current.at === helper.acceptedAt
        && !current.receipts.some(file => (file.path ?? file) === (receipt.path ?? receipt))) {
      current.receipts.push(receipt); // The receipt validator reports two equally current reviews.
    }
  }
  return [...selected.values()].flatMap(entry => entry.receipts);
}

/** Run the canonical inventory with PR body and verifier evidence before recording readiness. */
export function recordHandoffGate({ worktree, body, runs, ticket, rulings, base, receipts, audit, matrix, members = [], prds = [], plans = [], review, title, visualQa, fleet }, { runScript = spawnSync, warn = (line) => process.stderr.write(`${line}\n`) } = {}) {
  const witness = gatePath(worktree);
  if (existsSync(witness)) unlinkSync(witness);
  fetchDefaultBranch(worktree);
  const targets = mergeTargets(worktree, base);
  const mergeProblem = checkedMergeProblem(worktree, targets);
  if (mergeProblem) throw new Error(mergeProblem);
  const session = readSessionRecord(worktree);
  if (session?.prBodyStale) throw new Error(`PR body is stale after a scope change (${session.prBodyStale.reason}); refresh it with env-ctl pr-update before recording readiness`);
  const source = sourceIdentity(worktree);
  const bodyEvidence = readPrBodyEvidence(body);
  const bodyText = bodyEvidence.text;
  const binding = sessionBinding(worktree);
  const allowDiffRuleOverride = sessionGateOverride(worktree, source.head, OVERRIDE_CHECKS.HandoffGate);
  const reviewWarnings = [];
  const receiptEvidence = [];
  const loadReceipts = (files) => {
    for (const file of files) {
      try { receiptEvidence.push(...readReviewEvidence([file])); }
      catch (error) { reviewWarnings.push(`Could not read review receipt ${file}: ${error.message}`); }
    }
  };
  loadReceipts(receipts ?? []);
  if (fleet) {
    const suppliedRoles = new Set(receiptEvidence.map(({ receipt }) => receipt.role));
    try { loadReceipts(fleetHandoffReceipts(fleet, worktree, source, suppliedRoles)); }
    catch (error) { reviewWarnings.push(`Could not recover fleet review receipts: ${error.message}`); }
    visualQa ??= acceptedCriticFindings(worktree, source.head)?.path;
  }
  const parsedReceipts = receiptEvidence.map((entry) => entry.receipt);
  const checkedRuns = readEvidence(runs);
  const runsEvidence = parseRunsEvidence(runs, checkedRuns.text);
  let reusableRoles = new Set();
  try { reusableRoles = reusableReviewRoles(worktree, parsedReceipts, runsEvidence.qaImpactRequest); }
  catch (error) { reviewWarnings.push(`Could not check review receipt reuse: ${error.message}`); }
  const publicationProblems = publicationReviewWarnings(worktree, parsedReceipts, source, { reusableRoles, base: targets.base.oid });
  reviewWarnings.push(...publicationProblems);
  const reviewPassed = reviewWarnings.length === 0;
  // Bind independently valid receipts even when the complete review team could not be verified.
  const verifiedReviewReceipts = receiptEvidence.filter(({ receipt }) => {
    try {
      if (reviewReceiptProblems([receipt], receipt.source, { worktree, roles: [receipt.role], historical: true }).problems.length) return false;
      if (receipt.source.treeSha256 !== source.treeSha256 && !reusableRoles.has(receipt.role)) {
        const coverage = reviewCoverageWarning(receipt, { branchPass: publicationProblems.length === 0 && Boolean(receipt.reviewPass) });
        if (!reviewWarnings.includes(coverage)) reviewWarnings.push(coverage);
      }
      return true;
    } catch { return false; }
  }).map(({ fingerprint, receipt }) => ({ ...fingerprint, role: receipt.role }));
  const findings = [];
  for (const receipt of parsedReceipts) {
    try { reviewWarnings.push(...reviewReceiptWarnings(receipt, worktree).map(problem => `${receipt.role}: ${problem}`)); }
    catch (error) { reviewWarnings.push(`Could not check ${receipt.role} findings: ${error.message}`); }
    if (sameSource(receipt.source ?? {}, source) && Array.isArray(receipt.findings)) findings.push(...receipt.findings);
  }
  reviewWarnings.push(...reviewFindingProblems({ source, findings }, source));
  for (const warning of reviewWarnings) warn(`Warning: ${warning}`);
  // A body that verified a citation is bound below by the fingerprint of the bytes read here.
  const cited = new Map();
  const memberTickets = sessionMembers(worktree);
  const criteria = () => bodyCriteriaIds(ticket, members, memberTickets, (file) => {
    const { text, fingerprint } = readEvidence(file);
    cited.set(path.resolve(file), fingerprint);
    return text;
  });
  const bind = (file) => cited.get(path.resolve(file)) ?? evidenceFingerprint(file);
  const visual = visualQaGate(worktree, targets.base.oid, source.head, visualQa, binding, criteria);
  if (visual.problems.length) throw new Error(`visual QA is required (${visual.reason}): ${visual.problems.join("; ")}`);
  if (ticket && (!audit || !matrix)) throw new Error("criteria audit and matrix are required with a ticket");
  const naming = memberNameProblems(memberTickets, title, bodyText);
  if (naming.length) throw new Error(naming.join("; "));
  // Verify the placement recorded by the owning session.
  const placement = session?.status === "active" ? placementLineProblem(session.deliveryPlacement) : null;
  if (placement) throw new Error(placement);
  // A head that passed this gate counts; a pushed one does not, since a redeploy push never passed it (proof-scope.mjs).
  let proofAccepted = { passed: [] };
  let proofs;
  try {
    proofAccepted = { passed: passedGateHeads(worktree) };
    proofs = proofGateProblems(worktree, { base: targets.base.oid, bodyText,
      ticketText: proofTicketText(ticket, members.map((member) => member.slice(member.indexOf("=") + 1))), rulingsText: rulings ? readEvidence(rulings).text : undefined, runs: runsEvidence, accepted: proofAccepted });
  } catch (error) {
    proofs = [`could not check proof evidence: ${error.message}`];
  }
  for (const problem of proofs) warn(`PROOF-MISSING: ${problem}`);
  try {
    const ruling = targetedTestsRuling(runsEvidence, {
      ticketText: proofTicketText(ticket, members.map(member => member.slice(member.indexOf("=") + 1))),
      rulingsText: rulings ? readEvidence(rulings).text : undefined,
    });
    const desktopPrefix = ruling.id ? prRulesFor(binding).desktopSpecs : null;
    const ruledDesktopSpecs = desktopPrefix && Array.isArray(runsEvidence.targetedInventory?.entries)
      ? runsEvidence.targetedInventory.entries.filter(entry => entry?.kind === "e2e" && entry.path?.startsWith(desktopPrefix))
        .map(entry => entry.path) : [];
    for (const problem of e2eGateProblems(worktree, { base: targets.base.oid, binding, ruledDesktopSpecs })) warn(`E2E-NOT-RUN: ${problem}`);
  } catch (error) {
    warn(`E2E-NOT-RUN: could not check e2e evidence: ${error.message}`);
  }
  const evidenceInputs = { body, runs, ticket, rulings, audit, matrix, review };
  const evidence = { body: bodyEvidence.fingerprint, runs: checkedRuns.fingerprint };
  const manifest = new Map();
  for (const key of EVIDENCE_KEYS) {
    const file = evidenceInputs[key];
    if (!file) continue;
    evidence[key] ??= bind(file);
    manifest.set(path.resolve(file), evidence[key]);
  }
  for (const [key, entries] of [["members", members], ["prds", prds], ["plans", plans]]) {
    if (!entries.length) continue;
    evidence[key] = entries.map(entry => {
      const file = entry.slice(entry.indexOf("=") + 1);
      const saved = bind(file);
      manifest.set(path.resolve(file), saved);
      return saved;
    });
  }
  const childOptions = { encoding: "utf8", input: JSON.stringify([...manifest]) };
  let criteriaProblems = [];
  if (ticket) {
    const criteria = runScript(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), "criteria-audit.mjs"),
      "--bound-inputs", "--worktree", worktree, "--ticket", ticket, "--audit", audit, "--matrix", matrix, "--at", "head",
      ...members.flatMap((member) => ["--member", member]), ...unitReviewArgs({ review, prds, plans }), ...(rulings ? ["--rulings", rulings] : [])],
      { ...childOptions, timeout: AUDIT_TIMEOUT_MS });
    reportStepTimeout(criteria, "acceptance criteria audit", AUDIT_TIMEOUT_MS);
    if (criteria.error || criteria.status !== 0) {
      throw new Error(`acceptance criteria audit failed: ${criteria.stderr || criteria.stdout || criteria.error?.message || "child exited without a report"}`);
    }
    let auditResult;
    try { auditResult = capturedJson(criteria.stdout); }
    catch (error) {
      const bytes = Buffer.byteLength(criteria.stdout ?? "");
      throw new Error(`acceptance criteria audit returned unreadable JSON: ${firstLine(error.message)}`
        + `; stdout (${bytes} bytes), first line: ${auditPreview(criteria.stdout)}; stderr first line: ${auditPreview(criteria.stderr)}`,
      { cause: error });
    }
    if (typeof auditResult?.ok !== "boolean" || !Array.isArray(auditResult.problems)
      || auditResult.problems.some(problem => typeof problem !== "string") || auditResult.ok !== (auditResult.problems.length === 0)) {
      throw new Error("acceptance criteria audit returned an invalid report");
    }
    if (!auditResult.ok) {
      if (auditResult.knownGapProblems?.length) throw new Error(auditResult.knownGapProblems.join("; "));
      criteriaProblems = auditResult.problems;
      policyAdvisory({ code: "CRITERIA_UNVERIFIED", worktree, found: criteriaProblems.join("; "),
        suggest: "update the criteria audit with the evidence or reason for each gap" }, { emit: warn });
    }
  }
  const args = [path.join(path.dirname(fileURLToPath(import.meta.url)), "handoff-inventory.mjs"),
    "--bound-inputs", "--report-steps", "--worktree", worktree, "--phase", "pull-request", "--body", body, "--runs", checkedRuns.fingerprint.path, "--runs-sha256", checkedRuns.fingerprint.sha256,
    "--commit", execFileSync("git", ["-C", worktree, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    ...(ticket ? ["--ticket", ticket] : []), ...(rulings ? ["--rulings", rulings] : []), ...members.flatMap((member) => ["--ticket", member.slice(member.indexOf("=") + 1)])];
  const result = runScript(process.execPath, args, { ...childOptions, maxBuffer: 64 * 1024 * 1024, timeout: INVENTORY_TIMEOUT_MS });
  const progress = (result.stderr ?? "").split("\n");
  const lastStep = progress.findLast((line) => line.startsWith("inventory step: "))?.slice("inventory step: ".length);
  const inventoryStep = lastStep ? "pull-request inventory (" + lastStep + ")" : "pull-request inventory";
  reportStepTimeout(result, inventoryStep, INVENTORY_TIMEOUT_MS);
  let inventory;
  try { inventory = capturedJson(result.stdout); }
  catch { throw new Error(`${inventoryStep} failed: ${progress.filter((line) => !line.startsWith("inventory step: ")).join("\n").trim() || result.stdout || result.error?.message}`); }
  const overridden = result.status === 1 && allowDiffRuleOverride && onlyDiffRulesBlocked(inventory);
  if (result.status !== 0 && !overridden) {
    const blocking = Object.entries(inventory?.blocking ?? {}).filter(([, passed]) => passed === false).map(([check]) => check);
    const details = [
      inventory?.inventoryProblem, inventory?.pathPolicyProblem,
      ...(inventory?.forbidden ?? []).map(({ path: file }) => file),
      ...(inventory?.outsideAllowed ?? []).map(({ path: file }) => file),
      ...(inventory?.unexplainedLockfileEntries ?? []), ...(inventory?.trackedLocalPlans ?? []),
      ...(inventory?.runLeftovers?.paths ?? []), inventory?.runLeftovers?.fix,
      inventory?.publicationProblem, ...(inventory?.v1Stories ?? []),
      ...(inventory?.retitledStories ?? []).filter(({ replacement, citation }) => replacement === null && !citation),
      inventory?.diffRules?.frozenRenderDisposition?.problem,
      ...(inventory?.diffRules?.blocking ?? []), ...(inventory?.decisionTableProblems ?? []),
      ...(inventory?.prBodyProblems ?? []), ...(inventory?.prEvidenceProblems ?? []),
    ].filter(Boolean);
    const problem = [...blocking, ...details.map(item => typeof item === "string" ? item : JSON.stringify(item))].join(", ");
    throw new Error(`pull-request inventory failed: ${problem || result.stdout}`);
  }
  const problem = inventoryGateProblem(inventory, overridden);
  if (problem) throw new Error(problem);
  const branch = execFileSync("git", ["-C", worktree, "branch", "--show-current"], { encoding: "utf8" }).trim();
  if (!sameSource(source, sourceIdentity(worktree))) throw new Error("source changed while the handoff gate ran");
  if (evidenceFingerprint(body).sha256 !== bodyEvidence.fingerprint.sha256) throw new Error("PR body changed while the handoff gate ran");
  const boundReceipts = receiptEvidence.map((entry) => entry.fingerprint);
  const current = mergeTargets(worktree, base);
  const finalMergeProblem = checkedMergeProblem(worktree, current);
  if (finalMergeProblem) throw new Error(finalMergeProblem);
  const citationProblem = pathCitationProblem(worktree, inventory.pathCitations, inventory.pathCitationEvidence);
  if (citationProblem) throw new Error(citationProblem);
  const frozenRenderDisposition = inventory.diffRules?.frozenRenderDisposition;
  const frozenRender = frozenRenderDisposition?.verdict || frozenRenderDisposition?.disclosure ? { frozenRenderDisposition } : {};
  const rejected = inventory.diffRules?.rejected;
  const rejectedFindings = rejected?.length ? { rejectedFindings: rejected } : {};
  writeFileSync(witness, `${JSON.stringify({ branch, source, base: targets.base, main: targets.main, evidence, receipts: boundReceipts, verifiedReviewReceipts,
    ...(inventory.pathCitations?.length ? { pathCitations: inventory.pathCitations, pathCitationEvidence: inventory.pathCitationEvidence } : {}),
    reviewCarry: [...reusableRoles].sort(), memberTickets, unitReviewPassed: Boolean(review) && criteriaProblems.length === 0,
    ...(criteriaProblems.length ? { criteriaProblems } : {}),
    visualQa: { required: visual.required, reason: visual.reason, findings: visual.fingerprint ?? null, ...(visual.override ? { override: visual.override } : {}), ...(visual.dispositions ? { dispositions: visual.dispositions } : {}),
      ...(visual.carriedCaptures?.length ? { carriedCaptures: visual.carriedCaptures } : {}) }, inventoryPassed: true,
    prBodyPassed: true, prEvidencePassed: true, reviewPassed, ...(reviewWarnings.length ? { reviewWarnings } : {}),
    ...frozenRender, ...rejectedFindings, proofAccepted, ...(overridden ? { inventoryOverride: "diffRulesClear" } : {}) })}\n`, { mode: 0o600 });
  if (!proofs.length && !criteriaProblems.length) recordGatePass(worktree, source);
  return { branch, source, ...frozenRender, ...rejectedFindings, ...(criteriaProblems.length ? { criteriaProblems } : {}) };
}

if (isEntryPoint(import.meta.url)) {
  exitOnProviderBroken();
  const { values } = parseArgs({ options: { worktree: { type: "string" }, body: { type: "string" }, runs: { type: "string" }, ticket: { type: "string" }, rulings: { type: "string" }, base: { type: "string" }, receipt: { type: "string", multiple: true }, audit: { type: "string" }, matrix: { type: "string" }, member: { type: "string", multiple: true }, prd: { type: "string", multiple: true }, plan: { type: "string", multiple: true }, review: { type: "string" }, "fleet-dir": { type: "string" }, title: { type: "string" }, "visual-qa": { type: "string" } } });
  if (!values.worktree || !values.body || !values.runs || !values.base) throw new Error("Usage: handoff-gate.mjs --worktree <wt> --base <current base ref> --body <file> --runs <file> [--receipt <reviewer.json> ...] [--ticket <file> --audit <file> --matrix <file> [--member <slug>=<file> ...] [--prd <slug>=<file> ...] [--plan <slug>=<file> ...] [--review <review.json>] [--title <PR title>]] [--rulings <program rulings file>] [--visual-qa <findings.json for this head>]");
  values.receipts = values.receipt;
  values.visualQa = values["visual-qa"];
  values.fleet = values["fleet-dir"];
  values.members = values.member ?? [];
  values.prds = values.prd ?? [];
  values.plans = values.plan ?? [];
  if ((values.prds.length || values.plans.length || values.review) && !values.ticket) throw new Error("--prd, --plan and --review need --ticket, --audit and --matrix: the unit review runs inside the criteria audit");
  if (values.members.length && !values.ticket) throw new Error("--member needs --ticket, --audit and --matrix: member criteria are audited with the session's own ticket");
  process.stdout.write(`${JSON.stringify(recordHandoffGate(values))}\n`);
}
