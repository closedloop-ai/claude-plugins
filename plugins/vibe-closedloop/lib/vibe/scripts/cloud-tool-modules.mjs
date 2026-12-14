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
