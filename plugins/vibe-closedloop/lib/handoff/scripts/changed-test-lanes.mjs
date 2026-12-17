import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { capturedJson } from "../../vibe/scripts/captured-json.mjs";
import { readGitInventory } from "../../vibe/scripts/git-inventory.mjs";
import { providerDataOr, sessionBinding } from "../../vibe/scripts/provider.mjs";
import { validationDiff, ValidationChange } from "../../vibe/scripts/validation-diff.mjs";
import { isCollectedTestFile, isE2ePath, TEST_SPEC_PATTERN } from "../../../skills/vibe/scripts/test-files.mjs";
import { policyAdvisory } from "../../vibe/scripts/policy-advisory.mjs";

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
function testLaneResolver(worktree, head, binding) {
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
    return { name: file, command: [...unsharded, ...argv].map(quoteLaneArgument).join(" ") };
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
    const inJoin = source.lastIndexOf("join(", first.index) > source.lastIndexOf(")", first.index);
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

/** Prefer the test's explicit relative path or project over ambiguous bare filenames. */
function targetsReference(reference, testFile, knownPaths, changed) {
  const normalized = path.posix.normalize(reference);
  if (reference.startsWith("./") || reference.startsWith("../")) {
    return changed.has(path.posix.join(path.posix.dirname(testFile), normalized));
  }
  if (normalized.startsWith("plugins/") || normalized.startsWith("tools/") || normalized.startsWith(".github/")) {
    return changed.has(normalized);
  }
  const candidates = (knownPaths.get(path.posix.basename(normalized)) ?? [])
    .filter(file => file === normalized || file.endsWith("/" + normalized));
  const testDir = path.posix.dirname(testFile);
  const adjacent = candidates.find(file => file === path.posix.join(testDir, normalized));
  if (adjacent) return changed.has(adjacent);
  const project = projectRoot(testFile);
  const scoped = project ? candidates.filter(file => file.startsWith(project + "/")) : [];
  return (scoped.length ? scoped : candidates).some(file => changed.has(file));
}

/** The guard declares sourceFolders and walks them recursively. Use that scope directly from its source. */
function readsImplementationTree(source, scripts) {
  if (!source.includes("readdirSync(") || !source.includes("readFileSync(")) return false;
  const scope = /\bconst sourceFolders\s*=\s*\[([^\]]*)\]/.exec(source)?.[1];
  return !!scope && sourcePathReferences(scope).some(folder => scripts.some(file => file.startsWith(folder + "/")));
}

function readsChangedPath(source, testFile, knownPaths, changed, scripts) {
  if (readsImplementationTree(source, scripts)) return true;
  if (/^\s*from vibe_contract_text import .*\bagent\b/m.test(source)) {
    // This helper appends .md under the consuming plugin's agents directory.
    const agents = [...source.matchAll(/\bagent\(\s*(['"])([\w-]+)\1\s*\)/g)];
    if (agents.some(([, , name]) => changed.has(projectRoot(testFile) + "/agents/" + name + ".md"))) return true;
  }
  return sourcePathReferences(source).some(reference => targetsReference(reference, testFile, knownPaths, changed));
}

/** Discover named and whole-tree readers from test source at the same comparison head. */
export function fileReaderTestLanes(worktree, base, head = null) {
  if (!base) return [];
  try {
    const { byPath } = validationDiff(worktree, base, head);
    const changed = new Set(byPath.keys());
    const names = new Set([...changed].map(file => path.posix.basename(file)).filter(name => !/[\r\n]/.test(name)));
    if (!names.size) return [];
    const patterns = new Set(names);
    for (const file of changed) {
      const agent = /(?:^|\/)agents\/([\w-]+)\.md$/.exec(file);
      if (agent) patterns.add(agent[1]);
    }
    const scripts = [...byPath].filter(([file, kind]) => kind !== ValidationChange.Test && IMPLEMENTATION_SCRIPT.test(file))
      .map(([file]) => file);
    if (scripts.length) patterns.add("sourceFolders");
    const candidates = [":(glob)**/*.test.*", ":(glob)**/*.spec.*", ":(glob)**/test_*.py", ":(glob)**/*_test.py"];
    const grep = (args, patterns) => {
      const result = spawnSync("git", ["-C", worktree, "grep", "-lI", "-z", "-F", ...args,
        "-f", "-", ...(head ? [head] : []), "--", ...candidates],
      { input: patterns.join("\n") + "\n", encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 30_000 });
      if (result.status !== 0) {
        if (result.status !== 1) policyAdvisory({ code: "FILE_READER_TEST_DISCOVERY", worktree,
          found: "Could not search for tests that read the changed files",
          suggest: "run the repository's test lanes and check its working tree and Git access" });
        return [];
      }
      return (result.stdout ?? "").split("\0").filter(Boolean).map(file => head ? file.slice(head.length + 1) : file);
    };
    const inventory = head
      ? readGitInventory(worktree, ["ls-tree", "-r", "--name-only", "-z", head])
      : readGitInventory(worktree, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
    const namesInTree = inventory.split("\0").filter(Boolean);
    const knownPaths = new Map();
    for (const file of new Set([...namesInTree, ...changed])) {
      const basename = path.posix.basename(file);
      if (!names.has(basename)) continue;
      if (!knownPaths.has(basename)) knownPaths.set(basename, []);
      knownPaths.get(basename).push(file);
    }
    const files = new Set(grep(head ? [] : ["--untracked"], [...patterns]).filter(file => {
      if (!SAFE_PATH.test(file)) return false;
      const local = path.join(worktree, file);
      try {
        const source = head
          ? execFileSync("git", ["-C", worktree, "show", `${head}:${file}`],
            { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 4 * 1024 * 1024, timeout: 30_000 })
          : lstatSync(local).isFile() ? readFileSync(local, "utf8") : "";
        return readsChangedPath(source, file, knownPaths, changed, scripts);
      } catch { return false; }
    }));
    if ([...byPath.values()].includes(ValidationChange.Test)) {
      for (const file of namesInTree.filter(file => GENERIC_GUARD.test(file))) files.add(file);
    }
    let resolve;
    return [...files].sort().flatMap(file => {
      if (!isCollectedTestFile(file) || !SAFE_PATH.test(file) || isE2ePath(file)) return [];
      const command = file.endsWith(".py") ? "uv run pytest"
        : NODE_PLUGIN_TEST.test(file) ? "node --test" : null;
      if (command) return [{ name: file, command: `${command} ./${file}` }];
      try {
        resolve ??= testLaneResolver(worktree, head, sessionBinding(worktree));
        const lane = resolve(file, ValidationChange.Test);
        if (lane) return [lane];
      } catch { /* Keep conventional Node specs available without a provider recipe. */ }
      return /\.test\.[cm]js$/.test(file) ? [{ name: file, command: `node --test ./${file}` }] : [];
    });
  } catch {
    // The repository's ordinary validation lanes still run if discovery is unavailable.
    return [];
  }
}
