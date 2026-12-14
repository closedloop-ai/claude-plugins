import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const STORYBOOK_CONFIG_FILE = /\.(?:[cm]?[jt]sx?)$/;

/**
 * Writes `.storybook-frozen-<token>` beside the worktree's `.storybook`: a main that spreads `.storybook`'s main with
 * its stories replaced by `storyFiles`, a preview re-exporting `.storybook`'s, and copies of its preview head and body
 * HTML. A sibling directory keeps every path `.storybook`'s main gives relative to its config directory the same.
 */
export function writeSubsetConfig(worktree, storyFiles, token) {
  const storybook = path.join(worktree, "apps", "storybook");
  const source = path.join(storybook, ".storybook");
  const configDir = path.join(storybook, `.storybook-frozen-${token}`);
  const named = (stem) => readdirSync(source).find((name) => STORYBOOK_CONFIG_FILE.test(name) && name.slice(0, name.lastIndexOf(".")) === stem);
  const main = named("main");
  const preview = named("preview");
  if (!main) throw new Error(`${source} has no main file to build a story subset from`);
  mkdirSync(configDir);
  const stories = storyFiles.map((file) => path.relative(configDir, path.join(worktree, file)).split(path.sep).join("/"));
  // Module specifiers go through JSON.stringify, so ship-plugins.mjs never reads these templates as this file's imports.
  const sourceModule = (file) => JSON.stringify(`../.storybook/${file.slice(0, file.lastIndexOf("."))}`);
  writeFileSync(path.join(configDir, "main.ts"), `import config from ${sourceModule(main)};\n\nexport default { ...config, stories: ${JSON.stringify(stories)} };\n`);
  if (preview) {
    writeFileSync(path.join(configDir, preview), `export * from ${sourceModule(preview)};\nexport { default } from ${sourceModule(preview)};\n`);
  }
  for (const html of ["preview-head.html", "preview-body.html"]) {
    if (existsSync(path.join(source, html))) writeFileSync(path.join(configDir, html), readFileSync(path.join(source, html)));
  }
  return configDir;
}

/** The story files a subset build was given that its `index.json` holds no entry for (all of them if it is unreadable). */
export function subsetFilesMissing({ worktree, storybook, staging, present }) {
  let imported;
  try {
    const index = JSON.parse(readFileSync(path.join(staging, "index.json"), "utf8"));
    imported = new Set(Object.values(index.entries ?? {}).map((entry) => path.normalize(path.join(storybook, entry.importPath))));
  } catch {
    return present;
  }
  return present.filter((file) => !imported.has(path.normalize(path.join(worktree, file))));
}

/** Moves a successful build's staging output into place, restoring the prior output if that fails. */
export function installStaticBuild({ output, staging, previous }) {
  let movedPrevious = false;
  let installedStaging = false;
  try {
    if (existsSync(output)) {
      renameSync(output, previous);
      movedPrevious = true;
    }
    renameSync(staging, output);
    installedStaging = true;
    rmSync(previous, { recursive: true, force: true });
  } catch (error) {
    if (installedStaging) rmSync(output, { recursive: true, force: true });
    if (movedPrevious && existsSync(previous)) renameSync(previous, output);
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}
