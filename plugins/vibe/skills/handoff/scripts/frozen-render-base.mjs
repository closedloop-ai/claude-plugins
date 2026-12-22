// What frozen-render.mjs reads from the base tree: its files through one `git cat-file --batch` per request, and
// the render-relevant text of a render manifest (a package manifest without its version and dependency specifiers,
// a pnpm lockfile as what the render manifests' importers resolve). frozen-render-cache.mjs hashes this file with the
// renderer's own source, so a change here invalidates cached base renders as a change in frozen-render.mjs does.
import { readGitInventory } from "../../../lib/vibe/scripts/git-inventory.mjs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { importerResolution } from "./lockfile-manifest.mjs";

/** Preserve the existing large static-selection output budget. */
export const SELECTION_MAX_BUFFER = 512 * 1024 * 1024;
export const PNPM_LOCKFILE = /(?:^|\/)pnpm-lock\.yaml$/;
const PACKAGE_MANIFEST = /(?:^|\/)package\.json$/;
const MANIFEST_DEPENDENCY_FIELDS = Object.freeze(["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]);
const DOCUMENT_SEPARATOR = /^---\s*$/m;

/**
 * What a render manifest contributes to a render, as comparable text: a package manifest without its version and
 * dependency specifiers, a pnpm lockfile as what the render manifests' importers resolve. Null when unreadable.
 */
export function renderRelevantManifest(file, text, manifests, options) {
  if (text === null) return null;
  try {
    if (PNPM_LOCKFILE.test(file)) {
      const roots = storybookImporters(file, manifests);
      return text.split(DOCUMENT_SEPARATOR).filter((part) => part.trim()).map((part) => importerResolution(part, roots, options)).join("\n---\n");
    }
    return JSON.stringify(renderRelevantPackageFields(text));
  } catch {
    return null;
  }
}

/**
 * Match repo files supplied by reachable pnpm file: dependencies in either revision.
 * References are relative to the lockfile. A directory reference includes its tracked descendants.
 */
export function frozenLocalInputPredicate(manifests, ...revisions) {
  const roots = new Set();
  for (const file of manifests.filter((file) => PNPM_LOCKFILE.test(file))) {
    const texts = new Set(revisions.map((read) => read(file)));
    for (const text of texts) {
      const candidates = new Set();
      const localFile = (reference) => {
        if (!reference || path.posix.isAbsolute(reference)) return;
        const root = path.posix.normalize(path.posix.join(path.posix.dirname(file), reference)).replace(/\/$/, "");
        if (root !== ".." && !root.startsWith("../")) candidates.add(root);
      };
      if (renderRelevantManifest(file, text, manifests, { localFile, warn: () => {} }) !== null) {
        for (const candidate of candidates) roots.add(candidate);
      }
    }
  }
  return (file) => {
    if (roots.size === 0) return false;
    for (let segment = file; segment !== "."; segment = path.posix.dirname(segment)) {
      if (roots.has(segment)) return true;
    }
    return roots.has(".");
  };
}

/** A package manifest's fields without its version and dependency specifiers. Throws on text that is not an object. */
export function renderRelevantPackageFields(text) {
  const value = JSON.parse(text);
  for (const field of ["version", ...MANIFEST_DEPENDENCY_FIELDS]) delete value[field];
  return value;
}

/** The lockfile-relative importers of the render manifests' package manifests. */
export function storybookImporters(lockfile, manifests) {
  const lockDir = path.posix.dirname(lockfile);
  return manifests.filter((manifest) => PACKAGE_MANIFEST.test(manifest)).map((manifest) => path.posix.relative(lockDir, path.posix.dirname(manifest)) || ".");
}

/** Reads `base` in `repo` through one `git cat-file --batch` per request: its file list, many files at once, or one. */
export function gitBaseReader(repo, base) {
  const run = (args, input, timeout) => execFileSync("git", ["-C", repo, ...args], { encoding: input === undefined ? "utf8" : undefined, input,
    maxBuffer: SELECTION_MAX_BUFFER, ...(timeout === undefined ? {} : { timeout, killSignal: "SIGKILL" }), stdio: ["pipe", "pipe", "pipe"] });
  const list = (args) => run(args).split("\0").filter(Boolean);
  const baseFiles = new Set(readGitInventory(repo, ["ls-tree", "-r", "-z", "--name-only", base], { maxBuffer: SELECTION_MAX_BUFFER }).split("\0").filter(Boolean));
  const blobs = new Map();
  const baseBlobs = (files, timeout) => {
    const missing = [...new Set(files)].filter((file) => !blobs.has(file));
    const wanted = missing.filter((file) => baseFiles.has(file));
    if (wanted.length) {
      const output = run(["cat-file", "--batch"], `${wanted.map((file) => `${base}:${file}`).join("\n")}\n`, timeout);
      let offset = 0;
      for (const file of wanted) {
        const end = output.indexOf(10, offset);
        const header = output.subarray(offset, end).toString();
        offset = end + 1;
        if (header.endsWith("missing")) continue;
        const size = Number(header.split(" ")[2]);
        blobs.set(file, output.subarray(offset, offset + size).toString("utf8"));
        offset += size + 1;
      }
    }
    for (const file of missing) if (!blobs.has(file)) blobs.set(file, null);
    return new Map(files.map((file) => [file, blobs.get(file)]));
  };
  return { run, list, baseFiles, baseBlobs, baseText: (file) => baseBlobs([file]).get(file) };
}
