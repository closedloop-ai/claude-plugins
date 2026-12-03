// Which changed test cases the mutation-proof gate asks about. The gate diffs a branch against its merge base, so a
// long-lived branch built before the mutation-proof ruling (operator ruling, 2026-12-01) was refused for every test it
// ever changed. The scope rule (operator rulings, 2026-12-02):
// - A case whose text at the checked source equals its text at the branch's last commit before the 2026-12-01 ruling
//   (first-parent, by committer time) is never asked about, even when an old proof of it expired.
// - At push-check only, a case unchanged since the upstream head (the last pushed head) is not asked about. The handoff
//   gate and PR create do not count a pushed head: a redeploy push never passed the gate.
// - At all three, a case unchanged since the last head that passed the handoff gate is asked about only when its
//   recorded mutation proof no longer holds (its test or the code it tests changed), as the 2026-12-01 ruling says.
// A case is unchanged since a snapshot when no line inside it was added or deleted between the snapshot, merged with the
// comparison base the way a sync with main merges it, and the checked source. A deletion inside an old case brings it
// back into scope; what a sync with main brought into a branch's old case does not.

import { execFileSync, spawnSync } from "node:child_process";
import { addedLineNumbers, changedTestCases } from "./proof-parsers.mjs";

/** The 2026-12-01 mutation-proof ruling, about 12:55 PM CST. */
export const MUTATION_RULING_AT = "2026-12-01T18:55:00Z";

/** Why a changed case is out of the gate's scope. Ruling and Pushed skip it; Passed still asks about an expired proof. */
export const ProofExemption = Object.freeze({ Ruling: "ruling", Pushed: "pushed", Passed: "passed" });

const STRENGTH = Object.freeze({ [ProofExemption.Ruling]: 2, [ProofExemption.Pushed]: 2, [ProofExemption.Passed]: 1 });

/** Whether an exemption skips the case outright, with no question about an expired proof. */
export const skipsCase = (exemption) => exemption === ProofExemption.Ruling || exemption === ProofExemption.Pushed;

/**
 * The commits whose cases the gate already accepted, each with its exemption: the branch's last commit before the ruling
 * and each given pushed or passed head. A snapshot inside the comparison base adds nothing and is dropped, and so is a
 * head this repository cannot resolve.
 */
export function acceptedSnapshots(worktree, { comparisonBase, head, pushed = [], passed = [] }) {
  const git = (...args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const snapshots = [];
  const add = (exemption, ref) => {
    if (typeof ref !== "string" || !ref.trim()) return;
    let sha;
    try { sha = git("rev-parse", "--verify", "--end-of-options", `${ref.trim()}^{commit}`); } catch { return; }
    try { git("merge-base", "--is-ancestor", sha, comparisonBase); return; } catch { /* Not inside the base: it counts. */ }
    snapshots.push({ exemption, sha, tree: syncedTree(worktree, sha, comparisonBase) });
  };
  let ruling = "";
  try { ruling = git("rev-list", "-1", "--first-parent", `--before=${MUTATION_RULING_AT}`, head ?? "HEAD"); } catch { /* No such commit. */ }
  add(ProofExemption.Ruling, ruling);
  for (const ref of pushed) add(ProofExemption.Pushed, ref);
  for (const ref of passed) add(ProofExemption.Passed, ref);
  return snapshots;
}

/**
 * The snapshot merged with the comparison base, as a tree: what the branch held then, synced with what main holds now.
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
