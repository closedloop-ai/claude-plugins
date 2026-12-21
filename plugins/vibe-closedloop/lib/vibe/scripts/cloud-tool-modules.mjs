// Staged cloud tools live in one directory. They use named sibling imports, including re-exports
// and lazy imports, so the same layout works at any pinned tooling revision.
const siblingImports = /(?:^\s*(?:import|export)\s+(?:(?:[^;'"\x60]*?\sfrom\s+))?|\bimport\s*\(\s*)['"]\.\/([\w-]+\.mjs)['"]/gm;

/** Read the entry points and their transitive sibling modules, without executing the sources. */
export function cloudToolModules(entries, read) {
  const modules = new Map();
  function visit(name) {
    if (modules.has(name)) return;
    const source = read(name);
    modules.set(name, source);
    for (const [, dependency] of source.matchAll(siblingImports)) visit(dependency);
  }
  for (const name of entries) visit(name);
  return modules;
}

const shellLiteral = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";

/** Fetch the verified revision and stage the requested files without a shell script. */
export function pinnedToolSetup({ dir, commit, ref = commit, sha256, root, files, remote }) {
  const script = `
const fs = require("node:fs"), {execFileSync} = require("node:child_process");
const [remote, dir, commit, ref, expected, root, mapping] = process.argv.slice(1);
const git = (...args) => execFileSync("git", args, {maxBuffer: 8 * 1024 * 1024});
git("fetch", "--no-tags", remote, ref);
git("merge-base", "--is-ancestor", commit, "FETCH_HEAD");
const files = JSON.parse(mapping).map(file => {
  const [name, source] = Array.isArray(file) ? file : [file, root + "/" + file];
  return [name, git("show", commit + ":" + source)];
});
if (expected) {
  const hash = require("node:crypto").createHash("sha256");
  for (const [, body] of files) hash.update(body);
  if (hash.digest("hex") !== expected) throw new Error("Pinned tooling SHA-256 differs");
}
fs.mkdirSync(dir, {mode: 0o700});
for (const [name, body] of files) fs.writeFileSync(dir + "/" + name, body, {mode: 0o600, flag: "wx"});
`.trim().replaceAll("\n", " ");
  return "node -e " + [script, remote, dir, commit, ref, sha256 ?? "", root, JSON.stringify(files)].map(shellLiteral).join(" ");
}
