// Which changed test cases the mutation-proof gate asks about. The gate diffs a branch against its merge base, so a
// long-lived branch built before the mutation-proof ruling (operator ruling, 2026-12-01) was refused for every test it
// ever changed. The scope rule (operator rulings, 2026-12-02):
// - A case unchanged from the branch's last commit before the 2026-12-01 ruling (first-parent, by committer time),
//   after syncing it with the comparison branch it actually merged, is never asked about, even if its old proof expired.
// - A case unchanged from that merged comparison branch also needs no proof, including a case taken verbatim in a conflict resolution.
// - A case unchanged since the last head that passed handoff is asked about only when its mutation proof expires
//   because the test or the code it tests changed.
// A case is unchanged since a snapshot when no line inside it was added or deleted between the snapshot, merged with the
// corresponding comparison base, and the checked source. A deletion inside an old case brings it back into scope;
// what a sync brought into a branch's old case does not.

import { execFileSync, spawnSync } from "node:child_process";
import { addedLineNumbers, changedTestCases } from "./proof-parsers.mjs";
import { fetchedDefaultBranch } from "../../vibe/scripts/fetched-default.mjs";

/** The 2026-12-01 mutation-proof ruling, about 12:55 PM CST. */
export const MUTATION_RULING_AT = "2026-12-01T18:55:00Z";

/** Why a case needs no new proof. Passed still asks about an expired proof. */
export const ProofExemption = Object.freeze({ Ruling: "ruling", ComparisonBranch: "comparison-branch", Passed: "passed" });

const STRENGTH = Object.freeze({ [ProofExemption.Ruling]: 2, [ProofExemption.ComparisonBranch]: 2, [ProofExemption.Passed]: 1 });

/** Whether the case has no branch change since the ruling, independent of prior proof. */
export const outsideCutoff = (exemption) => exemption === ProofExemption.Ruling || exemption === ProofExemption.ComparisonBranch;

/**
 * Snapshots for the cutoff and each head that passed handoff. Keep the comparison and ruling trees even when they are in the
 * base: inventory rows can name cases outside the changed-test scan. Passed heads in the base add nothing.
 */
export function acceptedSnapshots(worktree, { comparisonBase, head, passed = [] }) {
  const git = (...args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const snapshots = [];
  const add = (exemption, ref) => {
    if (typeof ref !== "string" || !ref.trim()) return;
    let sha;
    try { sha = git("rev-parse", "--verify", "--end-of-options", `${ref.trim()}^{commit}`); } catch { return; }
    try { git("merge-base", "--is-ancestor", sha, comparisonBase); return; } catch { /* Not inside the base: it counts. */ }
    snapshots.push({ exemption, sha, tree: syncedTree(worktree, sha, comparisonBase) });
  };
  // A board row can pin an older base, or a PR can target a stack parent. Use only comparison commits in the checked head.
  const fetched = fetchedDefaultBranch(git);
  let mergedComparison = "";
  try { if (fetched) mergedComparison = git("merge-base", "--", head ?? "HEAD", fetched.oid); } catch { /* No common commit. */ }
  if (mergedComparison) snapshots.push({ exemption: ProofExemption.ComparisonBranch, sha: mergedComparison, tree: mergedComparison });
  let ruling = "";
  try { ruling = git("rev-list", "-1", "--first-parent", `--before=${MUTATION_RULING_AT}`, head ?? "HEAD"); } catch { /* No such commit. */ }
  if (ruling) {
    let rulingBase = comparisonBase;
    if (mergedComparison && mergedComparison !== comparisonBase) {
      try { git("merge-base", "--is-ancestor", mergedComparison, comparisonBase); }
      catch { rulingBase = mergedComparison; }
    }
    snapshots.push({ exemption: ProofExemption.Ruling, sha: ruling, tree: syncedTree(worktree, ruling, rulingBase) });
  }
  for (const ref of passed) add(ProofExemption.Passed, ref);
  return snapshots;
}

/**
 * The snapshot merged with the comparison base, as a tree: what the branch held then, synced with the comparison branch.
 * A conflicted file keeps its markers, so its conflicted lines count as changed since. When Git cannot merge them at
 * all, the snapshot's own commit stands in.
 */
function syncedTree(worktree, sha, comparisonBase) {
  const merged = spawnSync("git", ["-C", worktree, "merge-tree", "--write-tree", "--no-messages", sha, comparisonBase], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const tree = (merged.status === 0 || merged.status === 1) ? merged.stdout.split("\n")[0].trim() : "";
  return /^[a-f0-9]{40,64}$/.test(tree) ? tree : sha;
}

/**
 * The exemption of each changed test, case and file-level change, from the snapshots: for each, the strongest snapshot
 * it is unchanged since, or null. `tests` are the gate's changed tests ({ file, source, untracked }); an untracked file
 * is new since every snapshot.
 */
export function proofExemptions(worktree, { snapshots, head, tests }) {
  const tracked = tests.filter((entry) => !entry.untracked).map((entry) => entry.file);
  const since = snapshots.map(({ exemption, tree }) => {
    const diff = tracked.length ? execFileSync("git", ["-C", worktree, "diff", "-U0", "--no-renames", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/",
      tree, ...(head ? [head] : []), "--", ...tracked.map((file) => `:(literal)${file}`)], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }) : "";
    return { exemption, lines: addedLineNumbers(diff) };
  });
  const untracked = new Set(tests.filter((entry) => entry.untracked).map((entry) => entry.file));
  const strongest = (test) => {
    let found = null;
    for (const snapshot of since) if (test(snapshot) && (!found || STRENGTH[snapshot.exemption] > STRENGTH[found])) found = snapshot.exemption;
    return found;
  };
  const changes = new Map();
  const changesSince = (snapshot, file, source) => {
    const key = `${since.indexOf(snapshot)}\0${file}`;
    if (!changes.has(key)) {
      const lines = snapshot.lines.get(file) ?? { added: [], deleted: [] };
      changes.set(key, changedTestCases(file, source, lines.added, lines.deleted));
    }
    return changes.get(key);
  };
  return {
    file: (file) => untracked.has(file) ? null : strongest((snapshot) => !snapshot.lines.has(file)),
    testCase: (file, source, name) => untracked.has(file) ? null : strongest((snapshot) => {
      const found = changesSince(snapshot, file, source);
      return Boolean(found) && !found.cases.includes(name);
    }),
    fileLevel: (file, source) => untracked.has(file) ? null : strongest((snapshot) => {
      const found = changesSince(snapshot, file, source);
      return Boolean(found) && !found.fileLevel;
    }),
  };
}
