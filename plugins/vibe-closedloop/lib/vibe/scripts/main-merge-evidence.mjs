import { execFileSync } from "node:child_process";

const ROOT_DOCUMENTS = new Set(["CHANGELOG.md", "CHANGES.md", "HISTORY.md", "RELEASE.md", "RELEASES.md", "README.md"]);

/** A direct merge taking only disjoint root documentation from the second parent preserves prior validation. */
export function documentationOnlyMainMerge(worktree, before, head) {
  const git = (...args) => execFileSync("git", ["-C", worktree, ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 });
  const paths = (old, next) => new Set(git("diff", "--name-only", "--no-renames", "-z", old, next).split("\0").filter(Boolean));
  try {
    const [, first, second, extra] = git("rev-list", "--parents", "-n", "1", head).trim().split(/\s+/);
    if (first !== before || !second || extra) return false;
    const common = git("merge-base", first, second).trim();
    const session = paths(common, first);
    const upstream = paths(common, second);
    const delta = paths(first, head);
    if (upstream.size !== delta.size || [...delta].some(file =>
      !ROOT_DOCUMENTS.has(file) || session.has(file) || !upstream.has(file))) return false;
    return delta.size === 0 || git("diff", "--name-only", "--no-renames", "-z", second, head, "--", ...delta) === "";
  } catch { return false; }
}
