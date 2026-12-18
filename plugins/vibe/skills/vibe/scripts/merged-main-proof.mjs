import { execFileSync } from "node:child_process";
import { fetchedDefaultBranch } from "../../../lib/vibe/scripts/fetched-default.mjs";
import { git } from "../../../lib/vibe/scripts/session-record.mjs";
import { committedSourceIdentity, gitTreeSha256, sameSource } from "../../../lib/vibe/scripts/tested-head.mjs";
import { witnessProblem } from "./lane-witness-check.mjs";

const OID = /^[a-f0-9]{40}$/;

/** The clean merge of the candidate with the fetched comparison commit, without a checkout or commit. */
export function mergedMainProof(worktree, head, base) {
  const fetched = fetchedDefaultBranch((...args) => git(worktree, args), { useConfigured: false });
  if (!OID.test(head ?? "") || !fetched || base !== fetched.oid) {
    throw new Error("merged-main proof needs the exact PR head and fetched default-branch commit");
  }
  let tree;
  try {
    tree = execFileSync("git", ["-C", worktree, "--no-replace-objects", "merge-tree", "--write-tree", head, base],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 }).trim();
  } catch (error) {
    throw new Error(error.status === 1 ? "merged-main proof has a git merge-tree conflict" : "could not recompute the merged-main tree");
  }
  if (!OID.test(tree)) throw new Error("could not recompute the merged-main tree");
  return { head, base, tree };
}

/** Check each merged-main witness against one recomputed, hashed tree for this candidate. */
export function mergedMainRecordCheck(worktree, head, source) {
  const comparisons = new Map();
  return (record) => {
    const { ranOn } = record;
    const proof = ranOn?.mergedMain;
    if (proof?.head !== head || record.head !== head || !OID.test(proof?.base ?? "")) {
      return { problem: "its merged-main proof does not name the exact PR head and fetched default" };
    }
    if (!comparisons.has(proof.base)) {
      try {
        const merged = mergedMainProof(worktree, head, proof.base);
        comparisons.set(proof.base, { ...merged, treeSha256: gitTreeSha256(worktree, merged.tree) });
      } catch (error) {
        comparisons.set(proof.base, { problem: error.message });
      }
    }
    const recomputed = comparisons.get(proof.base);
    if (recomputed.problem) return recomputed;
    if (ranOn.gitTree !== recomputed.tree) {
      return { problem: "its recorded merge tree differs from the recomputed merged-main tree" };
    }
    try {
      source ??= committedSourceIdentity(worktree, head);
      if (!sameSource(source, record.source)) return { problem: "its source differs from the PR head" };
    } catch {
      return { problem: "could not verify the PR head source for its merged-main proof" };
    }
    return { proof: recomputed, problem: witnessProblem(record, { mergedTreeSha256: recomputed.treeSha256 }) };
  };
}
