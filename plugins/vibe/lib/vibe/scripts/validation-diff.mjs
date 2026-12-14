import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { readGitInventory } from "./git-inventory.mjs";
import { isCollectedTestFile } from "../../../skills/vibe/scripts/test-files.mjs";
import { storyPlaysOnly } from "../../../skills/vibe/scripts/dist/qa-impact-parser.mjs";

export const ValidationChange = Object.freeze({ Test: "test", Play: "story-play", Other: "other" });
export const STORY_MODULE = /\.stories\.[cm]?[jt]sx?$/i;
const REGULAR_BLOB = /^100(644|755) blob /;
const MAX_TEXT = 8 * 1024 * 1024;

/** Restrict the exemption to collected specs and proven play-only story modifications. */
export function validationChange(file, readStory = () => null, change) {
  if (isCollectedTestFile(file) && !/(?:^|\/)fixtures\//.test(file)) return ValidationChange.Test;
  if (!STORY_MODULE.test(file) || change?.modeChanged || (change?.status && change.status !== "M")) return ValidationChange.Other;
  try {
    const pair = readStory(file);
    if (typeof pair?.before === "string" && typeof pair?.after === "string" &&
        !pair.before.includes("\0") && !pair.after.includes("\0") && storyPlaysOnly(file, pair.before, pair.after)) {
      return ValidationChange.Play;
    }
  } catch { /* An unreadable or unparseable pair cannot narrow validation. */ }
  return ValidationChange.Other;
}

/** The complete set may use changed tests alone when every surviving file has a known test boundary. */
export function classifyValidationDiff(files, readStory, changes = new Map()) {
  const byPath = new Map(files.map(file => [file, validationChange(file, readStory, changes.get(file))]));
  const onlyTests = byPath.size > 0 && [...byPath].every(([file, kind]) =>
    kind !== ValidationChange.Other && !["D", "T", "U"].includes(changes.get(file)?.status) &&
    !changes.get(file)?.modeChanged && changes.get(file)?.regular !== false);
  return { byPath, onlyTests };
}

/** Read play proof from the compared blobs and require matching regular file modes. */
export function committedStoryReader(git, base, head) {
  return file => {
    try {
      const mode = ref => REGULAR_BLOB.exec(git("ls-tree", "-z", ref, "--", `:(literal)${file}`))?.[1];
      const beforeMode = mode(base);
      if (!beforeMode || beforeMode !== mode(head)) return null;
      return { before: git("show", `${base}:${file}`), after: git("show", `${head}:${file}`) };
    } catch {
      return null;
    }
  };
}

/** Match a three-dot path listing by reading story blobs from its merge base. */
export function comparisonStoryReader(git, base, head) {
  let read;
  return file => {
    try {
      if (!git || !/^[a-f0-9]{40}$/.test(base) || !/^[a-f0-9]{40}$/.test(head)) return null;
      read ??= committedStoryReader(git, git("merge-base", base, head).trim(), head);
      return read(file);
    } catch {
      return null;
    }
  };
}

/** Classify the entire tracked comparison, adding untracked files for a working-tree comparison. */
export function validationDiff(worktree, base, head = null) {
  const git = (...args) => execFileSync("git", ["-C", worktree, ...args],
    { encoding: "utf8", maxBuffer: args[0] === "show" ? MAX_TEXT : 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
  const fields = git("diff", "--raw", "--no-renames", "-z", base, ...(head ? [head] : []), "--").split("\0").slice(0, -1);
  const changes = new Map();
  for (let i = 0; i < fields.length; i += 2) {
    const match = /^:(\d+) (\d+) [0-9a-f]+ [0-9a-f]+ ([A-Z])$/.exec(fields[i]);
    if (!match || !fields[i + 1]) throw new Error("unreadable validation diff");
    changes.set(fields[i + 1], { status: match[3], modeChanged: match[1] !== match[2] && !["A", "D"].includes(match[3]),
      regular: ["100644", "100755"].includes(match[2]) });
  }
  if (!head) {
    for (const file of readGitInventory(worktree, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean)) {
      changes.set(file, { status: "A", modeChanged: false, regular: lstatSync(path.join(worktree, file)).isFile() });
    }
  }
  const readStory = head ? committedStoryReader(git, base, head) : file => {
    try {
      const filePath = path.join(worktree, file);
      const info = lstatSync(filePath);
      if (!changes.get(file)?.regular || !info.isFile() || info.size > MAX_TEXT) return null;
      return { before: git("show", `${base}:${file}`), after: readFileSync(filePath, "utf8") };
    } catch {
      return null;
    }
  };
  return classifyValidationDiff([...changes.keys()], readStory, changes);
}
