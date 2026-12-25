import { execFileSync } from "node:child_process";
import { assertionStatements, expectationChanges, parseDiff } from "../../../skills/handoff/scripts/test-repair-moves.mjs";
import { isCollectedTestFile, isTestFile } from "../../../skills/vibe/scripts/test-files.mjs";
import { requirementsKey, workItemKey } from "../../../skills/vibe/scripts/tracker-key.mjs";
import { comparisonRef } from "../../vibe/scripts/fetched-default.mjs";
import { policyAdvisory } from "../../vibe/scripts/policy-advisory.mjs";
import { git } from "../../vibe/scripts/session-record.mjs";
import { codeHost } from "../../vibe/scripts/code-host.mjs";
import { proseLines } from "../../../shared/markdown-lines.mjs";
import { parseRulingRecords } from "../../fleet-orchestrator/scripts/ruling-records.mjs";
import { settlementSources } from "../../../skills/handoff/scripts/ruling-evidence.mjs";
import { currentLiveTicket, namesFile } from "../../../skills/handoff/scripts/path-citations.mjs";
import { readSessionRecord, sessionLiveTicket } from "../../vibe/scripts/session-record.mjs";
import { readFileSync } from "node:fs";
import { isProviderBroken } from "../../vibe/scripts/provider.mjs";

/** Match the bound tracker's keys or a labeled requirements document in a portable report. */
function sourcePattern(worktree) {
  return new RegExp(String.raw`(?<![\w#])(?:(?:${workItemKey(worktree)})\s+AC[- ]?\d+|(?:${requirementsKey(worktree)})|product requirements(?: document)?\s+(?<portableRequirements>${workItemKey(worktree)}))\b`, "i");
}
const RULING = /\bRuling\s+(\d{4}-\d{2}-\d{2})\b/i;
const CHANGE_SOURCE = /^\s*(?:-\s*)?Test expectation source:\s*(?:`([^`]+)`|(\S+))\s*(?:—|--|:)\s*(.+)$/i;
const BEHAVIOR = "(?:behavior|contract|requirement|semantics|policy|decision)";
const HUMAN = "(?:operator|human|user|person|requester)";
const DECISION = "(?:approved|ruled|decided)";
const MODIFIER = "(?:[a-z]+ly ){0,2}";
const HUMAN_CLAIM = new RegExp([
  `\\b${DECISION} (?:[\\w-]+ ){0,4}${BEHAVIOR}\\b`,
  `\\b${HUMAN} (?:has |had )?${MODIFIER}${DECISION}\\b`,
  `\\b${DECISION} by (?:the )?${HUMAN}\\b`,
  `\\b${BEHAVIOR} (?:is |was |has been )?${MODIFIER}${DECISION}\\b`,
].join("|"), "i");

/** Load dated decisions from the existing session and program ruling records. */
export function expectationRulings(worktree, read = settlementSources) {
  try { return read(worktree).filter(Boolean).flatMap(text => parseRulingRecords(text, { includeDate: true }).records); }
  catch { return []; }
}

function gitBlob(worktree, ref, file) {
  return execFileSync("git", ["show", ref + ":" + file], { cwd: worktree, encoding: "utf8", timeout: 8_000, maxBuffer: 8 * 1024 * 1024 });
}

function citedSource(text, rulings, pattern) {
  const citation = pattern.exec(text);
  if (citation) return citation.groups?.portableRequirements ?? citation[0];
  const date = RULING.exec(text)?.[1];
  if (!date) return null;
  const quoted = /["“]([^"”]+)["”]/.exec(text)?.[1];
  return quoted && rulings.some(row => row.date === date && row.decision.includes(quoted)) ? `Ruling ${date}` : null;
}

/** Claims in prose require their own source. Examples in fenced blocks and mere workflow status are outside this check. */
export function approvalClaimWarnings(text, rulings = [], worktree = null) {
  let pattern;
  return [...proseLines(text ?? "")].flatMap(([index, raw]) => {
    const prose = raw.replace(/`[^`]*`/g, "");
    return HUMAN_CLAIM.test(prose) && !citedSource(raw, rulings, pattern ??= sourcePattern(worktree)) ? [{ line: index + 1, text: prose.trim() }] : [];
  });
}

/** The source applies to a particular changed expectation, not every assertion in the PR. */
export function testExpectationEvidence(diff, text = "", { readers, rulings = [], worktree = null } = {}) {
  const sources = new Map();
  let pattern;
  for (const [, line] of proseLines(text)) {
    const reference = CHANGE_SOURCE.exec(line);
    if (!reference) continue;
    const source = citedSource(reference[3], rulings, pattern ??= sourcePattern(worktree));
    if (source) sources.set(reference[1] ?? reference[2], source);
  }
  return expectationChanges(parseDiff(diff), readers).map(row => ({
    ...row, source: sources.get(`${row.path}:${row.line}`) ?? "unsourced",
  }));
}

/** Dense combined Git hunks are where neither parent's version supplied the merge result. */
export function mergeResolutionHunks(diff) {
  const hunks = [];
  let file;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --cc ")) file = line.slice(10);
    else if (line.startsWith("+++ b/")) file = line.slice(6).replace(/\t$/, "");
    else if (file && line.startsWith("@@@")) {
      const range = /\+(\d+)(?:,(\d+))?\s+@@@/.exec(line);
      if (range) hunks.push({ path: file, line: Math.max(1, Number(range[1])), count: Number(range[2] ?? 1),
        review: isTestFile(file) || isCollectedTestFile(file) || !/\.(?:md|mdx|rst|adoc|txt)$/i.test(file) });
    }
  }
  return hunks;
}

function expectationDiffArgs(base, head) {
  return ["-c", "core.quotePath=false", "diff", "-U0", "--no-color", "--no-ext-diff", "--find-renames", base, head];
}

/** Carry a line and its assertion span across one parent edge. Editing the span invalidates its authority. */
function carryCitation(citation, file) {
  if (!file) return citation;
  if (file.status === "D" || file.status === "A") return null;
  let shift = 0;
  let stale = citation.stale;
  for (const hunk of file.hunks) {
    const removed = hunk.removed.length;
    const added = hunk.added.length;
    const first = hunk.oldStart + (removed === 0 ? 1 : 0);
    if (first > citation.end) break;
    if (first + removed <= citation.start) {
      shift += added - removed;
      continue;
    }
    stale = true;
    if (removed && citation.line >= first && citation.line < first + removed) {
      if (removed !== added) return null;
      shift = hunk.newStart - first;
      break;
    }
    if (first + removed <= citation.line) shift += added - removed;
  }
  const line = citation.line + shift;
  return { ...citation, path: file.path, line, stale,
    start: stale ? line : citation.start + shift, end: stale ? line : citation.end + shift };
}

/** Resolve branch citations in commit order so a reused line number cannot inherit stale authority. */
function historicalCitations(run, read, base, head, options, files) {
  const fields = run("log", "--reverse", "--topo-order", "-z", "--format=%H%x00%P%x00%B", `${base}..${head}`).split("\0");
  const at = new Map();
  let pattern;
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const [commit, parents, body] = fields.slice(index, index + 3);
    const rows = new Map();
    for (const parent of parents.split(" ")) {
      const inherited = at.get(parent);
      if (!inherited?.size) continue;
      const patches = parseDiff(run(...expectationDiffArgs(parent, commit), "--",
        ...new Set([...inherited.values()].map(row => `:(literal)${row.path}`))));
      const byPath = new Map(patches.map(file => [file.oldPath ?? file.path, file]));
      for (const row of inherited.values()) {
        const carried = carryCitation(row, byPath.get(row.path));
        if (carried) rows.set(`${carried.originalCommit}:${carried.originalPath}:${carried.originalLine}:${carried.path}:${carried.line}:${carried.stale}`, carried);
      }
    }
    const statements = new Map();
    for (const [, line] of proseLines(body)) {
      const match = CHANGE_SOURCE.exec(line);
      if (!match) continue;
      const target = /^(.*):([1-9]\d*)$/.exec(match[1] ?? match[2]);
      if (!target || !files.has(target[1]) || !citedSource(match[3], options.rulings, pattern ??= sourcePattern(options.worktree))) continue;
      const file = target[1], number = Number(target[2]);
      if (!statements.has(file)) {
        let assertions = [];
        try { assertions = assertionStatements(read(commit, file), { preserveSource: true }); }
        catch { /* A removed assertion or file can still have an exact-head citation. */ }
        statements.set(file, assertions);
      }
      const assertion = statements.get(file).find(entry => entry.line <= number && number <= entry.endLine);
      rows.set(`${commit}:${file}:${number}`, {
        path: file, line: number, start: assertion?.line ?? number, end: assertion?.endLine ?? number,
        originalPath: file, originalLine: number, originalCommit: commit, reference: match[3],
      });
    }
    at.set(commit, rows);
  }
  return [...(at.get(head)?.values() ?? [])];
}

/**
 * Every changed expectation between two commits with its source: the ticket criteria and rulings on record, and the
 * source line of any commit on the branch. The push and merge checks both read this, so they cannot disagree.
 */
function sourcedExpectations(run, read, base, head, { rulings, worktree, report = "" }) {
  const diff = run(...expectationDiffArgs(base, head));
  const options = { readers: { readBase: file => read(base, file), readHead: file => read(head, file) }, rulings, worktree };
  const changes = testExpectationEvidence(diff, "", options);
  if (!changes.length) return { changes, citations: [] };
  const citations = historicalCitations(run, read, base, head, options, new Set(changes.map(row => row.path)));
  const sources = [recordedExpectationReport(worktree, changes, rulings), ...citations.filter(row => !row.stale)
    .map(row => `Test expectation source: \`${row.path}:${row.line}\` — ${row.reference}`)].join("\n");
  // Read apart: an open code fence in the report must not hide the recorded sources.
  const reported = report ? testExpectationEvidence(diff, report, options) : [];
  return { citations, changes: testExpectationEvidence(diff, sources, options).map((row, index) =>
    row.source === "unsourced" && reported[index] ? reported[index] : row) };
}

/** Compare committed trees and report merge-only hunks even if later commits removed them. */
export function pushExpectationEvidence(worktree, { base, head = "HEAD", report = "", rulings = [] } = {}) {
  const run = (...args) => git(worktree, args, { timeout: 12_000 });
  let tip;
  let parent;
  try { tip = run("rev-parse", "--verify", "--end-of-options", `${head}^{commit}`); }
  catch (error) { throw Object.assign(error, { pushRef: "head" }); }
  try { parent = run("merge-base", "--", base ?? comparisonRef(run), tip); }
  catch (error) { throw Object.assign(error, { pushRef: "base" }); }
  const { changes } = sourcedExpectations(run, (ref, file) => gitBlob(worktree, ref, file), parent, tip, { rulings, worktree, report });
  const merges = run("rev-list", "--first-parent", "--merges", `${parent}..${tip}`).split("\n").filter(Boolean);
  return {
    changes,
    mergeHunks: merges.flatMap(commit => mergeResolutionHunks(run("-c", "core.quotePath=false", "show", "--cc", "--format=", "--no-color", "--no-ext-diff", "-U0", commit))
      .map(row => ({ ...row, commit }))),
    approvalClaims: approvalClaimWarnings(report, rulings, worktree),
  };
}

/** Write citations only where a recorded decision explicitly names the affected file or expectation. */
export function recordedExpectationLines(changes, ticket, criteria, rulings) {
  return changes.flatMap(({ path: file, line, source }) => {
    if (source !== "unsourced") return [];
    const target = `${file}:${line}`;
    const intent = /\b(?:expectations?|assertions?|tests?)\b/i;
    const match = criteria.filter(row => namesFile(row.text, file) && intent.test(row.text) &&
      (!row.text.includes(file + ":") || namesFile(row.text, target)));
    const rule = rulings.find(row => /^\d{4}-\d{2}-\d{2}$/.test(row.date ?? "") &&
      intent.test(row.decision) && namesFile(row.decision, target));
    const reference = match.length === 1 && ticket ? `${ticket} ${match[0].id}`
      : rule ? `Ruling ${rule.date} "${target}"` : null;
    return reference ? [`Test expectation source: \`${target}\` — ${reference}`] : [];
  });
}

/** Derive expectation citations from the bound ticket and operator record. */
function recordedExpectationReport(worktree, changes, rulings) {
  const ticket = worktree ? sessionLiveTicket(readSessionRecord(worktree) ?? {}) : null;
  let criteria = [];
  try { criteria = ticket ? currentLiveTicket(worktree, ticket, file => readFileSync(file, "utf8"))?.criteria ?? [] : []; }
  catch { /* A missing ticket snapshot supplies no authority. */ }
  return recordedExpectationLines(changes, ticket, criteria, rulings).join("\n");
}

/** Find the open PR for the branch that will receive the push, before its head changes. */
export function pushPullRequest(worktree, { head = "HEAD", branch } = {}, hostFactory = codeHost) {
  let branchName;
  try { branchName = branch ?? (head === "HEAD" ? git(worktree, ["branch", "--show-current"]) : head.replace(/^refs\/heads\//, "")); }
  catch { return null; }
  if (!branchName || /^[a-f0-9]{40}$/.test(branchName) || branchName.startsWith("-")) return null;
  let remoteHead;
  try { remoteHead = git(worktree, ["rev-parse", "--verify", "refs/remotes/origin/" + branchName], { timeout: 2_000 }); }
  catch { return null; }
  let host;
  try {
    host = hostFactory({ worktree, deadline: Date.now() + 3_000, runGh: (args, { cwd }) => execFileSync("gh", args, {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 3_000,
    }) });
  } catch { return null; } // A local Git origin has no pull request metadata.
  if (host.kind === "bitbucket") return host.findOpenPullRequest(branchName, remoteHead);
  try {
    const pr = host.pullRequest(branchName, "state,headRefName,baseRefOid,body");
    return pr.state === "OPEN" && pr.headRefName === branchName ? pr : null;
  } catch (error) {
    if (/no pull requests found/i.test(error.stderr ?? "")) return null;
    throw error;
  }
}

/** Return review inputs to the owning publisher before it calls push. */
export function pushReviewEvidence(worktree, options, dependencies = {}) {
  let mergeResolutionReview;
  const testExpectationAdvisories = advisePushExpectations(worktree, options, {
    ...dependencies, onEvidence: ({ mergeHunks }) => { mergeResolutionReview = mergeHunks.filter(row => row.review); },
  });
  return {
    ...(testExpectationAdvisories.length ? { testExpectationAdvisories } : {}),
    ...(mergeResolutionReview?.length ? { mergeResolutionReview } : {}),
  };
}

/** Push preparation stays advisory, while preserving actionable findings for the writer and independent reviewer. */
export function advisePushExpectations(worktree, options = {}, {
  inspect = pushExpectationEvidence, advisory = policyAdvisory, findPullRequest = pushPullRequest, onEvidence,
} = {}) {
  const notes = [];
  const warn = (code, found, suggest) => {
    notes.push(`${found}. ${suggest}.`);
    try { advisory({ code, worktree, found, suggest }); }
    catch { /* Advisory delivery cannot prevent a push. */ }
  };
  let evidence;
  let pr;
  // Ordinary commits may precede publication. The push entry point resolves the open PR.
  if (!options.base && !options.optionalBase) {
    try { pr = findPullRequest(worktree, options); }
    catch {
      warn("TEST_EXPECTATION_PR_BASE_UNAVAILABLE", "Could not look up the open pull request base",
        "Verify the comparison base before relying on this report");
    }
  }
  try {
    evidence = inspect(worktree, { rulings: expectationRulings(worktree), ...options,
      base: options.base ?? pr?.baseRefOid, report: [options.report, pr?.body].filter(Boolean).join("\n") });
    onEvidence?.(evidence);
  }
  catch (error) {
    // An unresolved ref cannot be pushed. A commit may precede selection of a comparison base.
    if (error.pushRef === "head" || (error.pushRef === "base" && options.optionalBase && !options.base && !pr?.baseRefOid)) return notes;
    warn("TEST_EXPECTATION_EVIDENCE_UNAVAILABLE", String(error.message).split("\n")[0], "Check the PR base and pushed commit, then rerun the evidence check");
    return notes;
  }
  for (const row of evidence.changes) warn("TEST_EXPECTATION_CHANGE", `${row.path}:${row.line} ${row.kind} — ${row.source}`,
    "Include this finding in the writer report and cite the human source for any intended change");
  for (const row of evidence.mergeHunks) warn(row.review ? "MERGE_RESOLUTION_REVIEW" : "MERGE_RESOLUTION_HUNK", `${row.commit} ${row.path}:${row.line} (${row.count} lines)`, row.review
    ? "Send this hunk to the independent read-only reviewer before pushing" : "Include this hunk in the writer report");
  for (const row of evidence.approvalClaims) warn("UNSOURCED_BEHAVIOR_CLAIM", `line ${row.line}: ${row.text}`, "Cite the ticket criterion, requirements document, or recorded human ruling");
  return notes;
}

const REFS_UNAVAILABLE = "the exact pull request base or head is unavailable for the test-expectation comparison";

function exactRefs(view) {
  return [view?.baseRefOid, view?.headRefOid].every(ref => /^[a-f0-9]{40}$/.test(ref ?? ""));
}

/** The changed expectations between a pull request's base and head that no source covers at their exact lines. */
function unsourcedExpectations(worktree, view, { rulings = expectationRulings(worktree), remoteGit } = {}) {
  const run = remoteGit ?? ((...args) => git(worktree, args, { timeout: 8_000 }));
  const read = remoteGit ? (ref, file) => remoteGit("show", ref + ":" + file) : (ref, file) => gitBlob(worktree, ref, file);
  const base = run("merge-base", view.baseRefOid, view.headRefOid);
  const { changes, citations } = sourcedExpectations(run, read, base, view.headRefOid, { rulings, worktree });
  const missing = changes.filter(row => row.source === "unsourced");
  // A removed block pairs several old lines with one new line, so name each place once.
  return { missing, citations, read, places: [...new Set(missing.map(row => row.path + ":" + row.line))].join(", ") };
}

/**
 * The one warning a merge prints about its test expectations, or null. An uncited or stale expectation and a check that
 * could not run are both only a warning, so nothing here throws. `options()` supplies the rulings and remote reader.
 */
export function mergeExpectationWarning(worktree, view, options = () => ({})) {
  const unchecked = reason => `Merge warning: test expectations could not be checked (${reason}). The merge goes on.`;
  if (!exactRefs(view)) return view?.number ? unchecked(REFS_UNAVAILABLE) : null;
  try {
    const { places } = unsourcedExpectations(worktree, view, options());
    return places ? `Merge warning: test expectations changed with no current source at ${places}. The merge goes on.` : null;
  } catch (error) {
    return unchecked(String(error?.stderr || error?.message || error).trim().split("\n")[0]);
  }
}

/** Why a pull request may not be opened over its changed test expectations, with how to cite each one, or null. */
export function mergeExpectationProblem(worktree, view, options = {}) {
  if (!exactRefs(view)) return view?.number ? REFS_UNAVAILABLE : null;
  try {
    const { missing, citations, read, places } = unsourcedExpectations(worktree, view, options);
    if (!missing.length) return null;
    const currentAssertions = new Map();
    const repairs = missing.map(row => {
      const target = `${row.path}:${row.line}`;
      const prior = citations.filter(entry => entry.stale && entry.path === row.path);
      let stale = prior.find(entry => entry.line === row.line);
      if (!stale && prior.length && row.kind === "changed-expectation") {
        if (!currentAssertions.has(row.path)) {
          currentAssertions.set(row.path, assertionStatements(read(view.headRefOid, row.path), { preserveSource: true }));
        }
        const span = currentAssertions.get(row.path).find(entry => entry.line <= row.line && row.line <= entry.endLine);
        if (span) stale = prior.find(entry => span.line <= entry.line && entry.line <= span.endLine);
      }
      return stale ? `Stale citation ${stale.originalPath}:${stale.originalLine} in ${stale.originalCommit.slice(0, 10)}. Re-cite the updated assertion with Test expectation source: \`${target}\` — <current authority> in a branch commit.` : null;
    }).filter(Boolean);
    return [`unsourced test-expectation changes at ${places}.`,
      ...new Set(repairs), "The merge guard reads Test expectation source: lines from branch commit messages and checks the session's ticket criteria and program rulings. It does not read the PR body."].join(" ");
  } catch (error) {
    if (isProviderBroken(error)) {
      if (/\bconnections?\b/i.test(error.message) && !error.message.includes("plugin-version.mjs check --connection")) {
        error.message += " Record the required connections with plugin-version.mjs check --connection, then retry.";
      }
      throw error;
    }
    const detail = String(error.stderr || error.message || error).trim();
    const missing = detail.split("\n").find(line => /(?:not a valid commit name|bad object|bad revision|unknown revision|invalid object name)\b/i.test(line)
      && [view.baseRefOid, view.headRefOid].some(ref => line.includes(ref)));
    if (missing) return `the pull request's test expectations could not be checked. Fetch base ${view.baseRefOid} and head ${view.headRefOid} in ${worktree ?? "the registered checkout"} and retry, or run from a checkout of the pull request's repository`;
    return `the pull request's test expectations could not be checked: ${detail.split("\n")[0]}`;
  }
}
