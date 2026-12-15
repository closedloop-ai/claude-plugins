#!/usr/bin/env node
// Inspect both revisions because removing or replacing an import still affects the build.
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { readGitInventory } from "../../../lib/vibe/scripts/git-inventory.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { importSpecifiers, resolveImport } from "./source-imports.mjs";

const TOOL = "tools/vibe-workers";
const ENTRY_MANIFEST = `${TOOL}/bundle-entries.json`;
const BUILD = `${TOOL}/build.mjs`;
const SOURCE_ROOT = "plugins/vibe";
const matchLoader = /\bvibeCore\(\s*["'](lib\/[^"'\n]+|hooks\/[^"'\n]+|shared\/[^"'\n]+)["']/g;
const splitPaths = text => text.split("\0").filter(Boolean);

/** Follow the build driver and bundle entries, including modules imported at build time to inspect their exports. */
export function vibeWorkerBundleInputs(files, read) {
  if (!files.has(BUILD)) return new Set();
  const config = files.has(ENTRY_MANIFEST) ? JSON.parse(read(ENTRY_MANIFEST)) : null;
  // The base can precede the entry manifest. Its production source files are the conservative starting set.
  const roots = config
    ? [...config.workers, ...config.libraries, config.parser].map(name => `${TOOL}/src/${name}.ts`).concat(`${TOOL}/src/${config.markdown}.mjs`)
    : [...files].filter(file => file.startsWith(`${TOOL}/src/`) && /\.(?:ts|mjs)$/.test(file) && !/\.test\.[^.]+$/.test(file));
  roots.push(BUILD, ENTRY_MANIFEST, `${TOOL}/package.json`, `${TOOL}/package-lock.json`, `${SOURCE_ROOT}/shared/vibe-core.mjs`);
  const inputs = new Set();
  while (roots.length) {
    const file = roots.pop();
    if (!files.has(file) || inputs.has(file)) continue;
    inputs.add(file);
    if (!/\.(?:ts|[cm]?js)$/.test(file)) continue;
    const text = read(file);
    roots.push(...importSpecifiers(file, text).filter(specifier => specifier.startsWith("."))
      .map(specifier => resolveImport(file, specifier, files)).filter(Boolean));
    roots.push(...[...text.matchAll(matchLoader)].map(([, relative]) => `${SOURCE_ROOT}/${relative}`));
  }
  return inputs;
}

/** Repository paths in the diff that reach the vibe-workers build. */
export function vibeWorkerBundleImpact(worktree, base) {
  const git = args => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const baseFiles = new Set(splitPaths(readGitInventory(worktree, ["ls-tree", "-r", "--name-only", "-z", base])));
  const other = splitPaths(readGitInventory(worktree, ["ls-files", "--others", "--exclude-standard", "-z"]));
  const changed = new Set([...other, ...splitPaths(git(["diff", "--name-only", "--no-renames", "-z", base, "--"]))]);
  const headFiles = new Set([...splitPaths(readGitInventory(worktree, ["ls-files", "-z"])), ...other]);
  if (!baseFiles.has(BUILD) && !headFiles.has(BUILD)) return [];
  const after = vibeWorkerBundleInputs(headFiles, file => {
    const target = path.join(worktree, file);
    let info;
    try { info = lstatSync(target); } catch (error) { if (error.code === "ENOENT") return ""; throw error; }
    return info.isFile() ? readFileSync(target, "utf8") : "";
  });
  const before = vibeWorkerBundleInputs(baseFiles, file => git(["show", `${base}:${file}`]));
  return [...changed].filter(file => before.has(file) || after.has(file)).sort();
}

/** The exact workflow matrix recipe includes both the build and committed output comparison. */
export function bundleBuildEvidenceProblem(impact, evidence, source, carriedAtSource = () => false) {
  if (impact.length === 0) return null;
  const definition = evidence?.targetedInventory?.laneReport?.matches?.find(lane => {
    try {
      const { job, matrix } = JSON.parse(lane.command);
      return matrix?.tool === "vibe-workers" && job?.steps?.some(({ run }) =>
        run?.includes("npm run build") && run.includes("git -C ../.. diff --exit-code") && run.includes("status --porcelain"));
    } catch { return false; }
  });
  if (definition && evidence?.testRuns?.some(row => row.lane === definition.name && row.command === definition.command
    && row.status === "passed" && row.exitCode === 0 && (row.commit === source.head || carriedAtSource(row)))) return null;
  return `vibe-workers bundle inputs changed (${impact.join(", ")}): run the repository workflow job that runs npm run build and verifies committed dist, and record a passing result at the tested source.`;
}

if (isEntryPoint(import.meta.url)) {
  const { values } = parseArgs({ options: { worktree: { type: "string" }, base: { type: "string" } } });
  if (!values.worktree || !values.base) throw new Error("--worktree and --base are required");
  const base = execFileSync("git", ["-C", values.worktree, "merge-base", "HEAD", values.base], { encoding: "utf8" }).trim();
  const changedInputs = vibeWorkerBundleImpact(values.worktree, base);
  process.stdout.write(`${JSON.stringify({ changedInputs, required: changedInputs.length > 0 })}\n`);
}
