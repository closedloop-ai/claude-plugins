// PR create requires passing receipts for the repository's required E2E specs and checks not-run claims in the PR
// body. The handoff gate and push-check report the same findings as warnings. A ticketed e2e lane override can quote a
// skip ruling. e2e-requirement.mjs determines when the full lane is owed (operator rulings, 2026-12-02).

import { execFileSync } from "node:child_process";
import { readGitInventory } from "../../vibe/scripts/git-inventory.mjs";
import { e2eLaneRequirement, e2eRequirementDeclared, FULL_LANE, missingE2eSpecs, NO_GRAPH, recordedE2eEvidence } from "../../../skills/vibe/scripts/e2e-requirement.mjs";
import { quotedRulingOverride } from "./gate-override.mjs";

/** The override check name an e2e skip uses: `Vibe gate override: <ticket>: e2e lane: <reason quoting the ruling>`. */
import { nativeCiRecipe } from "./native-lane-evidence.mjs";

export const E2E_LANE_OVERRIDE = "e2e lane";

const NOT_RUN = /\bnot\s+(?:been\s+)?run\b/i;
const E2E = /\b(?:e-?2-?e|end[-\s]to[-\s]end)\b/i;
const SURFACE_WORDS = Object.freeze({ web: /\b(?:web|browser|playwright)\b/i, desktop: /\b(?:desktop|electron)\b/i });
// A clause that says only the full lane was not run ("full web e2e", "the rest of the Desktop e2e").
const FULL_ONLY = /\b(?:full|whole|entire|complete|rest\s+of)\b/i;

/**
 * The surfaces a body says it did not run e2e on, each mapped to whether every such mention is of the full lane only:
 * each comma or semicolon clause after "not run" that names e2e, with the surfaces it names ("full web and Desktop e2e"
 * names both), or every surface when it names none.
 */
export function notRunE2eSurfaces(bodyText) {
  const surfaces = new Map();
  for (const line of String(bodyText ?? "").split(/\r?\n/)) {
    const at = line.search(NOT_RUN);
    if (at < 0) continue;
    for (const clause of line.slice(at).split(/[,;]/)) {
      if (!E2E.test(clause)) continue;
      const named = Object.entries(SURFACE_WORDS).filter(([, word]) => word.test(clause)).map(([surface]) => surface);
      for (const surface of named.length ? named : Object.keys(SURFACE_WORDS)) surfaces.set(surface, (surfaces.get(surface) ?? true) && FULL_ONLY.test(clause));
    }
  }
  return surfaces;
}

const quotedSkipRuling = (bodyText, binding) => quotedRulingOverride(bodyText, binding, E2E_LANE_OVERRIDE);

/** Each required e2e lane the body lists as not run, from computed requirements ([{ surface, required, full, reasons, lane }]). */
export function notRunE2eProblems(bodyText, requirements, binding = null) {
  const notRun = notRunE2eSurfaces(bodyText);
  if (!notRun.size || quotedSkipRuling(bodyText, binding)) return [];
  return requirements.filter((lane) => lane.required && notRun.has(lane.surface) && (lane.full || !notRun.get(lane.surface))).map((lane) =>
    `the PR body lists the required ${lane.surface} e2e lane (${lane.lane}) as not run; run it${lane.full ? " in full" : ""} and record it, or add "Vibe gate override: <ticket>: ${E2E_LANE_OVERRIDE}: <the quoted skip ruling>"`);
}

/**
 * Each required e2e spec with no local run receipt, from missingE2eSpecs ([{ surface, spec, reason }]; spec "full" is
 * the whole lane). A whole lane owed only because no graph test selection is recorded says how to narrow it.
 */
export function missingSpecProblems(missing) {
  const skip = `add "Vibe gate override: <ticket>: ${E2E_LANE_OVERRIDE}: <the quoted skip ruling>"`;
  return missing.map(({ surface, spec, reason }) => {
    if (spec === FULL_LANE && reason.startsWith(NO_GRAPH)) {
      return `the required ${surface} e2e lane is owed in full only because no graph test selection is recorded for this change (${reason}); `
        + `to narrow it, run the specs the graph test lookup selects for the change plus those the change owes, and record that run with `
        + `pre-pr-lanes.mjs record --targeted-specs '<the specs>' --graph-query '<the graph test lookup's exact arguments JSON>'; otherwise run the whole lane and record it, or ${skip}`;
    }
    return `the required ${surface} e2e ${spec === FULL_LANE ? "lane, in full," : `spec ${spec}`} has no local run receipt (${reason}); `
      + `record its run with pre-pr-lanes.mjs, or ${skip}`;
  });
}

/**
 * Both halves against this change: missing spec receipts and the body's not-run lines. The change runs from the merge
 * base of `base` and `head`; without `head`, to the worktree as it is now, uncommitted and untracked files included.
 * `base` and `bodyText` may each be a function returning it, read only for a repository a provider declares e2e lanes for.
 */
export function e2eGateProblems(worktree, { base, head = null, bodyText: body = "", binding = null }) {
  if (!e2eRequirementDeclared(worktree, binding)) return [];
  const bodyText = typeof body === "function" ? body() : body;
  if (quotedSkipRuling(bodyText, binding)) return [];
  const at = head ?? git(worktree, ["rev-parse", "HEAD"]);
  // The change is what the pull request shows, as CI's paths filter reads it: from the merge base, never main's tip.
  const since = git(worktree, ["merge-base", typeof base === "function" ? base() : base, at]);
  const scope = { base: since, head: at, binding, ...(head ? {} : { files: worktreeChanges(worktree, since) }) };
  // The lane records are read only when the change owes something, so a repository no provider declares never reads them.
  const owed = missingE2eSpecs(worktree, scope).length ? missingE2eSpecs(worktree, { ...scope, ...recordedE2eEvidence(worktree, { head: at, native: Boolean(head), binding }) }) : [];
  const missing = missingSpecProblems(owed);
  const notRun = notRunE2eSurfaces(bodyText).size ? notRunE2eProblems(bodyText, e2eLaneRequirement(worktree, scope), binding) : [];
  const native = missing.length && nativeCiRecipe(worktree, binding ?? undefined);
  const importGuidance = native
    ? [`Run ${native.command} with the receipt-capable repository runner. For a separate checkout, use pre-pr-lanes.mjs native-import --worktree <worktree> --head ${at} --receipt <run receipt JSON>.`]
    : [];
  return [...missing, ...notRun, ...importGuidance];
}

const git = (worktree, args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }).trim();

/** The files the worktree changes against `since`, committed, uncommitted and untracked. */
function worktreeChanges(worktree, since) {
  const changed = execFileSync("git", ["-C", worktree, "diff", "--name-only", "--no-renames", "-z", since, "--"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  const untracked = readGitInventory(worktree, ["ls-files", "--others", "--exclude-standard", "-z"]);
  return [...changed.split("\0"), ...untracked.split("\0")].filter(Boolean);
}
