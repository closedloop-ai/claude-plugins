import { execFileSync } from "node:child_process";
import { readGitInventory } from "../../vibe/scripts/git-inventory.mjs";
import { E2eSurface, e2eRequirementDeclared, FULL_LANE, missingE2eSpecs, NO_GRAPH, recordedE2eEvidence } from "../../../skills/vibe/scripts/e2e-requirement.mjs";
import { sessionGateOverride } from "./gate-override.mjs";

import { nativeCiRecipe, nativeDesktopSpecRuns } from "./native-lane-evidence.mjs";

export const E2E_LANE_OVERRIDE = "e2e lane";

/**
 * Each required e2e spec with no local run receipt, from missingE2eSpecs ([{ surface, spec, reason }]; spec "full" is
 * the whole lane). A whole lane owed only because no graph test selection is recorded says how to narrow it.
 */
export function missingSpecProblems(missing) {
  const skip = `record the operator's e2e lane exception in the session`;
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
 * Check missing spec receipts, including recorded not-run lanes. The change runs from the merge
 * base of `base` and `head`; without `head`, to the worktree as it is now, uncommitted and untracked files included.
 * `base` may be a function returning it, read only for a repository a provider declares e2e lanes for.
 */
export function e2eGateProblems(worktree, { base, head = null, binding = null, ruledDesktopSpecs = [] }) {
  if (!e2eRequirementDeclared(worktree, binding)) return [];
  const at = head ?? git(worktree, ["rev-parse", "HEAD"]);
  if ((head || !git(worktree, ["status", "--porcelain"])) && sessionGateOverride(worktree, at, E2E_LANE_OVERRIDE)) return [];
  // The change is what the pull request shows, as CI's paths filter reads it: from the merge base, never main's tip.
  const since = git(worktree, ["merge-base", typeof base === "function" ? base() : base, at]);
  const scope = { base: since, head: at, binding, ...(head ? {} : { files: worktreeChanges(worktree, since) }) };
  // The lane records are read only when the change owes something, so a repository no provider declares never reads them.
  let owed = [];
  if (missingE2eSpecs(worktree, scope).length) {
    const evidence = recordedE2eEvidence(worktree, { head: at, native: Boolean(head), binding });
    if (ruledDesktopSpecs.length && (head || !git(worktree, ["status", "--porcelain"]))) {
      const receiptSpecs = nativeDesktopSpecRuns(worktree, at);
      if (ruledDesktopSpecs.every(spec => receiptSpecs.has(spec))) {
        evidence.graphSelection = { ...evidence.graphSelection, [E2eSurface.Desktop]: [
          ...(evidence.graphSelection?.[E2eSurface.Desktop] ?? []), ...ruledDesktopSpecs,
        ] };
        evidence.receipts.push({ surface: E2eSurface.Desktop, result: "pass", full: false, specs: [...receiptSpecs] });
      }
    }
    owed = missingE2eSpecs(worktree, { ...scope, ...evidence });
  }
  const missing = missingSpecProblems(owed);
  const native = missing.length && nativeCiRecipe(worktree, binding ?? undefined);
  if (native) {
    missing[0] += `. Run ${native.command} with the receipt-capable repository runner. For a separate checkout, use pre-pr-lanes.mjs native-import --worktree <worktree> --head ${at} --receipt <run receipt JSON>.`;
  }
  return missing;
}

const git = (worktree, args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 }).trim();

/** The files the worktree changes against `since`, committed, uncommitted and untracked. */
function worktreeChanges(worktree, since) {
  const changed = execFileSync("git", ["-C", worktree, "diff", "--name-only", "--no-renames", "-z", since, "--"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  const untracked = readGitInventory(worktree, ["ls-files", "--others", "--exclude-standard", "-z"]);
  return [...changed.split("\0"), ...untracked.split("\0")].filter(Boolean);
}
