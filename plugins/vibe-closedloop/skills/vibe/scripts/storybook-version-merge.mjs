#!/usr/bin/env node
// Resolves a main sync whose only conflicts are the Storybook release files:
// the version file and the Version History. Main ships a Storybook release
// several times a day and so does every session that changes a story, so
// nearly every main sync conflicted on those two files, and resolving them by
// hand each time kept a publication from ever converging.
//
// It takes main's version, bumps it by the level the session bumped its own
// base version (major, minor or patch), and writes that into the three-way
// merge of the version file, so every other change either side made to it
// (an added dependency) survives and only the version field is chosen here.
// In each Version History file it keeps both entries, the session's on top
// with the new version; a history file the session edited beyond that entry
// is merged line by line the same way. It stages those files and changes nothing else; ROOT
// still commits the merge. The session's entry keeps its own contents counts,
// which the SAME writer updates to the merged tree before the commit.
//
// When the version file merged cleanly, the versions come from the merge base,
// HEAD and MERGE_HEAD instead of the conflict stages. If main moved the version
// too (both sides bumped to the same number), the session is bumped past main
// in the merged version file and its entry is renumbered in each Version
// History file it changed, also when nothing conflicts.
//
// Usage: storybook-version-merge.mjs --worktree <path>
// Prints {"ok":true,"version","main","session","level","files"}; exits 2 when
// no merge is in progress, a conflict lies outside the release files, there is
// neither a release-file conflict nor a version collision, the session did
// not bump its version, or both sides changed the same lines of a release file
// besides the version (nothing it can settle mechanically), naming the file.

import { capturedJson } from "../../../lib/vibe/scripts/captured-json.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathMatcher } from "../../handoff/scripts/path-gates.mjs";
import { bumpLevel, readStorybookRules } from "../../handoff/scripts/storybook-rules.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const { failScript } = await vibeCore("lib/vibe/scripts/provider.mjs");

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

/** `version` raised by `level` (major, minor or patch). */
export function bump(version, level) {
  const [, major, minor, patch] = SEMVER.exec(version) ?? [];
  if (major === undefined) throw new Error(`not a version: ${version}`);
  if (level === "major") return `${Number(major) + 1}.0.0`;
  if (level === "minor") return `${major}.${Number(minor) + 1}.0`;
  if (level === "patch") return `${major}.${minor}.${Number(patch) + 1}`;
  throw new Error(`the session's version change is not a bump (${level ?? "unchanged"})`);
}

/**
 * The merged Version History: main's file with the session's own inserted entries placed where the session put
 * them (newest first, above main's), renumbered to `version`. Null when the session did more than insert there.
 */
export function mergeHistory(base, ours, theirs, sessionVersion, version) {
  const insert = sessionInsert(base, ours);
  if (insert === null) return null;
  const t = lines(theirs);
  if (insert.before.some((line, index) => t[index] !== line)) return null;
  const added = renumber(insert.added, sessionVersion, version);
  return [...t.slice(0, insert.before.length), added, ...t.slice(insert.before.length)].join("");
}

/**
 * The merged Version History when the session both inserted its entry and edited other lines: those other edits are
 * merged three ways with main's file first, then the session's entry goes on top as mergeHistory places it. Null when
 * the session inserted nothing or the other edits touch the lines main changed.
 */
export function mergeHistoryEdits(worktree, base, ours, theirs, sessionVersion, version) {
  const [b, o] = [base, ours].map(lines);
  let prefix = 0;
  while (prefix < b.length && prefix < o.length && b[prefix] === o[prefix]) prefix += 1;
  for (let size = 1; prefix + size <= o.length; size += 1) {
    if (prefix < b.length && o[prefix + size] !== b[prefix]) continue;
    const insertOnly = [...b.slice(0, prefix), ...o.slice(prefix, prefix + size), ...b.slice(prefix)].join("");
    const otherEdits = mergeText(worktree, base, [...o.slice(0, prefix), ...o.slice(prefix + size)].join(""), theirs);
    return otherEdits === null ? null : mergeHistory(base, insertOnly, otherEdits, sessionVersion, version);
  }
  return null;
}

/**
 * A Version History file git already merged cleanly, with the session's own inserted entries renumbered to `version`.
 * Null when the session did more than insert, or its inserted lines are not in `merged` exactly once.
 */
function renumberHistory(base, ours, merged, sessionVersion, version) {
  const insert = sessionInsert(base, ours);
  if (insert === null) return null;
  const at = merged.indexOf(insert.added);
  if (at < 0 || merged.indexOf(insert.added, at + 1) >= 0) return null;
  return merged.slice(0, at) + renumber(insert.added, sessionVersion, version) + merged.slice(at + insert.added.length);
}

function lines(text) {
  return text ? text.split(/(?<=\n)/) : [];
}

function renumber(text, sessionVersion, version) {
  return text.split(`"${sessionVersion}"`).join(`"${version}"`);
}

/** The lines the session inserted into `base` to make `ours` and the base lines above them; null for any other edit. */
function sessionInsert(base, ours) {
  const [b, o] = [base, ours].map(lines);
  let prefix = 0;
  while (prefix < b.length && prefix < o.length && b[prefix] === o[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < b.length - prefix && suffix < o.length - prefix && b[b.length - 1 - suffix] === o[o.length - 1 - suffix]) suffix += 1;
  if (b.length - prefix - suffix !== 0) return null;
  return { before: b.slice(0, prefix), added: o.slice(prefix, o.length - suffix).join("") };
}

/** The version file's text with `field` set to `version`, keeping the rest of main's file. */
export function setVersion(text, field, version) {
  const pattern = new RegExp(`("${field}"\\s*:\\s*")[^"]*(")`);
  if (!pattern.test(text)) throw new Error(`the version file has no "${field}"`);
  return text.replace(pattern, `$1${version}$2`);
}

/**
 * The three-way merge of `base`, `ours` and `theirs` (each the file's full text) by `git merge-file` on blobs written
 * into the repository at `worktree`, or null when the two sides changed the same lines. The worktree is not touched.
 */
export function mergeText(worktree, base, ours, theirs) {
  const [o, b, t] = [ours, base, theirs].map((text) => execFileSync("git", ["-C", worktree, "hash-object", "-w", "--stdin"],
    { input: text, encoding: "utf8" }).trim());
  const merged = spawnSync("git", ["-C", worktree, "merge-file", "--object-id", o, b, t], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (merged.error || merged.status !== 0) return null;
  const blob = merged.stdout.trim();
  return /^[0-9a-f]{40,64}$/.test(blob) ? execFileSync("git", ["-C", worktree, "cat-file", "blob", blob], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }) : null;
}

/**
 * The merged version file: every change either side made, with only `field` chosen here (set to `version` on all
 * three sides before merging). Null when the sides changed the same lines of any other part of the file.
 */
export function mergeVersionFile(worktree, base, ours, theirs, field, version) {
  const [b, o, t] = [base, ours, theirs].map((text) => setVersion(text, field, version));
  return mergeText(worktree, b, o, t);
}

function git(worktree, args) {
  return execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}

function main(argv) {
  const { values } = parseArgs({ args: argv, options: { worktree: { type: "string" } } });
  if (!values.worktree) throw new Error("Usage: storybook-version-merge.mjs --worktree <path>");
  const worktree = path.resolve(values.worktree);
  const refuse = (reason) => { process.stdout.write(`${JSON.stringify({ ok: false, reason })}\n`); return 2; };
  try { git(worktree, ["rev-parse", "--verify", "-q", "MERGE_HEAD"]); }
  catch { return refuse("no main merge is in progress"); }
  const release = readStorybookRules((file) => { try { return readFileSync(path.join(worktree, file), "utf8"); } catch { return null; } })?.config?.release;
  if (!release?.versionFile) return refuse("the repository declares no Storybook release files");
  const history = (release.historyFiles ?? []).map(pathMatcher);
  const conflicted = git(worktree, ["diff", "--name-only", "--diff-filter=U"]).split("\n").filter(Boolean);
  const outside = conflicted.filter((file) => file !== release.versionFile && !history.some((matches) => matches(file)));
  if (outside.length) return refuse(`conflicts outside the Storybook release files: ${outside.join(", ")}`);
  const field = release.versionField ?? "version";
  // A conflicted version file has its three sides in the index; a clean one is read from the commits themselves.
  const versionConflicted = conflicted.includes(release.versionFile);
  const mergeBase = git(worktree, ["merge-base", "HEAD", "MERGE_HEAD"]);
  const show = (revision, file) => git(worktree, ["show", `${revision}:${file}`]) + "\n";
  const sides = versionConflicted ? [":1", ":2", ":3"] : [mergeBase, "HEAD", "MERGE_HEAD"];
  const [base, session, mainVersion] = sides.map((revision) => capturedJson(show(revision, release.versionFile))[field]);
  // A clean version file that main moved holds the same number on both sides: the session's bump collides with main's.
  const collides = !versionConflicted && mainVersion === session && mainVersion !== base;
  if (conflicted.length === 0 && !collides) return refuse("no Storybook release conflict or version collision to settle");
  const level = bumpLevel(base, session);
  if (!["major", "minor", "patch"].includes(level)) return refuse(`the session's version ${session} is not a bump of ${base}`);
  const version = versionConflicted || collides ? bump(mainVersion, level) : session;
  const resolved = new Map();
  for (const file of conflicted.filter((item) => item !== release.versionFile)) {
    const [base, ours, theirs] = [":1", ":2", ":3"].map((stage) => show(stage, file));
    // An insert-only session entry goes on top of main's; any other edit merges line by line, never dropping either side.
    const merged = mergeHistory(base, ours, theirs, session, version) ?? mergeHistoryEdits(worktree, base, ours, theirs, session, version);
    if (merged === null) return refuse(`${file}: the session and main both changed the same lines besides the release entry; the writer resolves it`);
    resolved.set(file, merged);
  }
  if (collides) {
    const added = new Set(git(worktree, ["diff", "--name-only", "--diff-filter=A", mergeBase, "HEAD"]).split("\n"));
    const changed = git(worktree, ["diff", "--name-only", mergeBase, "HEAD"]).split("\n")
      .filter((file) => !conflicted.includes(file) && history.some((matches) => matches(file)));
    for (const file of changed) {
      const original = added.has(file) ? "" : show(mergeBase, file);
      const merged = renumberHistory(original, show("HEAD", file), readFileSync(path.join(worktree, file), "utf8"), session, version);
      if (merged === null) return refuse(`${file}: the session did more than add its release entry; the writer resolves it`);
      resolved.set(file, merged);
    }
  }
  // A conflicted version file keeps every other change both sides made; only the version field is chosen here.
  const versionText = versionConflicted
    ? mergeVersionFile(worktree, ...[":1", ":2", ":3"].map((stage) => show(stage, release.versionFile)), field, version)
    : setVersion(readFileSync(path.join(worktree, release.versionFile), "utf8"), field, version);
  if (versionText === null) {
    return refuse(`${release.versionFile}: the session and main both changed the same lines besides "${field}"; the writer resolves it`);
  }
  writeFileSync(path.join(worktree, release.versionFile), versionText);
  resolved.forEach((text, file) => writeFileSync(path.join(worktree, file), text));
  const files = [...new Set([...conflicted, release.versionFile, ...resolved.keys()])];
  git(worktree, ["add", "--", ...files]);
  process.stdout.write(`${JSON.stringify({ ok: true, version, main: mainVersion, session, level, files })}\n`);
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (error) {
    process.exit(failScript(error, 2));
  }
}
