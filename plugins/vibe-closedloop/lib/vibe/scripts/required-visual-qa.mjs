import { captureCarryReason } from "../../../skills/handoff/scripts/qa-impact.mjs";
import { acceptedCriticFindings } from "./visual-critic-evidence.mjs";
import { capturedRuntime, isCaptureRuntime, recordedMainBaselines } from "./capture-ledger.mjs";
import { readEvidence } from "../../handoff/scripts/handoff-evidence.mjs";
import { farEndCoveragePasses, validFarEndCoverage } from "./viewport-overflow.mjs";
// Whether a change needs a visual QA pass before its pull request opens, a writer calls it ready, or it is
// merged, and whether the findings file offered for it covers the source being published. A user-visible pull
// request was opened and reported ready to merge with no visual QA on any head while the rule requiring it was
// prose only. This is the one copy: vibe's handoff gate (whose witness binds the verdict) and fleet board, and
// vibe's PR-create and merge guards all call it.
// The UI paths are the repository's own, from its provider recipe (`recipes.areas.ui`); a repository that
// declares none needs no visual QA here, and the verdict says so.
//
// A findings file is the fleet's finding-brief.mjs format ({"head": "<full sha>", "findings": [...]}, `[]` when
// QA found nothing), plus rounds with id, head, runtime and captures. Each capture records surface, target, viewport,
// theme, covered paths and a relative PNG. Renderable changed paths need a current capture or a reason bound by
// the accepted critic. Touched findings need a disposition.
// A blocking overflow entry passes only with a verified `disposition` in one of the two OVERFLOW_DISPOSITION forms:
// a decision-table row or criterion it was designed under, or a round on the base commit that shows the same entry.
// Every caller verifies it the same way here; one without the repository or the decision table accepts only what
// the handoff gate recorded as verified for the same findings bytes, and only while the gate's witness binds that
// record (recordVerifiedDispositions, coverage.gateWitness).

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { crc32, inflateSync } from "node:zlib";
import { comparisonStoryReader, validationChange, ValidationChange } from "./validation-diff.mjs";
import { fetchedDefaultBranch } from "./fetched-default.mjs";
import { providerDataOr, sessionBinding } from "./provider.mjs";
import { writeAtomic } from "./owned-state.mjs";
import { decisionTableRows, sessionDecisionTable } from "./session-artifact-paths.mjs";

export const VISUAL_QA_STEP = "run the repository's visual QA skill on the affected screens at this head, write its findings file "
  + "with captured rounds and give every touched-surface finding a disposition "
  + "(finding-brief.mjs --require-disposition)";

/** The native critic accepts a findings file with capture rounds. */
const CAPTURE_STEP = "use a native visual-qa-critic whose whole deliverable is the findings file's path, rounds included "
  + "(helpers.mjs start, final, accepted)";

/** What a findings file with no matching accepted critic needs: the critic's review of those exact bytes at this head. */
export const CRITIC_STEP = "have the visual-qa-critic review these findings at this head and accept its report "
  + `(helpers.mjs <orchDir> accepted <name> --report <report>, or codex-reviewer.mjs --role visual-qa-critic); when changed files need captures, ${CAPTURE_STEP}`;

const FULL_SHA = /^[0-9a-f]{40}$/;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const SINGLE_VALUE = /^[^\r\n|]{1,250}$/;
const SOURCE_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[a-zA-Z0-9_.@()[\]+/-]+$/;

/** The UI path prefixes the repository `binding` names declares (`recipes.areas.ui`), or none. */
function uiPaths(binding) {
  const ui = providerDataOr(binding, "recipes", "areas", null)?.ui;
  return Array.isArray(ui) ? ui : [];
}

/** Whether the repository `binding` names declares any UI paths; without them no diff needs visual QA here. */
export function declaresUiPaths(binding) {
  return uiPaths(binding).length > 0;
}

/** A file no screen renders: a test file, anything under a `__tests__` folder, or Markdown. */
export function neverRendered(file, readStory) {
  return /(?:^|\/)__tests__\//.test(file) || /\.(?:md|markdown)$/i.test(file) ||
    validationChange(file, readStory) !== ValidationChange.Other;
}

/**
 * { required, reason, paths } for `diffPaths` in the repository `binding` names: required when a changed file a
 * screen can render sits under one of its UI paths.
 */
export function visualQaRequired(binding, diffPaths, readStory) {
  const ui = uiPaths(binding);
  if (ui.length === 0) return { required: false, reason: "the repository declares no UI paths (provider recipe recipes.areas.ui)", paths: [] };
  const underUi = [...new Set(diffPaths.filter((file) => ui.some((prefix) => file.startsWith(prefix))))];
  if (underUi.length === 0) return { required: false, reason: "no changed file is under the repository's UI paths", paths: underUi };
  const paths = underUi.filter((file) => !neverRendered(file, readStory));
  if (paths.length === 0) return { required: false, reason: "every changed file under the repository's UI paths is a test, a play-only story change or a Markdown file", paths };
  return { required: true, reason: `${paths.length} changed file(s) under the repository's UI paths, first ${paths[0]}`, paths };
}

/** Check the PNG envelope, chunk checksums and decompressed scanline sizes before accepting a capture. */
export function completeCapturePng(bytes) {
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  const chunks = [];
  let expected = 0;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 8 + length;
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) return false;
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, end);
    if (offset === 8 && type !== "IHDR") return false;
    if (type === "IHDR") {
      if (offset !== 8 || length !== 13) return false;
      const width = data.readUInt32BE(0), height = data.readUInt32BE(4);
      const bits = data[8], color = data[9], channels = [1, 0, 3, 1, 2, 0, 4][color];
      if (!width || !height || !channels || ![1, 2, 4, 8, 16].includes(bits) || data[10] || data[11] || data[12] > 1) return false;
      const passes = data[12] ? [[0,0,8,8],[4,0,8,8],[0,4,4,8],[2,0,4,4],[0,2,2,4],[1,0,2,2],[0,1,1,2]] : [[0,0,1,1]];
      for (const [x, y, dx, dy] of passes) {
        if (width > x && height > y) expected += (1 + Math.ceil(Math.ceil((width-x)/dx)*channels*bits/8)) * Math.ceil((height-y)/dy);
      }
      if (expected > 128 * 1024 * 1024) return false;
    } else if (type === "IDAT") chunks.push(data);
    else if (type === "IEND") {
      if (length || end + 4 !== bytes.length || !chunks.length || !expected) return false;
      try { return inflateSync(Buffer.concat(chunks), { maxOutputLength: expected }).length === expected; }
      catch { return false; }
    }
    offset = end + 4;
  }
  return false;
}

/** Prove a capture is an actual PNG inside the directory that owns the findings record. */
function pngCapture(root, file) {
  if (typeof file !== "string" || !SOURCE_PATH.test(file) || !/\.png$/i.test(file)) return false;
  let fd;
  try {
    const resolved = realpathSync(path.resolve(root, file));
    if (!resolved.startsWith(root + path.sep)) return false;
    fd = openSync(resolved, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 64 * 1024 * 1024) return false;
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const length = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!length) return false;
      offset += length;
    }
    return completeCapturePng(bytes);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const desktopSurface = (surface) => /(?:^|[^a-z])desktop(?:[^a-z]|$)/i.test(surface);
const desktopPath = (file) => /(?:^|\/)desktop\//i.test(file);

/** Whether a capture's overflow probe matches its viewport and counts no more entries than containers it checked. */
function validProbe(capture) {
  const { overflow } = capture;
  return `${overflow?.width}x${overflow?.height}` === capture.viewport && Number.isSafeInteger(overflow?.checkedContainers)
    && overflow.checkedContainers >= 1 && Array.isArray(overflow.entries) && overflow.entries.length <= overflow.checkedContainers;
}

/** Whether one probe entry is well formed: a named container that really overflows on each axis it reports. */
function entryShape(entry) {
  const values = [entry?.scrollWidth, entry?.clientWidth, entry?.scrollHeight, entry?.clientHeight];
  return typeof entry?.path === "string" && entry.path.trim().length > 0
    && values.every((value) => Number.isSafeInteger(value) && value >= 0)
    && typeof entry.horizontal === "boolean" && typeof entry.vertical === "boolean" && typeof entry.blocking === "boolean"
    && (entry.horizontal || entry.vertical)
    && (!entry.horizontal || entry.scrollWidth > entry.clientWidth)
    && (!entry.vertical || entry.scrollHeight > entry.clientHeight);
}

const blocks = (entry) => (entry.path === ":root" && entry.horizontal) || entry.blocking;
const OVERFLOW_DISPOSITION = /^(intended|pre-existing):\s*(\S+)$/;
const CITED_ROW = /^(?:[^\s|:]+:)?[A-Z][A-Z0-9]*(?:-[A-Za-z0-9.]+)+$/;
/** A ticket criterion's id as the criteria audit names it, with its ticket's key when the ticket is a member. */
const CRITERION = /^(?:[^\s|:]+:)?AC-\d+[a-zA-Z]?$/;

/**
 * Why a blocking entry's disposition does not verify, or null when it does. `intended: <id>` needs a citable row whose
 * first cell is that id in the session decision table of `context.worktree`, or a criterion id that table, read here, does
 * not name in any row and `context.criteria` (the ids of the ticket and member bodies the caller was given) lists. A caller given
 * no bodies reads the recorded verdict for such a criterion, and never for a row; with `context.criteriaOnly` it reads
 * that verdict for nothing else.
 * The base-commit kind (OVERFLOW_DISPOSITION's second) cites a round id and needs a well-formed capture in that round of
 * the same target and viewport whose entry at the same path also blocked and overflowed at least as far, and the
 * recorded main baseline round on the base commit or its history. A caller without the decision table, or without the repository and its
 * base, accepts only what the handoff gate recorded as verified for these exact findings bytes (`context.recorded`).
 * Entries this call verifies itself are added to `context.verified`.
 */
function dispositionUnverified(entry, capture, round, root, context) {
  const [, kind, citation] = OVERFLOW_DISPOSITION.exec(String(entry.disposition ?? "").trim()) ?? [];
  if (!kind) return `its disposition must be "intended: <decision-table row or criterion>" or "pre-existing: <base round id>"`;
  const key = JSON.stringify([round.id, capture.target, capture.viewport, entry.path, entry.disposition]);
  const verified = () => {
    context.verified.push(key);
    return null;
  };
  const recorded = (reason, criterion = false) => ((criterion || !context.criteriaOnly) && context.recorded().has(key) ? null : `${reason}, and the handoff gate recorded no verdict for these findings`);
  if (kind === "intended") {
    if (!CITED_ROW.test(citation)) return `its intended disposition must cite a decision-table row or criterion id, not ${citation}`;
    const rows = context.decisionRows();
    if (rows?.citable.has(citation)) return verified();
    const criterion = CRITERION.test(citation) && !rows?.lines.some((line) => lineNames(line, citation));
    const missing = rows ? `its intended disposition cites ${citation}, which the session decision table does not hold`
      : "its intended disposition cannot be verified without the session decision table";
    if (!rows && (context.criteria || context.criteriaOnly)) return missing;
    if (!context.criteria) return rows && !criterion ? missing : recorded(missing, criterion);
    if (!criterion) return missing;
    return context.criteria().has(citation) ? verified() : `${missing}, and no ticket body given holds that criterion (--ticket, --member)`;
  }
  const cited = context.rounds.get(citation);
  if (!cited) return `its pre-existing disposition cites round ${citation}, which the findings file does not hold`;
  if (cited.runtime !== round.runtime) return `its pre-existing disposition cites ${cited.runtime} round ${citation} for runtime ${round.runtime}`;
  const width = (value) => value.scrollWidth - value.clientWidth;
  const same = cited.captures.some((before) => before?.target === capture.target && before?.viewport === capture.viewport && validProbe(before)
    && before.overflow.entries.some((prior) => entryShape(prior) && prior.path === entry.path && blocks(prior)
      && pngCapture(root, prior.farEndPng) && (!entry.horizontal || (prior.horizontal && width(entry) <= width(prior) + 1))));
  if (!same) return `its pre-existing disposition cites round ${citation}, whose capture of ${capture.target} at ${capture.viewport} does not show the same blocking entry at least as wide`;
  if (!context.baseGit || !FULL_SHA.test(context.base ?? "")) return recorded("its pre-existing disposition cannot be verified without the repository and its base commit");
  try { context.baseGit("merge-base", "--is-ancestor", cited.head, context.base); }
  catch { return `its pre-existing disposition cites round ${citation}, whose head is not on the base commit ${context.base}`; }
  const baseline = context.mainBaselines().find((entry) => entry.id === citation && entry.sha === cited.head);
  if (!baseline) {
    return `its pre-existing disposition cites round ${citation}, which is not the ticket's recorded main baseline`;
  }
  if (baseline.runtime != null && baseline.runtime !== cited.runtime) return `round ${citation} records a different runtime in the capture ledger`;
  return verified();
}

/** Check that the rest viewport has a complete scroll census and each scroller has a distinct far-end capture. */
function overflowProblems(capture, round, root, artifacts, context) {
  const { overflow } = capture;
  const visible = `${overflow?.width}x${overflow?.height}`;
  if (!validProbe(capture)) {
    return [`${round.id}: ${capture.target} at ${capture.viewport} needs its runtime overflow probe`];
  }
  const paths = new Set();
  return overflow.entries.flatMap((entry) => {
    const shape = entryShape(entry) && !paths.has(entry.path);
    if (!shape || artifacts.has(entry?.farEndPng) || !pngCapture(root, entry?.farEndPng)) {
      return [`${round.id}: ${capture.target} at ${visible} has incomplete or duplicate far-end scroll evidence`];
    }
    paths.add(entry.path);
    artifacts.add(entry.farEndPng);
    if (entry.horizontal && (entry.farEndCoverage !== undefined || !entry.blocking)) {
      const maxHeight = Math.min(overflow.height, entry.clientHeight);
      if (!validFarEndCoverage(entry.farEndCoverage, maxHeight)) {
        return [`${round.id}: ${capture.target} at ${visible} needs far-end foreground coverage for ${entry.path}`];
      }
      if (!farEndCoveragePasses(entry.farEndCoverage, maxHeight)) {
        const { filled, bands } = entry.farEndCoverage;
        const cause = entry.protruding?.x?.path ?? entry.path;
        return [`${round.id}: blank far-end viewport at ${capture.target} ${visible}: ${entry.path} has foreground in ${filled.length}/${bands} height bands; furthest box: ${cause}`];
      }
    }
    if (blocks(entry)) {
      const unverified = entry.disposition === undefined
        ? "a designed or base-commit overflow needs a verified disposition on the entry"
        : dispositionUnverified(entry, capture, round, root, context);
      if (unverified === null) return [];
      const cause = entry.protruding?.x?.path ?? entry.protruding?.y?.path ?? entry.path;
      return [`${round.id}: unintended overflow at ${capture.target} ${visible}: ${entry.path} (${entry.scrollWidth}/${entry.clientWidth}px); furthest box: ${cause}; ${unverified}`];
    }
    return [];
  });
}

/** The session decision table of `worktree`: the ids an intended disposition may cite (never a Current Code row) and every line; null when it cannot be read or has no row. */
function citableRows(worktree) {
  if (!worktree) return null;
  try {
    const text = readFileSync(sessionDecisionTable(worktree), "utf8");
    const rows = decisionTableRows(text);
    const citable = rows.filter(({ sections }) => !sections.some((section) => /\bcurrent code\b/i.test(section)));
    return rows.length ? { citable: new Set(citable.map(({ id }) => id)), lines: text.split(/\r?\n/) } : null;
  } catch {
    return null;
  }
}

const PLAIN_CRITERION = /^(?:([A-Z][A-Z0-9]*-\d+):)?AC-0*(\d+[A-Z]?)$/i;
const CRITERION_WORD = /(?<![A-Z])A[^A-Z0-9]{0,3}CS?(?![A-Z])|CRITERI(?:ON|A)(?![A-Z])/;
const ROW_MARKERS = /^(?:[\s>|*+-]|\d+[.)]\s|\[[ X]\])*/i;

/**
 * Whether a table line's first cell may name criterion `id`. A cell that is one plain id is compared by number, and by
 * member when both name one. Any other cell with a digit that has AC or criterion as a word, or an entity, may name it.
 */
function lineNames(source, id) {
  const line = source.replace(/\\\||[`]/g, " ").replace(/[\u2502\u2503\u00a6]/g, "|");
  if (!/\||<t[dhr]/i.test(line)) return false;
  const text = (/<t[dhr]/i.test(line) ? line : line.replace(ROW_MARKERS, "").split("|")[0]).normalize("NFKC").replace(/\p{Cf}/gu, "");
  const plain = PLAIN_CRITERION.exec(text.replace(/^[\s*_]+/, "").trimEnd().replace(/(?<![*_])[*_]+$/, ""));
  const cited = PLAIN_CRITERION.exec(id);
  if (plain && cited) return plain[2].toUpperCase() === cited[2].toUpperCase() && (!plain[1] || !cited[1] || plain[1].toUpperCase() === cited[1].toUpperCase());
  if (!/\d/.test(text)) return false;
  return /&(?!(?:amp|lt|gt|quot|nbsp);)#?\w+;/i.test(text) || [/<[^<>]*>|[*_~\\]/g, /[*_~\\]/g, /<[^<>]*>/g].some((markup) =>
    ["", " "].some((gap) => CRITERION_WORD.test(text.replace(markup, gap).toUpperCase())));
}

/**
 * Each changed path an `uncaptured` entry names, mapped to whether its reason stands: a plain repository path, a
 * single-line reason of at most 250 characters with no `|`, verdict exactly "accepted" in every entry for it, and
 * findings the visual reviewer accepted.
 */
function reasonVerdicts(record, changed, reviewed) {
  const verdicts = new Map();
  for (const entry of Array.isArray(record.uncaptured) ? record.uncaptured : []) {
    const file = entry?.path;
    if (typeof file !== "string" || !SOURCE_PATH.test(file) || !changed.includes(file)) continue;
    const stands = typeof entry.reason === "string" && entry.reason.trim() !== "" && SINGLE_VALUE.test(entry.reason)
      && entry.verdict === "accepted";
    verdicts.set(file, (verdicts.get(file) ?? true) && stands);
  }
  if ([...verdicts.values()].some(Boolean) && !reviewed()) for (const file of verdicts.keys()) verdicts.set(file, false);
  return verdicts;
}

/** Validate the capture ledger, including accepted reasons and verified blocking overflow. */
function captureProblems(record, root, current, changed, verification) {
  const { git, worktree, sourceWorktree = worktree, reviewed } = verification;
  const verdicts = changed ? reasonVerdicts(record, changed, () => reviewed) : new Map();
  const explained = (file) => verdicts.get(file) === true;
  const noRounds = !Array.isArray(record.rounds) || record.rounds.length === 0;
  if (noRounds && changed?.length && changed.every(explained)) return [];
  if (noRounds) return [`visual QA needs captured rounds${reviewed && changed?.length ? `: ${CAPTURE_STEP}` : ""}`];
  const defects = [];
  const covered = new Set();
  const roundIds = new Set();
  const artifacts = new Set();
  // A disposition may cite any round of the file, earlier or later, so index them before matching.
  const cited = new Map(record.rounds.filter((round) => SINGLE_VALUE.test(round?.id ?? "") && FULL_SHA.test(round.head ?? "")
    && Array.isArray(round.captures)).map((round) => [round.id, round]));
  let rows, baselines;
  const context = { ...verification, rounds: cited,
    decisionRows: () => (rows === undefined ? (rows = citableRows(worktree)) : rows),
    mainBaselines: () => (baselines ??= recordedMainBaselines(worktree)) };
  for (const round of record.rounds) {
    if (!SINGLE_VALUE.test(round?.id ?? "") || roundIds.has(round.id) || !FULL_SHA.test(round.head ?? "")
      || !isCaptureRuntime(round.runtime) || !Array.isArray(round.captures) || round.captures.length === 0) {
      defects.push("each QA round needs a unique id, full head, runtime and at least one capture");
      continue;
    }
    roundIds.add(round.id);
    const fresh = git ? sameTree(git, round.head, current) : current.length >= 7 && round.head.startsWith(current);
    for (const capture of round.captures) {
      const desktop = desktopSurface(capture?.surface ?? "");
      const shape = typeof capture?.surface === "string" && SINGLE_VALUE.test(capture.surface)
        && typeof capture.target === "string" && SINGLE_VALUE.test(capture.target)
        && /^\d{2,5}x\d{2,5}$/.test(capture?.viewport ?? "") && /^(light|dark)$/.test(capture?.theme ?? "")
        && Array.isArray(capture?.paths) && capture.paths.length > 0 && capture.paths.every((entry) => typeof entry === "string" && SOURCE_PATH.test(entry))
        && (round.runtime === "storybook" ? !/^\//.test(capture.target) : /^\//.test(capture.target))
        && (!desktop || round.runtime === "electron");
      if (!shape || artifacts.has(capture?.png) || !pngCapture(root, capture?.png)) {
        defects.push(`${round.id}: capture needs a unique PNG, surface, story or route, viewport, theme and changed UI paths; Desktop needs Electron`);
        continue;
      }
      try {
        const observed = capturedRuntime(path.resolve(root, capture.png), capture.target);
        if (round.runtime === "electron" && !observed.witnessed) throw new Error("Electron capture needs a runtime record beside its PNG");
        if (observed.runtime !== round.runtime) throw new Error(`capture records ${observed.runtime}, round declares ${round.runtime}`);
      } catch (error) {
        defects.push(`${round.id}: ${error.message}`);
        continue;
      }
      artifacts.add(capture.png);
      const overflow = overflowProblems(capture, round, root, artifacts, context);
      const reason = !fresh && sourceWorktree ? captureCarryReason(sourceWorktree, round.head, current, capture.paths) : null;
      if (reason) verification.carried?.push({ round: round.id, surface: capture.surface, target: capture.target, from: round.head, to: current, reason });
      if (fresh || reason) defects.push(...overflow);
      if (fresh || reason) for (const file of capture.paths) {
        if (!desktopPath(file) || round.runtime === "electron") covered.add(file);
      }
    }
  }
  if (covered.size === 0) defects.push("no captured round covers the current head");
  if (changed === null) defects.push("the changed UI paths could not be verified against the capture ledger");
  for (const file of changed ?? []) {
    if (covered.has(file) || explained(file)) continue;
    defects.push(`no current-head visual QA capture covers ${file}`
      + (verdicts.has(file) ? ", and the visual reviewer has not accepted a reason for it" : ""));
  }
  return defects;
}

/** What board readiness and the merge guard would refuse in the critic findings at `file`, known before they are accepted. */
export function criticCaptureGaps(file, worktree, head, git) {
  const binding = sessionBinding(worktree);
  const base = declaresUiPaths(binding) && fetchedDefaultBranch(git)?.oid;
  if (!base) return [];
  const { required, paths } = visualQaRequired(binding, changedPaths(git, base, head), comparisonStoryReader(git, base, head));
  return required ? captureProblems(JSON.parse(readEvidence(file).text), path.dirname(file), head, paths,
    // The handoff gate checks a cited ticket criterion later, so only what a capture can still fix is a gap here.
    { git, reviewed: true, base, baseGit: git, worktree, criteriaOnly: true, recorded: () => ({ has: () => true }), verified: [] }) : [];
}

/** Render the private session report without local capture paths. */
export function visualQaSessionSection(record) {
  const missing = record.findings.find(finding => typeof finding.summary !== "string" || !finding.summary.trim() || !/^[^\r\n]{1,250}$/u.test(finding.summary));
  if (missing) throw new Error("a published finding needs a single-line summary");
  const rounds = (record.rounds ?? []).map((round) =>
    `- ${round.id} | ${round.head} | ${round.runtime} | ${round.captures.reduce((sum, capture) => sum + 1 + (capture.overflow?.entries?.length ?? 0), 0)} PNGs | ` +
    round.captures.map((capture) => `${capture.surface}, ${capture.target}, ${capture.viewport}, ${capture.theme}`).join(" / "));
  const findings = record.findings.map((finding, index) =>
    `- ${finding.id ?? `Finding ${index + 1}`}: ${finding.summary} — ${finding.disposition || (notBlocking(finding) ? "not blocking, per the visual reviewer" : "outside touched scope")}`);
  return ["## Visual QA", "", ...rounds, "", "Findings", ...findings, ...(!findings.length ? ["- None"] : [])].join("\n");
}

/** Only an explicit mark counts. A finding without one is treated as blocking. */
const notBlocking = (finding) => finding.touchedSurface === true && finding.blocking === false;

/**
 * Touched-surface findings that have neither a fixing commit nor a follow-up work item of the tracker `binding`
 * names (its ticket key, else a GitHub issue number). A QA pass that found nothing has nothing to dispose of and
 * passes; only a findings value that is not a list is refused. `reviewed` says the critic accepted these exact
 * findings, so a `blocking: false` mark is the critic's own and needs no disposition.
 */
export function dispositionProblems(findings, binding = sessionBinding(null), { reviewed = false } = {}) {
  if (!Array.isArray(findings)) return ["findings must be a list, [] when QA found nothing"];
  const workItem = new RegExp(`^(?:${providerDataOr(binding, "tickets", "keyPattern", "#\\d+")})$`);
  return findings.flatMap((finding, index) => {
    const name = finding?.id ?? `finding ${index + 1}`;
    if (typeof finding?.touchedSurface !== "boolean") return [`${name}: touchedSurface must say true or false`];
    if (!finding.touchedSurface || (reviewed && notBlocking(finding))) return [];
    const disposition = String(finding?.disposition ?? "").trim();
    const ticket = /^ticket:\s*(\S+)$/i.exec(disposition)?.[1];
    if (/^fixed:\s*[0-9a-f]{7,40}$/i.test(disposition) || (ticket && workItem.test(ticket))) return [];
    return [`${name}: a finding on a touched surface needs disposition "fixed: <sha>" or "ticket: <id>"`];
  });
}

/**
 * Why the findings file does not cover `head`, or an empty list. With `git` (a runner for the repository that
 * holds `head`), the findings head must name a commit whose tree is `head`'s; without one it must be `head`
 * itself, written in full. A board without a local tree can still read its head-only records. Any supplied
 * capture ledger is checked, and local or publication callers require their normal changed-path proof.
 */
export function visualQaFindingsProblems(file, head, git = null, binding = sessionBinding(null), coverage = null, worktree = null, expected) {
  return readVisualQaFindings(file, head, git, binding, coverage, worktree, expected).problems;
}

/**
 * Authenticate the findings once and return the fingerprint of the bytes used for the verdict, with the overflow
 * dispositions this call verified itself. `coverage.base` is the commit a base-commit disposition's round must sit on,
 * looked up with `coverage.baseGit` (`git` by default; a caller that must match the head exactly passes only this one),
 * `coverage.decisionTableWorktree` selects the decision table checkout, or null when the caller requires a gate
 * verdict even though it can find the critic's acceptance in `worktree`.
 * `coverage.gateWitness` locates the private handoff gate witness, as a path or a reader supplied by the caller.
 * `coverage.gateBranch` is the selected writer branch when the caller already knows it. `coverage.criteria` returns the
 * criterion ids of the bodies a caller that reads no recorded verdict was given, and `coverage.criteriaOnly` limits the
 * recorded verdict to criteria for a caller that checks every other citation itself.
 */
export function readVisualQaFindings(file, head, git, binding, coverage, worktree, expected) {
  if (!file) return { problems: [`no visual QA findings file (pass --visual-qa <findings.json>): ${VISUAL_QA_STEP}`] };
  let accepted;
  try {
    accepted = worktree ? acceptedCriticFindings(worktree, head) : expected;
    if (!accepted && (worktree || expected === null)) {
      // Findings for another tree need a new QA run before any critic, so that refusal stays the more specific one.
      const stale = headProblems(JSON.parse(readEvidence(file).text), file, head, git);
      return { problems: stale.length ? stale : [`visual QA findings ${file}: no accepted visual-qa-critic report names these findings for head ${head || "(unknown)"}: ${CRITIC_STEP}`] };
    }
    const retained = expected ?? accepted;
    const { text, fingerprint } = readEvidence(file, retained && { path: retained.path, sha256: retained.sha256 });
    if (accepted && (accepted.sha256 !== fingerprint.sha256 || accepted.path !== fingerprint.path)) {
      return { problems: [`visual QA findings ${file} changed after the visual-qa-critic accepted them: ${CRITIC_STEP}`] };
    }
    const record = JSON.parse(text);
    let recorded;
    const decisionTableWorktree = coverage?.decisionTableWorktree === undefined ? worktree : coverage.decisionTableWorktree;
    const verification = { git, reviewed: Boolean(accepted), base: coverage?.base ?? null, baseGit: coverage?.baseGit ?? git, worktree: decisionTableWorktree, sourceWorktree: worktree, criteria: coverage?.criteria, criteriaOnly: coverage?.criteriaOnly, carried: [],
      recorded: () => (recorded ??= recordedDispositions(fingerprint, coverage?.gateWitness, head, coverage?.gateBranch)), verified: [] };
    const evidenceHead = accepted?.carriedFrom ?? head;
    const findingsHead = coverage?.renderSection ? record?.head : evidenceHead;
    const captureHead = coverage?.renderSection ? findingsHead : head;
    const problems = parsedFindingsProblems(record, fingerprint.path, findingsHead, binding, coverage, verification, captureHead);
    return { fingerprint, problems, verifiedDispositions: verification.verified,
      ...(verification.carried.length ? { carriedCaptures: verification.carried } : {}), ...(problems.length ? {} : { record }) };
  } catch (error) {
    if (expected && error.code === "ENOENT") return { problems: ["the handoff gate's visual QA findings could not be verified"] };
    if (expected && error.message.startsWith("Evidence changed:")) return { problems: ["handoff visual QA findings changed since the gate"] };
    if (accepted && error.message.startsWith("Evidence changed:")) {
      return { problems: [`visual QA findings ${file} changed after the visual-qa-critic accepted them: ${CRITIC_STEP}`] };
    }
    return { problems: [`visual QA findings ${file} cannot be read: ${error.message}`] };
  }
}

function headProblems(parsed, file, head, git) {
  const qaHead = String(parsed?.head ?? "").toLowerCase();
  if (!FULL_SHA.test(qaHead)) return [`visual QA findings ${file} must name the full head it ran on`];
  const current = String(head ?? "").toLowerCase();
  const covers = git ? sameTree(git, qaHead, current) : current.length >= 7 && qaHead.startsWith(current);
  return covers ? [] : [`visual QA findings ${file} ran on ${qaHead}, not the current source ${current || "(unknown)"}: ${VISUAL_QA_STEP}`];
}

function parsedFindingsProblems(parsed, file, head, binding, coverage, verification, captureHead = head) {
  const stale = headProblems(parsed, file, head, verification.git);
  if (stale.length) return stale;
  const current = String(captureHead ?? "").toLowerCase();
  const problems = dispositionProblems(parsed?.findings, binding,
    // Rendering the section runs before the gate, which then checks the critic's acceptance of the same bytes.
    { reviewed: verification.reviewed || coverage?.renderSection === true });
  const headOnly = coverage?.remoteHeadOnly === true && verification.git === null && parsed.rounds === undefined;
  // A reasons-only ledger can be rendered before publication. The gate verifies the reasons against changed paths.
  const renderReasonsOnly = coverage?.renderSection
    && !parsed.rounds?.length && Array.isArray(parsed.uncaptured) && parsed.uncaptured.length > 0;
  if (coverage && !headOnly && !renderReasonsOnly) {
    problems.push(...captureProblems(parsed, path.dirname(file), current, coverage.paths ?? null, verification));

  }
  return problems.map((problem) => `visual QA findings ${file}: ${problem}`);
}

/** The file beside the findings file at `findingsPath` where the handoff gate records the overflow dispositions it verified. */
const dispositionVerdictPath = (findingsPath) => `${findingsPath}.dispositions.json`;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/**
 * Record the overflow dispositions a passing visual QA verdict (readVisualQaFindings of `file`) verified itself,
 * bound to the exact findings bytes, and return the record's { path, sha256 } for the gate witness, or null. A
 * verdict that does not pass, or verified none, removes any earlier record by the findings path, even when the
 * findings could not be read, so a later refusal is never outlived by an earlier pass.
 */
export function recordVerifiedDispositions(file, checked) {
  let findingsPath = checked?.fingerprint?.path;
  if (!findingsPath && file) {
    try { findingsPath = realpathSync(file); } catch { findingsPath = path.resolve(file); }
  }
  if (!findingsPath) return null;
  const record = dispositionVerdictPath(findingsPath);
  if (!checked?.fingerprint || checked.problems?.length !== 0 || !checked.verifiedDispositions?.length) {
    rmSync(record, { force: true });
    return null;
  }
  writeAtomic(record, { findingsSha256: checked.fingerprint.sha256, dispositions: checked.verifiedDispositions.map((key) => JSON.parse(key)) });
  return { path: record, sha256: sha256(readFileSync(record)) };
}

/**
 * The dispositions the handoff gate recorded for exactly these findings bytes, or none. The record counts only
 * while the gate witness at `witnessFile` binds both these findings bytes and the record's own bytes, so a record
 * written by hand, or one a later gate run did not bind, is never read.
 */
function recordedDispositions(fingerprint, readWitness, head, branch) {
  try {
    const witness = JSON.parse(typeof readWitness === "function" ? readWitness() : readFileSync(readWitness, "utf8"));
    const bound = witness?.visualQa;
    if (!witness?.inventoryPassed || !witness.prBodyPassed || !witness.prEvidencePassed
      || !FULL_SHA.test(witness.source?.head ?? "") || !witness.source.head.startsWith(String(head ?? "").toLowerCase())
      || !branch || branch !== witness.branch) return new Set();
    const text = readFileSync(dispositionVerdictPath(fingerprint.path));
    if (bound?.findings?.sha256 !== fingerprint.sha256 || bound?.dispositions?.sha256 !== sha256(text)) return new Set();
    const verdict = JSON.parse(text.toString("utf8"));
    if (verdict?.findingsSha256 !== fingerprint.sha256 || !Array.isArray(verdict.dispositions)) return new Set();
    return new Set(verdict.dispositions.filter((key) => Array.isArray(key) && key.length === 5 && key.every((part) => typeof part === "string"))
      .map((key) => JSON.stringify(key)));
  } catch {
    return new Set();
  }
}

/** Every path changed between `base` and `head` in the repository `git` runs in, without rename pairing. */
export function changedPaths(git, base, head) {
  return git("diff", "--name-only", "--no-renames", "-z", `${base}...${head}`).split("\0").filter(Boolean);
}

function sameTree(git, left, right) {
  try { return git("rev-parse", "--verify", `${left}^{tree}`) === git("rev-parse", "--verify", `${right}^{tree}`); }
  catch { return false; }
}
