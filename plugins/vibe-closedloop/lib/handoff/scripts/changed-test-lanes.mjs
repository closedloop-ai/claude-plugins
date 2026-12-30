import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { capturedJson } from "../../vibe/scripts/captured-json.mjs";
import { readGitInventory } from "../../vibe/scripts/git-inventory.mjs";
import { providerDataOr, sessionBinding } from "../../vibe/scripts/provider.mjs";
import { validationDiff, ValidationChange } from "../../vibe/scripts/validation-diff.mjs";
import { isCollectedTestFile, isE2ePath, TEST_SPEC_PATTERN } from "../../../skills/vibe/scripts/test-files.mjs";
import { policyAdvisory } from "../../vibe/scripts/policy-advisory.mjs";
import { gitBaseReader } from "../../../skills/handoff/scripts/frozen-render-base.mjs";

const SAFE_PATH = /^(?:[\w.][\w.-]*\/)*[\w.][\w.-]*$/;
const GENERIC_TEST = /^(?:vitest run(?: --config [\w./-]+)?|node --test)$/;
const NODE_TS_TEST = /^node --experimental-strip-types --test (?:\.?[\w./*?-]+\s*)+$/;
export const quoteLaneArgument = value => /^[\w./:@=-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";

/**
 * Select the same Desktop runner, prerequisites, and test environment as the
 * owning node lane, using its census rather than a second file allowlist.
 * This source is sent as argv to Node inside that package on the runner.
 */
function desktopNodeReplay(tracerPreloadModule) {
  return [
    'const { spawnSync } = await import("node:child_process");',
    'const { censusTestFiles } = await import("./scripts/node-test-census.mjs");',
    'const { hermeticGitEnv, DESKTOP_TEST_STRICT_ENV } = await import("./scripts/hermetic-git-env.mjs");',
    'const { resolveLaneConcurrency, resolveTestTimeoutMs } = await import("./scripts/node-test-lane-settings.mjs");',
    'const { withoutTracerPreload } = await import(' + JSON.stringify(tracerPreloadModule) + ');',
    'const [file] = process.argv.slice(1);',
    'const census = censusTestFiles();',
    'const env = { ...hermeticGitEnv(), ...DESKTOP_TEST_STRICT_ENV };',
    'const legacy = census.nodeTest.includes(file);',
    'if (!legacy && !census.vitest.includes(file)) { console.warn("DESKTOP_TEST_NOT_COLLECTED: Desktop Node CI does not collect " + file); process.exit(0); }',
    'const run = (args, env) => { const r = spawnSync("pnpm", args, { stdio: "inherit", env }); if (r.error) throw r.error; if (r.status !== 0) process.exit(r.status ?? 1); };',
    'run(["run", "assert:test-prereqs"], env);',
    'if (legacy) run(["exec", "tsx", "--test", "--test-timeout=" + resolveTestTimeoutMs(), "--test-reporter=spec", "--test-concurrency=" + resolveLaneConcurrency(), file], withoutTracerPreload(env));',
    'else run(["exec", "vitest", "run", "--config", "vitest.node.config.ts", file], env);',
  ].join(" ");
}

/** Resolve a selected test to its repository's existing CI runner. */
function testLaneResolver(...source) {
  const resolve = testRunner(...source);
  return (file, kind) => {
    const found = resolve(file, kind);
    return found && { name: found.name, command: found.command };
  };
}

/** The package directory and script that run each test file, or null for a test no package script owns. */
export function testScriptOwner(worktree, head) {
  const resolve = testRunner(worktree, head, sessionBinding(worktree));
  return (file) => {
    const found = resolve(file, ValidationChange.Test);
    return found && { directory: found.directory, script: found.script };
  };
}

/** Resolve the repository's browser runner and file scope for a Storybook play. */
export function storyTestCommand(worktree, head, file) {
  return testRunner(worktree, head, sessionBinding(worktree))(file, ValidationChange.Play)?.command ?? null;
}

function testRunner(worktree, head, binding) {
  const routes = providerDataOr(binding, "recipes", "changedTests", []);
  const manifest = directory => {
    try {
      return capturedJson(execFileSync("git", ["-C", worktree, "show", `${head ?? "HEAD"}:${directory === "." ? "" : directory + "/"}package.json`],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 4 * 1024 * 1024, timeout: 30_000 }));
    } catch { return null; }
  };
  return (file, kind) => {
    if (!SAFE_PATH.test(file) || isE2ePath(file)) return null;
    const route = routes.find(item => item.kind === kind && (item.file ? item.file === file : file.startsWith(item.prefix)));
    let directory = route?.directory ?? path.posix.dirname(file);
    let owner = manifest(directory);
    while (!route && !owner && directory !== ".") {
      directory = path.posix.dirname(directory);
      owner = manifest(directory);
    }
    if (!owner) return null;
    const localFile = path.posix.relative(directory, file);
    const prefix = directory === "." ? ["pnpm"] : ["pnpm", "--dir", directory];
    const script = route?.script ?? "test";
    let argv;
    if (route?.runner === "desktop-node" && typeof route.tracerPreloadModule === "string" && owner.scripts?.[script]?.includes("scripts/run-node-tests.mjs")) {
      argv = [...prefix, "exec", "node", "--input-type=module", "-e", desktopNodeReplay(route.tracerPreloadModule), "--", localFile];
    } else if (route?.runner === "storybook-browser" && owner.scripts?.[script]?.startsWith("STORYBOOK_BROWSER_TESTS=1 vitest run")) {
      argv = ["STORYBOOK_BROWSER_TESTS=1", ...prefix, "exec", "vitest", "run", localFile];
    } else if (route?.runner === "single-file-script" && typeof owner.scripts?.[script] === "string") {
      argv = [...prefix, "run", script];
    } else if (kind === ValidationChange.Test && NODE_TS_TEST.test(owner.scripts?.[script] ?? "")) {
      argv = ["node", "--experimental-strip-types", "--test", `./${file}`];
    } else if (kind === ValidationChange.Test && TEST_SPEC_PATTERN.test(file) && GENERIC_TEST.test(owner.scripts?.[script] ?? "")) {
      argv = [...prefix, "run", script, localFile];
    } else {
      return null;
    }
    // These existing CI selectors are set by shard and affected-suite jobs.
    // The positional file is the scope when replaying one of those jobs here.
    const unsharded = ["VITEST_SHARD=", "NODE_TEST_SHARD=", "AFFECTED_SCRIPT_SUITES="];
    return { name: file, command: [...unsharded, ...argv].map(quoteLaneArgument).join(" "), directory, script };
  };
}

/** One CI-native command per changed file. Fall back to repository lanes when any owner is unknown. */
export function changedTestLanes(worktree, base, head = null, binding = sessionBinding(worktree)) {
  if (!base) return null;
  try {
    const { byPath, onlyTests } = validationDiff(worktree, base, head);
    if (!onlyTests) return null;
    const resolve = testLaneResolver(worktree, head, binding);
    const lanes = [...byPath].map(([file, kind]) => resolve(file, kind));
    return lanes.every(Boolean) ? lanes.sort((a, b) => a.name.localeCompare(b.name)) : null;
  } catch { return null; }
}

const NODE_PLUGIN_TEST = /^plugins\/.*\.test\.[cm]?js$/;
const GENERIC_GUARD = /(?:^|\/)(?:generic\.test\.mjs|test_vibe_generic_scan\.py)$/;
const IMPLEMENTATION_SCRIPT = /\.(?:[cm]?[jt]sx?|sh|py)$/;
const SOURCE_PATH_LITERAL = /(['"`])([\w./-]+)\1/g;

function projectRoot(file) {
  return /^(?:plugins|tools)\/[^/]+/.exec(file)?.[0];
}

/** Find path literals and joined path components, including Python pathlib chains and Node path.join. */
function sourcePathReferences(source) {
  const words = [...source.matchAll(SOURCE_PATH_LITERAL)];
  const refs = [];
  for (let i = 0; i < words.length; i++) {
    const first = words[i];
    let ref = first[2];
    const inJoin = Math.max(source.lastIndexOf("join(", first.index), source.lastIndexOf("resolve(", first.index)) >
      source.lastIndexOf(")", first.index);
    while (i + 1 < words.length) {
      const current = words[i], next = words[i + 1];
      const separator = source.slice(current.index + current[0].length, next.index).trim();
      if (separator !== "/" && !(inJoin && separator === ",")) break;
      ref += "/" + next[2];
      i++;
    }
    refs.push(ref);
  }
  return refs;
}

const LOAD_CALL = "readFile(?:Sync)?|readAssembled|skill_split\\.read|createReadStream|open(?:Sync)?|require|import|spawn(?:Sync)?|execFile(?:Sync)?";

function callArguments(source, start) {
  let depth = 1;
  const tokens = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|[()]/g;
  tokens.lastIndex = start;
  for (let token; (token = tokens.exec(source));) {
    if (token[1]) continue;
    depth += token[0] === "(" ? 1 : -1;
    if (depth === 0) return source.slice(start, token.index);
  }
  return "";
}

/** Limit candidates to loader arguments, including paths stored in a test's local bindings. */
function loadedPathReferences(source) {
  const bindings = new Map();
  for (const [, name, expression] of source.matchAll(/^\s*(?:(?:const|let)\s+)?(\w+)\s*=\s*([^;\n]+)[;\s]*$/gm)) {
    bindings.set(name, expression);
  }
  const localReaders = [...bindings].filter(([, body]) =>
    new RegExp(`=>\\s*(?:[\\w.]+\\.)?(?:${LOAD_CALL})\\(`).test(body)).map(([name]) => name);
  const calls = new RegExp(`\\b(?:${[LOAD_CALL, ...localReaders].join("|")})\\s*\\(`, "g");
  const inputs = [...source.matchAll(calls)].map(match =>
    [callArguments(source, match.index + match[0].length), match[0].replace(/\s*\($/, "")]);
  for (const [, receiver] of source.matchAll(/^\s*(?:\w+\s*=\s*)?(.+?)\.(?:read_text|read_bytes)\s*\(/gm)) {
    inputs.push([receiver]);
  }
  const refs = new Set();
  const visited = new Set();
  function collect(expression, relativeRoot) {
    for (const reference of sourcePathReferences(expression)) {
      refs.add(relativeRoot ? "./" + path.posix.join(relativeRoot, reference) : reference);
    }
    const unquoted = expression.replace(SOURCE_PATH_LITERAL, "");
    for (const [name] of unquoted.matchAll(/\b\w+\b/g)) {
      if (visited.has(name) || !bindings.has(name)) continue;
      visited.add(name);
      collect(bindings.get(name));
    }
  }
  for (const [input, reader] of inputs) {
    const base = /\b(?:join|resolve)\(\s*(\w+)\s*,\s*\w+\)/.exec(bindings.get(reader) ?? "")?.[1];
    const relativeRoot = /\b(?:join|resolve)\(\s*import\.meta\.dirname\s*,\s*(['"])([\w./-]+)\1\)/.exec(bindings.get(base) ?? "")?.[2];
    collect(input, relativeRoot);
  }
  return refs;
}

/** Prefer the test's explicit relative path or project over ambiguous bare filenames. */
function referenceTargets(reference, testFile, knownPaths) {
  const normalized = path.posix.normalize(reference);
  if (reference.startsWith("./") || reference.startsWith("../")) {
    return [path.posix.join(path.posix.dirname(testFile), normalized)];
  }
  if (normalized.startsWith("plugins/") || normalized.startsWith("tools/") || normalized.startsWith(".github/")) {
    return [normalized];
  }
  const candidates = (knownPaths.get(path.posix.basename(normalized)) ?? [])
    .filter(file => file === normalized || file.endsWith("/" + normalized));
  const testDir = path.posix.dirname(testFile);
  const adjacent = candidates.find(file => file === path.posix.join(testDir, normalized));
  if (adjacent) return [adjacent];
  const project = projectRoot(testFile);
  const scoped = project ? candidates.filter(file => file.startsWith(project + "/")) : [];
  return scoped.length ? scoped : candidates;
}

const MODULE_FILE = /\.(?:[cm]?[jt]sx?|py)$/;
const isDataPath = file => !MODULE_FILE.test(file) && file.includes("/");

/** The paths and names a module's source holds, and whether it reads files or lists folders. */
export function sourceNames(source) {
  return { names: new Set(sourcePathReferences(source).map(reference => path.posix.normalize(reference))),
    reads: FILE_READ.test(source), scans: DIRECTORY_SCAN.test(source) };
}

/**
 * Why a test depends on a changed data file that a helper may read for it: no import shows such a read. It reads the
 * file when it names the whole path, or names the file or lists a folder while a helper holds that folder. When only
 * its modules name the file, it "reaches" it, because a helper is also imported for other things.
 */
export function helperReadReasons(test, modules, changed) {
  return [...changed].filter(isDataPath).flatMap(data => {
    const [folder, name] = [path.posix.dirname(data), path.posix.basename(data)];
    if (test.names.has(data)) return [`reads path ${data}`];
    const holder = modules.find(({ names, reads, scans }) => (reads || scans) && (names.has(folder) || names.has(data)));
    if (!holder) return [];
    const direct = test.names.has(name) || (test.scans && holder.names.has(folder));
    if (!direct && !modules.some(module => module.names.has(name) || module.names.has(data))) return [];
    return [`${direct ? "reads path" : "reaches"} ${data} through ${holder.file}`];
  });
}

/** Index the changed basenames alongside their unchanged peers for suffix resolution. */
export function testPathIndex(files, changed) {
  const names = new Set([...changed].map(file => path.posix.basename(file)));
  const byName = new Map();
  for (const file of new Set([...files, ...changed])) {
    const name = path.posix.basename(file);
    if (!names.has(name)) continue;
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(file);
  }
  return byName;
}

/** Return changed files read or executed by a test, including the files it declares and its source-tree scan. */
export function pathReaderFiles(source, testFile, knownPaths, changed, scripts = [], imports = new Set()) {
  const paths = new Set(declaredReads(source).map(({ target }) => target).filter(target => changed.has(target)));
  for (const reference of loadedPathReferences(source)) {
    if (imports.has(reference)) continue;
    for (const file of referenceTargets(reference, testFile, knownPaths)) {
      if (changed.has(file)) paths.add(file);
    }
  }
  if (source.includes("readdirSync(") && source.includes("readFileSync(")) {
    const scope = /\bconst sourceFolders\s*=\s*\[([^\]]*)\]/.exec(source)?.[1];
    const folders = scope ? sourcePathReferences(scope) : [];
    for (const file of scripts) if (folders.some(folder => file.startsWith(folder + "/"))) paths.add(file);
  }
  if (/^\s*from vibe_contract_text import .*\bagent\b/m.test(source)) {
    for (const [, , name] of source.matchAll(/\bagent\(\s*(['"])([\w-]+)\1\s*\)/g)) {
      const file = projectRoot(testFile) + "/agents/" + name + ".md";
      if (changed.has(file)) paths.add(file);
    }
  }
  return [...paths].sort();
}

const FILE_READ = /\b(?:readFileSync|readFile)\s*\(/;
const DIRECTORY_SCAN = /\b(?:readdirSync|readdir|opendirSync|opendir)\s*\(/;
const GLOB_READ = /\b(globSync|glob|rglob)\(\s*(['"])([\w./*?{}[\],-]+)\2/g;
const GIT_PATHSPEC = /(['"])(?::\(glob\))?([\w./*?{}[\],-]+)\1/g;
const DIRECTORY_INPUT = /\b(?:readdirSync|readdir|opendirSync|opendir)\(\s*(?:path\.)?(?:join|resolve)\(\s*(import\.meta\.dirname|process\.cwd\(\))\s*,\s*(['"])([\w./-]+)\2/g;
const GIT_FILE_LIST = /\[\s*['"]ls-files['"]([\s\S]*?)\]/g;
const MODULE_URL = /\bnew URL\(\s*['"]([^'"\n]+)['"]\s*,\s*import\.meta\.url\s*\)/g;
const READ_LITERAL = /\b(?:readFileSync|readFile|readdirSync|readdir|opendirSync|opendir)\s*\(\s*['"]([^'"\n]+)['"]/g;

/**
 * What a test says it reads, one repo-relative `@vibe-test-reads path` comment per target. A trailing slash names a
 * directory, and a pattern such as `docs/*.md` the files it matches.
 */
function declaredReads(text) {
  if (!text.includes("@vibe-test-reads")) return [];
  return insideRepository([...text.matchAll(/(?:\/\/|#)\s*@vibe-test-reads\s+([^\r\n]+?)[ \t]*$/gm)]
    .map(([, target]) => ({ target, directory: /\/$|[*?{[]/.test(target) })));
}

/** Why a test that declares its reads belongs with a change: the changed files it names and the scans that hold one. */
export function declaredReadReasons(text, changed) {
  const dependencies = declaredReads(text);
  return [...dependencies.filter(({ target }) => changed.includes(target)).map(({ target }) => `reads path ${target}`),
    ...directoryReadReasons(dependencies, changed)];
}

/** Normalize each target, dropping one that leaves the repository. */
function insideRepository(dependencies) {
  return dependencies.flatMap(({ target, directory }) => {
    const resolved = path.posix.normalize(target).replace(/\/$/, "");
    return path.posix.isAbsolute(resolved) || resolved === ".." || resolved.startsWith("../") || resolved.includes("\\")
      ? [] : [{ target: resolved, directory }];
  });
}

/** The files and directories a test reads: the ones it declares and the ones its source shows. */
export function fileReadDependencies(test, text) {
  const scans = DIRECTORY_SCAN.test(text);
  const dependencies = declaredReads(text);
  if (scans || FILE_READ.test(text)) {
    for (const [, target] of text.matchAll(MODULE_URL)) {
      if (target.startsWith(".")) dependencies.push({
        target: path.posix.join(path.posix.dirname(test), target),
        directory: scans,
      });
    }
    for (const [call, target] of text.matchAll(READ_LITERAL)) {
      dependencies.push({ target, directory: DIRECTORY_SCAN.test(call) });
    }
  }
  for (const [, base, , folder] of text.matchAll(DIRECTORY_INPUT)) {
    dependencies.push({ target: base === "import.meta.dirname" ? path.posix.join(path.posix.dirname(test), folder) : folder, directory: true });
  }
  if (scans) {
    const folders = /\bconst sourceFolders\s*=\s*\[([^\]]*)\]/.exec(text)?.[1];
    if (folders) for (const target of sourcePathReferences(folders)) dependencies.push({ target, directory: true });
  }
  for (const [, method, , pattern] of text.matchAll(GLOB_READ)) {
    dependencies.push({ target: method === "rglob" ? "**/" + pattern : pattern, directory: true });
  }
  const arrays = new Map([...text.matchAll(/\bconst\s+(\w+)\s*=\s*\[([^\]]*)\]/g)].map(([, name, value]) => [name, value]));
  for (const [, args] of text.matchAll(GIT_FILE_LIST)) {
    const separator = /['"]--['"]/.exec(args);
    if (!separator) continue;
    const scope = args.slice(separator.index + separator[0].length);
    const spread = [...scope.matchAll(/\.\.\.(\w+)/g)].map(([, name]) => arrays.get(name) ?? "").join(",");
    const roots = [...(scope + "," + spread).matchAll(GIT_PATHSPEC)].map(([, , target]) => target);
    for (const target of roots) dependencies.push({ target, directory: true });
    if (!roots.length && /^\s*$/.test(scope)) dependencies.push({ target: ".", directory: true });
  }
  return insideRepository(dependencies);
}

/** Match directory scans once per scope, and honor a scan's glob when it declares one. */
export function directoryReadReasons(dependencies, changed) {
  const reasons = new Set();
  for (const { target, directory } of dependencies) {
    if (!directory) continue;
    const wildcard = target.search(/[*?{\[]/);
    const prefix = wildcard < 0 ? target : path.posix.dirname(target.slice(0, wildcard) + "_");
    if (changed.some(file => wildcard < 0 ? target === "." || file.startsWith(target + "/")
      : path.posix.matchesGlob(file, target))) reasons.add(`scans directory ${prefix}`);
  }
  return [...reasons].sort();
}

/** Keep conventional guards with changes to tests in their project when they declare no directory scan. */
export function genericGuardReasons(file, dependencies, changedTests) {
  if (!GENERIC_GUARD.test(file) || dependencies.some(({ directory }) => directory)) return [];
  const root = projectRoot(file) ?? path.posix.dirname(file);
  return changedTests.some(changed => root === "." || changed.startsWith(root + "/"))
    ? [`test guard for changed tests in ${root}`] : [];
}

/** Discover named and whole-tree readers from test source at the same comparison head. */
export function fileReaderTestLanes(worktree, base, head = null) {
  if (!base) return [];
  try {
    const { byPath } = validationDiff(worktree, base, head);
    const changed = new Set(byPath.keys());
    if (!changed.size) return [];
    const atHead = head ? gitBaseReader(worktree, head) : null;
    const inventory = atHead?.baseFiles ?? new Set(readGitInventory(worktree,
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean));
    const knownPaths = testPathIndex(inventory, changed);
    const scripts = [...byPath].filter(([file, kind]) => kind !== ValidationChange.Test && IMPLEMENTATION_SCRIPT.test(file))
      .map(([file]) => file);
    const changedTests = [...byPath].filter(([, kind]) => kind === ValidationChange.Test).map(([file]) => file);
    const candidates = [...inventory].filter(file => SAFE_PATH.test(file) && isCollectedTestFile(file));
    const committed = atHead?.baseBlobs(candidates);
    const files = new Map(candidates.flatMap(file => {
      try {
        const local = path.join(worktree, file);
        const source = committed ? committed.get(file) : lstatSync(local).isFile() ? readFileSync(local, "utf8") : "";
        if (source == null) return [];
        const reads = pathReaderFiles(source, file, knownPaths, changed, scripts);
        const dependencies = fileReadDependencies(file, source);
        const reasons = [...reads.map(read => `reads path ${read}`),
          ...directoryReadReasons(dependencies, [...changed]), ...genericGuardReasons(file, dependencies, changedTests)];
        return reasons.length ? [[file, reasons]] : [];
      } catch { return []; }
    }));
    let resolve;
    return [...files.keys()].sort().flatMap(file => {
      const reasons = files.get(file);
      if (!isCollectedTestFile(file) || !SAFE_PATH.test(file) || isE2ePath(file)) return [];
      const command = file.endsWith(".py") ? "uv run pytest"
        : NODE_PLUGIN_TEST.test(file) ? "node --test" : null;
      if (command) return [{ name: file, command: `${command} ./${file}`, reasons }];
      try {
        resolve ??= testLaneResolver(worktree, head, sessionBinding(worktree));
        const lane = resolve(file, ValidationChange.Test);
        if (lane) return [{ ...lane, reasons }];
      } catch { /* Keep conventional Node specs available without a provider recipe. */ }
      return /\.test\.[cm]js$/.test(file) ? [{ name: file, command: `node --test ./${file}`, reasons }] : [];
    });
  } catch {
    policyAdvisory({ code: "FILE_READER_TEST_DISCOVERY", worktree,
      found: "Could not search for tests that read the changed files",
      suggest: "run the repository's test lanes and check its working tree and Git access" });
    return [];
  }
}
