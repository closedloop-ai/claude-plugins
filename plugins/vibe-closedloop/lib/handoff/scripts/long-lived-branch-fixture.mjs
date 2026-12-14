// A Git history in the shape of fixtures/long-lived-branch-shape.json: a branch whose test cases were committed before
// the 2026-12-01 mutation-proof ruling, synced with main and pushed after it, then given new cases. Shared by the
// proof-scope tests and the refusing-check replay guard.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeCiDeclaration } from "./full-ci-fixture.mjs";

export const LONG_LIVED_SHAPE = JSON.parse(readFileSync(new URL("./fixtures/long-lived-branch-shape.json", import.meta.url), "utf8"));
const RULING = Date.parse("2026-12-01T18:55:00Z");
const DAY = 24 * 60 * 60 * 1000;

/** An ISO time `days` from the ruling (negative is before it). */
export const dayFromRuling = (days) => new Date(RULING + days * DAY).toISOString();

const caseFile = (index, cases) => `import test from "node:test";\n${Array.from({ length: cases }, (_, at) => `\ntest("inherited ${index} case ${at}", () => {\n  console.log(${index}, ${at});\n});\n`).join("")}`;
const sharedFile = (index, value) => `import test from "node:test";\nconst shared = ${value};\n\ntest("main ${index} case", () => {\n  console.log(shared);\n});\n`;

/**
 * Build the history in a new repository: `main` with the shared test files, a `vibe/long-lived` branch that adds the
 * inherited cases over the shape's pre-ruling days and edits each shared file outside its case, a later main commit,
 * a sync merge of main on the shape's sync day (the pushed head) and the shape's new cases after it, uncommitted
 * unless `commitNew`. Main declares its CI workflow as its lane source. Returns the worktree, main's tip, the pushed head
 * and a git runner.
 */
export function longLivedBranch(t, { shape = LONG_LIVED_SHAPE, commitNew = true } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "vibe-long-lived-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktree = path.join(root, "wt");
  mkdirSync(path.join(worktree, "src"), { recursive: true });
  const git = (args, at) => execFileSync("git", ["-C", worktree, "-c", "user.email=test@example.com", "-c", "user.name=Test", ...args],
    { encoding: "utf8", env: { ...process.env, ...(at ? { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } : {}) } }).trim();
  const commit = (message, at) => { git(["add", "-A"]); git(["commit", "-qm", message], at); return git(["rev-parse", "HEAD"]); };
  execFileSync("git", ["init", "-q", "-b", "main", worktree]);
  const { caseFiles, cases, fileLevelFiles, commitsByDay } = shape.inherited;
  for (let index = 0; index < fileLevelFiles; index += 1) writeFileSync(path.join(worktree, "src", `shared-${index}.test.mjs`), sharedFile(index, 0));
  writeFileSync(path.join(worktree, "src", "code.mjs"), "export const value = 1;\n");
  writeCiDeclaration(worktree);
  commit("base", dayFromRuling(-30));
  git(["checkout", "-q", "-b", "vibe/long-lived"]);
  const perFile = Array.from({ length: caseFiles }, (_, index) => Math.floor(cases / caseFiles) + (index < cases % caseFiles ? 1 : 0));
  const edits = [...perFile.map((count, index) => () => writeFileSync(path.join(worktree, "src", `inherited-${index}.test.mjs`), caseFile(index, count))),
    ...Array.from({ length: fileLevelFiles }, (_, index) => () => writeFileSync(path.join(worktree, "src", `shared-${index}.test.mjs`), sharedFile(index, 1)))];
  const days = Object.entries(commitsByDay).flatMap(([day, count]) => Array.from({ length: count }, (_, at) => dayFromRuling(Number(day) + at / 1440)));
  days.forEach((at, index) => {
    edits.filter((_, edit) => edit % days.length === index).forEach((apply) => apply());
    commit(`inherited ${index}`, at);
  });
  git(["checkout", "-q", "main"]);
  writeFileSync(path.join(worktree, "src", "main-only.test.mjs"), `import test from "node:test";\n\ntest("main only", () => {});\n`);
  const main = commit("main moves on", dayFromRuling(shape.syncWithMainDay - 0.5));
  git(["checkout", "-q", "vibe/long-lived"]);
  git(["merge", "-q", "--no-edit", "main"], dayFromRuling(shape.syncWithMainDay));
  const pushed = git(["rev-parse", "HEAD"]);
  writeFileSync(path.join(worktree, "src", "new.test.mjs"), `import test from "node:test";\n${Array.from({ length: shape.newCases }, (_, at) => `\ntest("new case ${at}", () => {});\n`).join("")}`);
  const head = commitNew ? commit("new cases", dayFromRuling(shape.newCasesDay)) : null;
  const gitDir = git(["rev-parse", "--absolute-git-dir"]);
  writeFileSync(path.join(gitDir, "vibe-session.json"), JSON.stringify({ status: "active", summary: "Add a filter", flagKeys: { surfaces: [] } }));
  return { root, worktree, gitDir, main, pushed, head, git: (...args) => git(args), commit };
}
