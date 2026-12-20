#!/usr/bin/env node
// Capture source-bound review receipts from the owned Claude launcher or a
// managed Codex App Server thread plus its helper-owned FINAL artifact.
import { capturedJson } from "../../vibe/scripts/captured-json.mjs";
import { createHash } from "node:crypto";
import { chmodSync, constants, copyFileSync, existsSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { EVENT_PREFIX, parseGenericCallback } from "../../../skills/cl-sweep/scripts/native-app-server-orchestrator.mjs";
import { evidenceArray, evidenceFingerprint, evidenceObject, readEvidence } from "./handoff-evidence.mjs";
import { absoluteGitDir, git } from "../../vibe/scripts/session-record.mjs";
import { committedSourceIdentity, sameSource, sourceIdentity, validSourceIdentity } from "../../vibe/scripts/tested-head.mjs";
import { premiseProblems } from "./review-premises.mjs";
import { acquireLedgerLock, read as readHelpers, write as writeHelpers, verifiedFinalReport } from "../../fleet-orchestrator/scripts/helpers.mjs";
import { policyAdvisory } from "../../vibe/scripts/policy-advisory.mjs";
import { writeAtomic } from "../../vibe/scripts/owned-state.mjs";
import { graphAliases } from "./mcp-tool-names.mjs";
import { advisoryCriticQuestions, reviewQuestions, unmatchedQuestionProblems } from "./review-context.mjs";
import { codexGraphSetupProblem, readCodexReviewTurn } from "./codex-review-runtime.mjs";
import { exitOnProviderBroken } from "../../vibe/scripts/provider.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { DATABASE_REVIEW_ROLE } from "./database-change-gate.mjs";

import { REVIEW_ROLES } from "./code-review-roles.mjs";
import { branchReviewPasses, reviewMemberRecorded, reviewPassFor } from "./code-review-pass.mjs";
export { REVIEW_ROLES };

const SUPPORTED_ROLES = [...REVIEW_ROLES, DATABASE_REVIEW_ROLE];

const ROLE_ALIASES = Object.freeze({
  database: DATABASE_REVIEW_ROLE,
  verifier: "vibe-verify-worker", guardrails: "vibe-guardrails-reviewer", adversarial: "vibe-adversarial-reviewer",
  storybook: "vibe-storybook-decomposer",
});

/** The agent a review `--role` names: its agent name, that name without `vibe-`, or a short role such as `verifier`. */
export function resolveReviewRole(role) {
  if (role === "visual-qa-critic" || SUPPORTED_ROLES.includes(role)) return role;
  const resolved = ROLE_ALIASES[role] ?? SUPPORTED_ROLES.find((name) => name === `vibe-${role}`);
  if (resolved) return resolved;
  const accepted = ["visual-qa-critic", ...SUPPORTED_ROLES, ...Object.keys(ROLE_ALIASES)];
  throw new Error(`Unknown review role: ${role}. Use one of ${accepted.join(", ")}`
    + (role === "reviewer" ? "; reviewer is ambiguous: name guardrails or adversarial" : ""));
}

/**
 * Tool calls, final session identity and the model the CLI ran, from a launcher-owned stream trace. The model is
 * what every CLI init record and every assistant message name; it is null unless they all name one model.
 */
export function reviewTraceFacts(traceText) {
  const events = traceText.split("\n").filter(Boolean).map(line => JSON.parse(line));
  const toolCalls = events.flatMap(event => event?.message?.content ?? [])
    .filter(block => block?.type === "tool_use" && typeof block.name === "string")
    .map(block => block.name);
  const final = events.findLast(event => event?.type === "result");
  return { toolCalls, sessionId: final?.session_id ?? null, model: traceModel(events) };
}

/** Tool names from the granted graph capability that the launched worker actually used. */
export function graphCalls(result, trace) {
  if (!Array.isArray(result.graphToolAliases) || !result.graphToolAliases.every(name => typeof name === "string")) {
    throw new Error("launcher graph capability aliases are missing");
  }
  return trace.toolCalls.filter(name => result.graphToolAliases.includes(name));
}

/** Report graph coverage without invalidating authenticated review evidence. */
export function reviewGraphAdvisory({ role, worktree, problem, recorded = false }) {
  const finding = { code: "GRAPH_EVIDENCE_REQUIRED",
    found: problem ?? `${role}: graph capability was available but no graph call appears in trace`,
    suggest: "use the granted graph when checking any remaining findings" };
  return recorded ? finding : policyAdvisory({ ...finding, worktree });
}

/** Capture one mandatory reviewer's actual launcher result and graph trace. */
export function captureReviewReceipt({ worktree, resultFile, outFile, role, takeover: expected }) {
  if (!SUPPORTED_ROLES.includes(role)) throw new Error(`unknown review role ${role}`);
  const resultEvidence = readEvidence(resultFile);
  const result = evidenceObject(resultEvidence);
  if (result.runtime !== "claude" || result.agentName !== role || result.status !== "DONE" || !result.sessionId || !result.requestId || !result.tracePath) {
    throw new Error(`${role}: launcher result needs matching role, DONE and completion identity`);
  }
  if (!validSourceIdentity(result.source)) throw new Error(`${role}: launcher source identity is missing or invalid`);
  if (result.worktree === undefined) {
    throw new Error(`${role}: launcher result has no worktree field, so an older launcher wrote it (version skew); relaunch the reviewer with the current launcher`);
  }
  if (result.worktree !== realpathSync(worktree)) throw new Error(`${role}: launcher worktree differs from captured worktree`);
  const takeover = takeoverBinding(role, result, worktree, expected);
  const trace = readEvidence(result.tracePath);
  if (result.traceSha256 !== undefined && trace.fingerprint.sha256 !== result.traceSha256) {
    throw new Error(`${role}: trace changed since the launcher completed`);
  }
  const facts = reviewTraceFacts(trace.text);
  if ((result.workerId !== undefined && result.workerId !== result.sessionId) || facts.sessionId !== result.sessionId) throw new Error(`${role}: trace completion identity differs from launcher result`);
  const usedGraphCalls = graphCalls(result, facts);
  const reviewWarnings = (result.advisories ?? []).map((advisory) => advisory.found);
  const graphMissing = result.graphToolAliases.length > 0 && usedGraphCalls.length === 0;
  if (graphMissing) {
    const warning = reviewGraphAdvisory({ role, worktree,
      recorded: result.advisories?.some((advisory) => advisory.code === "GRAPH_EVIDENCE_REQUIRED") });
    if (!reviewWarnings.includes(warning.found)) reviewWarnings.push(warning.found);
  }
  const source = result.source;
  const reviewPass = recordedReviewPass(worktree, result.reviewPass, role, result.requestId, source);
  // Launcher output usually lives in scratch the writer later deletes; the receipt verifies against copies kept with it.
  const keptDir = keptEvidenceDir(worktree, outFile);
  // Separate receipts can have the same basename. Recapture must also leave the earlier fingerprint's bytes intact.
  const receiptKey = createHash("sha256").update(path.resolve(outFile)).digest("hex");
  const kept = (evidence, suffix) => keepEvidence(evidence,
    path.join(keptDir, `review-${receiptKey}.${evidence.fingerprint.sha256}.${suffix}`));
  const receipt = { role, runtime: result.runtime, worktree: realpathSync(worktree), source, result: kept(resultEvidence, "result.json"), trace: kept(trace, "trace.jsonl"), sessionId: result.sessionId,
    requestId: result.requestId, ...(reviewPass ? { reviewPass } : {}), graphStatus: graphMissing ? "missing" : result.graphToolAliases.length === 0 ? "unavailable" : "used",
    ...(reviewWarnings.length ? { reviewWarnings } : {}),
    graphCalls: usedGraphCalls, findings: result.data?.findings, ...(result.data?.questions ? { questions: result.data.questions } : {}), model: facts.model, ...(takeover ? { takeover } : {}) };
  writeFileSync(outFile, `${JSON.stringify(receipt)}\n`, { mode: 0o600 });
  return receipt;
}

/** Team membership is bound to the authenticated launcher owner and review source. */
function recordedReviewPass(worktree, passFile, role, owner, source) {
  const pass = passFile && reviewPassFor(worktree, passFile);
  return pass?.team && sameSource(pass.source, source) && reviewMemberRecorded(pass, role, owner)
    ? pass.file : undefined;
}

/** Where a receipt's evidence copies live: beside the receipt inside the worktree's git directory, else in that directory. */
function keptEvidenceDir(worktree, outFile) {
  const gitDir = realpathSync(absoluteGitDir(worktree));
  const receiptDir = realpathSync(path.dirname(path.resolve(outFile)));
  return receiptDir === gitDir || receiptDir.startsWith(gitDir + path.sep) ? receiptDir : gitDir;
}

/** A private copy of authenticated evidence at `target`, refused unless its bytes still hash to the fingerprint read. */
function keepEvidence(evidence, target) {
  const temp = `${target}.${process.pid}.tmp`;
  copyFileSync(evidence.fingerprint.path, temp, constants.COPYFILE_EXCL);
  try {
    chmodSync(temp, 0o600);
    if (evidenceFingerprint(temp).sha256 !== evidence.fingerprint.sha256) throw new Error(`Evidence changed: ${evidence.fingerprint.path}`);
    renameSync(temp, target);
  } finally { rmSync(temp, { force: true }); }
  return evidenceFingerprint(target);
}

/**
 * Parse a native deliverable's body lines, those before its exact FINAL line (finalBodyLines in helpers.mjs).
 * Native reviewers can include the managed completion event immediately before the helper FINAL.
 */
export function nativeReviewResult(bodyLines, helper, completion) {
  const lines = [...bodyLines];
  if (lines.at(-1)?.startsWith(EVENT_PREFIX)) {
    try {
      const event = parseGenericCallback(lines.pop(), {
        session: { sessionId: completion.sessionId, threadId: helper.workerId, cwd: helper.worktree }, turnId: completion.turnId,
      });
      if (!event.terminal || event.status !== "completed") throw new Error();
    } catch { throw new Error("Invalid native FINAL completion event"); }
  }
  let result;
  const body = lines.join("\n").replace(/^\uFEFF/, "");
  try { result = capturedJson(body); } catch { /* Report invalid framing at the receipt boundary. */ }
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("Native FINAL requires one JSON review object before its completion markers");
  if (helper.kind === "critic") return advisoryCriticQuestions(result, helper.reviewCriteria);
  // Canonical agents previously used data.findings. Normalize before checking bound questions or publishing.
  const field = Object.hasOwn(result, "findings") || !Object.hasOwn(result.data ?? {}, "findings") ? "findings" : "data.findings";
  const findings = field === "findings" ? result.findings : result.data.findings;
  requireNativeArray(field, findings, "object");
  requireNativeArray("observedToolCalls", result.observedToolCalls, "string");
  result = { ...result, findings };
  try { return reviewQuestions(result, helper.reviewCriteria); }
  catch { return result; }
}

const jsonShape = value => value === undefined ? "missing" : value === null ? "null" : Array.isArray(value) ? "array" : typeof value;

function requireNativeArray(field, value, itemShape) {
  if (!Array.isArray(value)) throw new Error(`Native FINAL ${field}: expected an array of ${itemShape}s; got ${jsonShape(value)}`);
  const badIndex = value.findIndex(item => jsonShape(item) !== itemShape);
  if (badIndex !== -1) throw new Error(`Native FINAL ${field}: expected an array of ${itemShape}s; got ${jsonShape(value[badIndex])} at index ${badIndex}`);
}

/** Compare the supplied fields with the exact identity the launcher gave the reviewer. */
function requireNativeIdentity(result, fields) {
  for (const [field, expected] of Object.entries(fields)) {
    const actual = field.split(".").reduce((value, key) => value?.[key], result);
    if (actual !== expected) throw new Error(`Native FINAL ${field}: expected the supplied ${typeof expected}; got ${jsonShape(actual)}${typeof actual === typeof expected ? " with a different value" : ""}`);
  }
}

/** Capture a Codex-native helper's private FINAL artifact through its owning helper ledger. */
export async function captureNativeReviewReceipt({ worktree, orchDir, helperName, outFile, role, pass: passFile }, runtimeRead = readCodexReviewTurn) {
  if (!SUPPORTED_ROLES.includes(role)) throw new Error(`unknown review role ${role}`);
  const helper = readHelpers(orchDir)[helperName];
  if (!helper?.acceptedAt || helper.name !== helperName || helper.role !== role || helper.workerId === undefined) throw new Error(`${role}: native helper has no accepted owner and canonical role`);
  if (helper.loadedSkill?.runtime !== "codex" || realpathSync(worktree) !== realpathSync(helper.worktree)) throw new Error(`${role}: native helper belongs to another worktree or runtime`);
  const evidence = verifiedFinalReport(helper, helper.report?.path);
  const { report } = evidence;
  const result = nativeReviewResult(evidence.lines, helper, report.completion);
  requireNativeIdentity(result, { runtime: "codex", role, workerId: helper.workerId,
    "completion.status": "completed", "completion.sessionId": report.completion.sessionId, "completion.turnId": report.completion.turnId,
    "source.head": report.source.head, "source.diffSha256": report.source.diffSha256, "source.treeSha256": report.source.treeSha256 });
  if (helper.workerId !== report.completion.sessionId) throw new Error(`${role}: native owner is not the managed App Server thread`);
  const runtime = await runtimeRead(helper.workerId, report.completion.turnId);
  if (!runtime.cwd || realpathSync(runtime.cwd) !== realpathSync(helper.worktree)) throw new Error(`${role}: observed native turn belongs to another worktree`);
  if (runtime.sessionId !== helper.workerId || runtime.turnId !== report.completion.turnId || runtime.status !== "completed"
    || !Array.isArray(runtime.toolCalls) || runtime.toolCalls.some(name => typeof name !== "string")) {
    throw new Error(`${role}: managed App Server turn did not finish with readable tool items`);
  }
  const aliases = graphAliases(evidenceArray(evidence.capabilities));
  const usedGraphCalls = runtime.toolCalls.filter(name => aliases.includes(name));
  const graphMissing = aliases.length > 0 && usedGraphCalls.length === 0;
  const setupProblem = codexGraphSetupProblem(runtime, aliases);
  const graphWarning = graphMissing || setupProblem
    ? reviewGraphAdvisory({ role, worktree, problem: setupProblem ?? undefined }) : null;
  const reviewWarnings = [...(result.reviewWarnings ?? []), ...(graphWarning ? [graphWarning.found] : [])];
  const reviewPass = recordedReviewPass(worktree, passFile ?? helper.reviewPass, role, helperName, report.source);
  const receipt = { kind: "native-final", role, runtime: "codex", workerId: helper.workerId,
    helperName, orchDir: realpathSync(orchDir), worktree: realpathSync(worktree), source: report.source,
    result: evidence.record.fingerprint, trace: evidence.deliverable.fingerprint,
    capabilities: evidence.capabilities.fingerprint, sessionId: report.completion.sessionId,
    requestId: report.completion.turnId, graphStatus: graphMissing ? "missing" : aliases.length === 0 ? "unavailable" : "used",
    graphCalls: usedGraphCalls, ...(reviewPass ? { reviewPass } : {}), findings: result.findings,
    ...(result.questions ? { questions: result.questions } : {}), ...(reviewWarnings.length ? { reviewWarnings } : {}) };
  const unlock = await acquireLedgerLock(orchDir);
  const created = [];
  try {
    const ledger = readHelpers(orchDir);
    const current = ledger[helperName];
    if (current?.abandonedAt || current?.acceptedAt !== helper.acceptedAt ||
        current?.workerId !== helper.workerId || !isDeepStrictEqual(current.report, helper.report)) {
      throw new Error(`${role}: accepted helper changed before native evidence publication`);
    }
    const runtimeFile = `${outFile}.runtime.json`;
    if (current.runtimeEvidence && current.runtimeEvidence.path !== path.join(realpathSync(path.dirname(runtimeFile)), path.basename(runtimeFile))) {
      throw new Error(`${role}: native runtime evidence already belongs to another receipt`);
    }
    const runtimeEvidence = publishObject(runtimeFile, runtime, current.runtimeEvidence, created);
    const complete = { ...receipt, runtimeEvidence };
    if (!current.runtimeEvidence && !current.reviewReceipt && Array.isArray(result.data?.findings)) {
      repairLegacyReceipt(outFile, complete);
    }
    const reviewReceipt = publishObject(outFile, complete, current.reviewReceipt, created);
    if (!current.runtimeEvidence || !current.reviewReceipt) {
      current.runtimeEvidence = runtimeEvidence;
      current.reviewReceipt = reviewReceipt;
      writeHelpers(orchDir, ledger);
    }
    return complete;
  } catch (error) {
    // Preserve prior immutable files and undo only this attempt's writes while holding the owner's lock.
    for (const file of created) rmSync(file, { force: true });
    throw error;
  } finally { unlock(); }
}

/** Repair only the unlinked old serialization that dropped findings after the runtime file was written. */
function repairLegacyReceipt(file, complete) {
  if (!existsSync(file)) return;
  const legacy = { ...complete };
  delete legacy.findings;
  const evidence = readEvidence(file);
  if (isDeepStrictEqual(evidenceObject(evidence), legacy)) writeAtomic(file, complete);
}

/** A retry may finish interrupted publication only with the identical saved object. */
function publishObject(file, value, expected, created) {
  if (!isDeepStrictEqual(value, JSON.parse(JSON.stringify(value)))) {
    throw new Error(`${file}: native evidence must round-trip through JSON`);
  }
  if (!expected && !existsSync(file)) {
    writeAtomic(file, value, { exclusive: true });
    created.push(file);
  }
  const evidence = readEvidence(file, expected);
  if (!isDeepStrictEqual(evidenceObject(evidence), value)) {
    throw new Error(`${file}: existing native evidence differs`);
  }
  return evidence.fingerprint;
}

const OWNER_CHANGED = "native FINAL owner or evidence changed";

/** Diagnose questions and evidence behind reported findings without invalidating a receipt. */
export function reviewReceiptWarnings(receipt, worktree) {
  const warnings = [...new Set([...(Array.isArray(receipt.reviewWarnings) ? receipt.reviewWarnings : []),
    ...unmatchedQuestionProblems(receipt.questions, { advisory: true })])];
  if (receipt.findings === undefined) return warnings;
  if (!Array.isArray(receipt.findings)) return [...warnings, "structured findings must be a list when supplied"];
  return [...warnings, ...receipt.findings.flatMap((finding, index) => {
    if (typeof finding?.id !== "string" || !finding.id.trim() || typeof finding.blocking !== "boolean"
      || typeof finding.evidence !== "string" || !finding.evidence.trim()) return [`finding ${index + 1} needs id, blocking and evidence`];
    if (!finding.blocking) return [];
    const problems = premiseProblems(finding, worktree);
    const browser = finding.browserCase;
    if (browser && (browser.status !== "reproduced" || typeof browser.name !== "string" || !browser.name.trim()
      || !finding.premises?.some((premise) => premise?.evidence?.kind === "command"
        && JSON.stringify(premise.evidence).includes(browser.name)))) {
      problems.push(`${finding.id}: a browser case needs its reproducing runtime result before it can support the finding`);
    }
    return problems;
  })];
}

/** Check the team that ran on this branch, allowing subsequent fixes on the same branch. */
export function publicationReviewProblems(worktree, receipts, source, { base, reusableRoles } = {}) {
  const admissions = branchReviewPasses(worktree);
  if (!admissions.length) {
    // Existing branch receipts remain valid while teams migrate to pass recording.
    const { problems } = reviewReceiptProblems(receipts, source, { reusableRoles, worktree });
    return problems.length ? [...problems, "Supply receipts from the existing review, or complete the branch's first code review team pass"] : [];
  }
  const problems = [];
  for (const pass of admissions.toReversed()) {
    const label = `Review pass ${pass.number} (attempt ${pass.attempt})`;
    if (!pass.team || pass.followUp) {
      problems.push(`${label}: ${pass.followUp ? "a reviewer follow-up" : "an individual review"} cannot supply team evidence; recover the original team record and receipts`);
      continue;
    }
    const members = receipts.filter(receipt => receipt.reviewPass === pass.file);
    const issues = [];
    try {
      if (!reviewedHeadInHistory(worktree, pass.source.head, source.head)) {
        issues.push(`reviewed head ${pass.source.head} is outside the current branch history; recover the reviewed branch or record why its history changed`);
      }
      if (!pass.base || !base || git(worktree, ["merge-base", pass.base, base]) !== pass.base ||
          git(worktree, ["merge-base", base, pass.source.head]) !== git(worktree, ["merge-base", pass.base, pass.source.head])) {
        issues.push("the recorded base is missing or the comparison changed; restore the reviewed comparison");
      }
    } catch (error) {
      issues.push(`could not check the reviewed head and base: ${error.message}; restore the reviewed refs`);
    }
    const verified = reviewReceiptProblems(members, pass.source ?? {}, { worktree, roles: pass.roles, historical: true });
    for (const detail of verified.problems) {
      const role = pass.roles.find(name => detail.startsWith(`${name}:`));
      if (!role || members.some(member => member.role === role)) {
        issues.push(`${detail}; supply the original verified receipt for this pass`);
      } else if (pass.completedRoles && !pass.completedRoles.includes(role)) {
        issues.push(`${role}: reviewer did not complete; inspect the review launch result and record the gap`);
      } else {
        issues.push(`${role}: no usable receipt was supplied; capture it from the saved FINAL or launcher result`);
      }
    }
    for (const member of members) {
      try {
        if (!reviewMemberRecorded(pass, member.role, member.helperName ?? member.requestId)) {
          issues.push(`${member.role}: receipt owner does not match this launch; supply the original launcher's receipt`);
        }
      } catch (error) {
        issues.push(`${member.role}: could not read the launch owner: ${error.message}; recover the original launch record`);
      }
    }
    if (!issues.length) return [];
    problems.push(...issues.map(issue => `${label}: ${issue}`));
  }
  return problems;
}

function reviewedHeadInHistory(worktree, reviewedHead, currentHead) {
  try {
    git(worktree, ["merge-base", "--is-ancestor", reviewedHead, currentHead]);
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

/** Report missing or unreadable team evidence as a publication warning. */
export function publicationReviewWarnings(worktree, receipts, source, options) {
  try { return publicationReviewProblems(worktree, receipts, source, options); }
  catch (error) { return [`Could not verify a completed code review team pass: ${error.message}`]; }
}

/** Verify every mandatory role and collect its actual findings on the current source. */
export function reviewReceiptProblems(receipts, source, { reusableRoles = new Set(), worktree, roles = REVIEW_ROLES, historical = false } = {}) {
  if (!Array.isArray(receipts)) return { problems: ["review receipts must be a list"], findings: [] };
  const problems = receipts.some((receipt) => !roles.includes(receipt?.role)) ? ["review receipts include an unvalidated role"] : [];
  const findings = [];
  for (const role of roles) {
    const matched = receipts.filter(receipt => receipt?.role === role);
    if (matched.length !== 1) { problems.push(`${role}: need exactly one current launcher receipt`); continue; }
    const receipt = matched[0];
    if (worktree && receipt.worktree !== realpathSync(worktree)) { problems.push(`${role}: receipt belongs to another worktree`); continue; }
    if (!validSourceIdentity(receipt.source)) problems.push(`${role}: review source identity is missing or invalid`);
    else if (role === DATABASE_REVIEW_ROLE && !sameSource(receipt.source, source)) problems.push(`${role}: review source differs from current source`);
    else if (receipt.source.treeSha256 !== source.treeSha256 && !reusableRoles.has(role)) problems.push(reviewCoverageWarning(receipt));
    if (receipt.kind === "native-final") {
      try {
        const helper = readHelpers(receipt.orchDir)[receipt.helperName];
        // An abandoned or missing owner no longer vouches for the receipt, whatever its evidence says.
        if (!helper || helper.abandonedAt) throw new Error(OWNER_CHANGED);
        const evidence = verifiedFinalReport(helper, helper.report?.path, undefined, undefined, { stopping: historical });
        const equals = (left, right) => left?.path === right?.path && left?.sha256 === right?.sha256;
        if (helper.role !== role || helper.workerId !== receipt.workerId || !helper.acceptedAt || helper.loadedSkill?.runtime !== "codex" ||
            receipt.worktree !== realpathSync(helper.worktree) || receipt.runtime !== "codex" ||
            !equals(evidence.record.fingerprint, receipt.result) || !equals(evidence.deliverable.fingerprint, receipt.trace) ||
            !equals(evidence.capabilities.fingerprint, receipt.capabilities) ||
            !helper.runtimeEvidence || !equals(helper.runtimeEvidence, receipt.runtimeEvidence)) throw new Error(OWNER_CHANGED);
        const result = nativeReviewResult(evidence.lines, helper, evidence.report.completion);
        const runtime = evidenceObject(readEvidence(helper.runtimeEvidence.path, helper.runtimeEvidence));
        if (!runtime.cwd || realpathSync(runtime.cwd) !== realpathSync(helper.worktree)) throw new Error("native runtime worktree differs");
        if (result.runtime !== "codex" || result.role !== role || result.workerId !== helper.workerId
          || result.completion?.status !== "completed" || result.completion?.sessionId !== receipt.sessionId
          || result.completion?.turnId !== receipt.requestId || !sameSource(result.source ?? {}, receipt.source ?? {})
          || !sameSource(evidence.report.source, receipt.source ?? {})
          || JSON.stringify(result.findings) !== JSON.stringify(receipt.findings)
          || JSON.stringify(result.questions) !== JSON.stringify(receipt.questions)
          || runtime.sessionId !== helper.workerId || runtime.turnId !== receipt.requestId || runtime.status !== "completed"
          || !Array.isArray(runtime.toolCalls)) problems.push(`${role}: native FINAL content or capability evidence differs`);
      } catch (error) {
        problems.push(error.message === OWNER_CHANGED ? `${role}: ${OWNER_CHANGED}` : `${role}: native FINAL evidence cannot be read: ${error.message}`);
      }
      for (const finding of Array.isArray(receipt.findings) ? receipt.findings : []) findings.push({ ...finding, role });
      continue;
    }
    if (receipt.runtime !== "claude") {
      problems.push(`${role}: Codex review requires an accepted native FINAL receipt`);
      continue;
    }
    try {
      const result = evidenceObject(readEvidence(receipt.result.path, receipt.result));
      const trace = reviewTraceFacts(readEvidence(receipt.trace.path, receipt.trace).text);
      // A launcher older than the worktree field is held to the receipt's worktree by the identity checks below.
      if (result.worktree !== undefined && result.worktree !== receipt.worktree) problems.push(`${role}: launcher worktree differs from receipt`);
      if (result.runtime !== receipt.runtime || result.agentName !== role || result.status !== "DONE" || !sameSource(result.source ?? {}, receipt.source ?? {}) || result.sessionId !== receipt.sessionId
        || result.requestId !== receipt.requestId || trace.sessionId !== receipt.sessionId) problems.push(`${role}: completion identity differs`);
      if (receipt.reviewPass && receipt.reviewPass !== result.reviewPass) problems.push(`${role}: review pass differs from launcher output`);
      if (receipt.model !== undefined && receipt.model !== trace.model) problems.push(`${role}: recorded model differs from its trace`);
      if (JSON.stringify(result.data?.questions) !== JSON.stringify(receipt.questions)) problems.push(`${role}: questions differ from launcher output`);
      graphCalls(result, trace);
      if (JSON.stringify(result.data?.findings) !== JSON.stringify(receipt.findings)) problems.push(`${role}: findings differ from launcher output`);
    } catch (error) {
      const detail = error.message.startsWith("Evidence changed:") ? "launcher output or trace changed" : "launcher evidence could not be read";
      problems.push(`${role}: ${detail}: ${error.message}`);
    }
    for (const finding of Array.isArray(receipt.findings) ? receipt.findings : []) findings.push({ ...finding, role });
  }
  return { problems, findings };
}

/** Describe the scope of a verified review after the worktree changes. */
export function reviewCoverageWarning(receipt, { branchPass = false } = {}) {
  return `${receipt.role}: review covers tree ${receipt.source.treeSha256}; changes since are outside this receipt`
    + (branchPass ? "; later changes on this branch do not need another pass" : "");
}

/**
 * The model a Claude launcher receipt proves, re-read from its fingerprinted trace; null for a Codex receipt, a
 * receipt with no recorded model, a changed trace, or a recorded model the trace does not show.
 */
export function verifiedReviewModel(receipt, { requireOptIn = false } = {}) {
  if (receipt?.runtime !== "claude" || receipt.kind === "native-final" || typeof receipt.model !== "string") return null;
  try {
    const { model } = reviewTraceFacts(readEvidence(receipt.trace.path, receipt.trace).text);
    if (model !== receipt.model) return null;
    if (requireOptIn && evidenceObject(readEvidence(receipt.result.path, receipt.result)).reviewModelOptIn !== model) return null;
    return model;
  } catch { return null; }
}

function traceModel(events) {
  const inits = events.filter(event => event?.type === "system" && event.subtype === "init").map(event => event.model);
  const assistants = events.filter(event => event?.type === "assistant").map(event => event.message?.model);
  const models = new Set([...inits, ...assistants]);
  if (inits.length === 0 || assistants.length === 0 || models.size !== 1) return null;
  const [model] = models;
  return typeof model === "string" && model ? model : null;
}

/**
 * A PR takeover review runs with no vibe session; the launcher binds it to the PR URL, head commit and takeover
 * worktree. A result for the exact PR commit keeps that binding after the checkout advances.
 */
function takeoverBinding(role, result, worktree, expected) {
  const bound = result.takeover;
  if (bound === undefined) {
    if (expected) throw new Error(`${role}: launcher result has no takeover binding for ${expected.prUrl}`);
    return undefined;
  }
  if (typeof bound?.prUrl !== "string" || !/^[0-9a-f]{40}$/.test(bound?.headSha ?? "") || typeof bound?.worktree !== "string"
    || realpathSync(bound.worktree) !== realpathSync(worktree) || result.source.head !== bound.headSha
    || (!sameSource(result.source, sourceIdentity(worktree)) && !sameSource(result.source, committedSourceIdentity(worktree, bound.headSha)))) {
    throw new Error(`${role}: takeover binding differs from the reviewed pull request head or worktree`);
  }
  if (expected && (expected.prUrl !== bound.prUrl || expected.headSha !== bound.headSha)) {
    throw new Error(`${role}: takeover review is bound to ${bound.prUrl} at ${bound.headSha}, not the expected pull request head`);
  }
  return { prUrl: bound.prUrl, headSha: bound.headSha, worktree: realpathSync(bound.worktree) };
}

if (isEntryPoint(import.meta.url)) {
  exitOnProviderBroken();
  const { values } = parseArgs({ options: { worktree: { type: "string" }, result: { type: "string" }, out: { type: "string" }, role: { type: "string" }, native: { type: "boolean" }, "orch-dir": { type: "string" }, helper: { type: "string" }, "pr-url": { type: "string" }, head: { type: "string" } } });
  if (!values.worktree || !values.out || !values.role || Boolean(values["pr-url"]) !== Boolean(values.head)) throw new Error("Usage: review-receipts.mjs --worktree <wt> --role <role> --out <receipt.json> (--result <launcher-output.json> [--pr-url <url> --head <sha>] | --native --orch-dir <dir> --helper <name>)");
  const takeover = values.head ? { prUrl: values["pr-url"], headSha: values.head } : undefined;
  const receipt = values.native
    ? await captureNativeReviewReceipt({ worktree: values.worktree, orchDir: values["orch-dir"], helperName: values.helper, outFile: values.out, role: values.role })
    : captureReviewReceipt({ worktree: values.worktree, resultFile: values.result, outFile: values.out, role: values.role, takeover });
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
}
