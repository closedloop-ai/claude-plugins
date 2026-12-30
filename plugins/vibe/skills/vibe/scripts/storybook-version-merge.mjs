#!/usr/bin/env node
// Resolves a main sync whose only conflicts are the Storybook release files:
// the version file and the Version History. Main ships a Storybook release
// several times a day and so does every session that changes a story, so
// nearly every main sync conflicted on those two files, and resolving them by
// hand each time kept a publication from ever converging.
//
// It takes main's version, bumps it by the level the session bumped its own
// base version (major, minor or patch), merges the other manifest fields,
// and in each Version History file keeps both entries, the session's on top
// with the new version. It stages those files and changes nothing else; ROOT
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
// neither a release-file conflict nor a version collision, or the session did
// not bump its version (nothing it can settle mechanically).

import { capturedJson } from "../../../lib/vibe/scripts/captured-json.mjs";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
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
  let at = insert.before.length;
  let entry = insert.added;
  if (insert.before.some((line, index) => t[index] !== line)) {
    // Main may split older releases into a separate list or change imports above the current list.
    // Keep its layout and use the same, uniquely identified list opening as the session.
    const opening = insert.before.findLastIndex(line => /\[\s*$/.test(line));
    if (opening < 0) return null;
    const list = insert.before[opening];
    const first = t.indexOf(list);
    if (first < 0 || first !== t.lastIndexOf(list)) return null;
    // A diff can share the first lines of two entries, such as their opening brace.
    // Move that shared prefix from the next entry back to the inserted entry.
    const entryPrefix = insert.before.slice(opening + 1).join("");
    if (entryPrefix && !entry.endsWith(entryPrefix)) return null;
    if (entryPrefix) entry = entryPrefix + entry.slice(0, -entryPrefix.length);
    at = first + 1;
  }
  const added = renumber(entry, sessionVersion, version);
  return [...t.slice(0, at), added, ...t.slice(at)].join("");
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

/** Set only the top-level release field, preserving unrelated formatting in a clean merge. */
export function setVersion(text, field, version) {
  const tokens = [...text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]:]/g)];
  let depth = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token[0] === "{" || token[0] === "[") depth += 1;
    if (token[0] === "}" || token[0] === "]") depth -= 1;
    if (depth !== 1 || !token[0].startsWith('"') || tokens[index + 1]?.[0] !== ":"
      || JSON.parse(token[0]) !== field) continue;
    const value = tokens[index + 2];
    if (!value?.[0].startsWith('"')) break;
    return text.slice(0, value.index) + JSON.stringify(version) + text.slice(value.index + value[0].length);
  }
  throw new Error(`the version file has no top-level string field "${field}"`);
}

/** Merge each JSON field against its original value. Arrays and incompatible replacements need manual resolution. */
function mergeManifestValue(base, ours, theirs, field) {
  if (isDeepStrictEqual(ours, theirs) || isDeepStrictEqual(base, theirs)) return ours;
  if (isDeepStrictEqual(base, ours)) return theirs;
  const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
  if (object(ours) && object(theirs) && (base === undefined || object(base))) {
    const keys = new Set([...Object.keys(theirs), ...Object.keys(ours)]);
    return Object.fromEntries([...keys].map(key => [
      key, mergeManifestValue(base && Object.hasOwn(base, key) ? base[key] : undefined,
        Object.hasOwn(ours, key) ? ours[key] : undefined, Object.hasOwn(theirs, key) ? theirs[key] : undefined,
        field ? `${field}.${key}` : key),
    ]).filter(([, value]) => value !== undefined));
  }
  throw new Error(`conflicting edits at ${field}`);
}

function mergeVersionFile(texts, field, version) {
  const [base, ours, theirs] = texts.map(text => {
    const manifest = JSON.parse(text);
    delete manifest[field];
    return manifest;
  });
  const merged = mergeManifestValue(base, ours, theirs, "");
  const order = JSON.parse(texts[2]);
  const keys = new Set([...Object.keys(order), ...Object.keys(merged)]);
  const fields = [...keys].filter(key => key === field || Object.hasOwn(merged, key));
  const indent = /\n([ \t]+)"/.exec(texts[2])?.[1] ?? "";
  return JSON.stringify(Object.fromEntries(fields.map(key => [key, key === field ? version : merged[key]])), null, indent) + "\n";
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
  const mergeBase = git(worktree, ["merge-base", "HEAD", "MERGE_HEAD"]);
  const sessionEdits = git(worktree, ["diff", "--name-status", "-z", "--find-renames", mergeBase, "HEAD"]).split("\0");
  const origins = new Map();
  for (let i = 0; i < sessionEdits.length - 1;) {
    const kind = sessionEdits[i++];
    const old = sessionEdits[i++];
    if (kind.startsWith("R")) origins.set(sessionEdits[i++], old);
    else if (kind === "A" || kind === "M") origins.set(old, kind === "A" ? null : old);
  }
  const historyFile = file => history.some(matches => matches(file) || (origins.get(file) && matches(origins.get(file))));
  const conflicted = git(worktree, ["diff", "--name-only", "--diff-filter=U"]).split("\n").filter(Boolean);
  const outside = conflicted.filter((file) => file !== release.versionFile && !historyFile(file));
  if (outside.length) return refuse(`conflicts outside the Storybook release files: ${outside.join(", ")}`);
  const field = release.versionField ?? "version";
  // A conflicted version file has its three sides in the index; a clean one is read from the commits themselves.
  const versionConflicted = conflicted.includes(release.versionFile);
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
    const merged = mergeHistory(base, ours, theirs, session, version);
    if (merged === null) return refuse(`${file}: the session did more than add its release entry; the writer resolves it`);
    resolved.set(file, merged);
  }
  if (collides) {
    for (const [file, originalPath] of origins) {
      if (conflicted.includes(file) || !historyFile(file)) continue;
      const original = originalPath ? show(mergeBase, originalPath) : "";
      const merged = renumberHistory(original, show("HEAD", file), readFileSync(path.join(worktree, file), "utf8"), session, version);
      if (merged === null) return refuse(`${file}: the session did more than add its release entry; the writer resolves it`);
      resolved.set(file, merged);
    }
  }
  let versionText;
  try {
    versionText = versionConflicted
      ? mergeVersionFile(sides.map(stage => show(stage, release.versionFile)), field, version)
      : setVersion(readFileSync(path.join(worktree, release.versionFile), "utf8"), field, version);
  } catch (error) {
    return refuse(`${release.versionFile}: ${error.message}; resolve the manifest before staging`);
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
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.exitCode = failScript(error, 2);
  }
}
