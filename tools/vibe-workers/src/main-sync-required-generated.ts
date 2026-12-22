import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, posix } from "node:path";
import ts from "typescript";
import type { CheckCommand } from "./main-sync-lanes.js";
import { MainSyncError } from "./main-sync-contracts.js";
import { committedSet } from "./main-sync-committed-tree.js";
import { inputProducers } from "./main-sync-input-catalog.js";

const MAX_MODULES = 128;
const MAX_SOURCE_BYTES = 256 * 1024;
const MODULE_SUFFIXES = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"];
const MODULE_PATH = /\.[cm]?[jt]sx?$/;
const DIRECT_SCRIPT = /^(node --import tsx\/esm|node|tsx) (?:\.\/)?([\w./-]+\.[cm]?[jt]sx?)$/;

/** Read small committed files without resolving aliases through the filesystem or evaluating the source. */
function sourceText(root: string, path: string) {
  const target = join(root, path);
  try {
    const stat = lstatSync(target);
    if (stat.isFile() && stat.size <= MAX_SOURCE_BYTES && realpathSync(target) === target) return readFileSync(target, "utf8");
  } catch { /* The planner has no usable source at this path. */ }
  return undefined;
}

function entryPoints(root: string, commands: readonly CheckCommand[], committed: ReadonlySet<string>) {
  const text = committed.has("package.json") ? sourceText(root, "package.json") : undefined;
  let scripts: Record<string, unknown> | undefined;
  try { scripts = text ? JSON.parse(text)?.scripts : undefined; } catch { /* Direct Node checks need no manifest. */ }
  return commands.flatMap(({ argv, cwd }) => {
    if (cwd && cwd !== ".") return [];
    const scriptName = argv[1] === "run" ? argv[2] : argv[1];
    const script = argv[0] === "node" && argv[1] && !argv[1].startsWith("-") ? `node ${argv[1]}`
      : argv[0] === "pnpm" && scriptName && argv[1] !== "exec" && /^\w[\w:-]*$/.test(scriptName) ? scripts?.[scriptName] : undefined;
    const match = typeof script === "string" ? DIRECT_SCRIPT.exec(script.trim()) : null;
    if (!match || !committed.has(match[2]!)) return [];
    return [{ entry: match[2]!, command: argv.join(" "), transpile: match[1] !== "node" }];
  });
}

/** Static runtime imports and re-exports are eager; type-only and dynamic references do not prove a requirement. */
function runtimeImports(path: string, text: string, transpile: boolean) {
  const emitted = transpile ? ts.transpileModule(text, { fileName: path, compilerOptions: {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve,
  } }).outputText : text;
  const source = ts.createSourceFile(path, emitted, ts.ScriptTarget.Latest);
  return source.statements.flatMap((statement) => {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      if (clause?.isTypeOnly) return [];
      const bindings = clause?.namedBindings;
      if (!clause?.name && bindings && ts.isNamedImports(bindings) && bindings.elements.length
        && bindings.elements.every(element => element.isTypeOnly)) return [];
    } else if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly || statement.exportClause && ts.isNamedExports(statement.exportClause)
        && statement.exportClause.elements.length && statement.exportClause.elements.every(element => element.isTypeOnly)) return [];
    } else return [];
    const specifier = statement.moduleSpecifier;
    return specifier && ts.isStringLiteral(specifier) && /^\.\.?\//.test(specifier.text) ? [specifier.text] : [];
  });
}

function moduleCandidates(path: string) {
  if (MODULE_SUFFIXES.includes(posix.extname(path))) return [path, ...(/\.[cm]?jsx?$/.test(path)
    ? [path.replace(/\.([cm]?)js(x?)$/, ".$1ts$2"), ...(path.endsWith(".js") ? [path.slice(0, -3) + ".tsx"] : [])] : [])];
  return [path, ...MODULE_SUFFIXES.map(suffix => path + suffix), ...MODULE_SUFFIXES.map(suffix => `${path}/index${suffix}`)];
}

function hasFile(root: string, path: string) {
  try { return lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile() ?? false; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return false;
    throw error;
  }
}

/** The selected command's committed entry point proves known requirements without a separate producer list. */
export function verifySelectedGeneratedInputs(root: string, commands: readonly CheckCommand[]) {
  const producers = inputProducers(root);
  if (!producers.length || !commands.some(command => ["pnpm", "node"].includes(command.argv[0]!))) return;
  const committed = committedSet(root);
  const entries = entryPoints(root, commands, committed);
  const pending = entries.slice(0, MAX_MODULES);
  let incomplete = entries.length >= MAX_MODULES;
  const queued = new Set(pending.map(item => `${item.transpile}:${item.entry}`));
  for (const { entry, command, transpile } of pending) {
    const text = sourceText(root, entry);
    if (text === undefined) continue;
    for (const specifier of runtimeImports(entry, text, transpile)) {
      const target = posix.normalize(posix.join(posix.dirname(entry), specifier));
      const candidates = moduleCandidates(target);
      const producer = producers.find(owner => owner.roots.some(path =>
        target === path || target.startsWith(path + "/") || candidates.includes(path)));
      if (producer && !candidates.some(path => hasFile(root, path))) {
        const generation = producer.argv ? `Run ${producer.argv.join(" ")}, then capture inputs again with main-sync-inputs`
          : "No generation command is declared for this producer";
        throw new MainSyncError(`Selected check ${command} needs missing generated input ${target} from ${producer.id}. ${generation}`, "NEEDS_CHANGE");
      }
      const next = candidates.find(path => MODULE_PATH.test(path) && committed.has(path));
      const key = `${transpile}:${next}`;
      if (!next || queued.has(key)) continue;
      if (pending.length >= MAX_MODULES) { incomplete = true; continue; }
      queued.add(key);
      pending.push({ entry: next, command, transpile });
    }
  }
  if (incomplete || pending.length === MAX_MODULES) {
    process.stderr.write(`main-sync: Selected-check import inspection reached the ${MAX_MODULES}-module limit. Uninspected imports will be checked during validation.\n`);
  }
}
