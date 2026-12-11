import { execFileSync } from "node:child_process";
import path from "node:path";
import { capturedJson } from "../../vibe/scripts/captured-json.mjs";
import { providerDataOr, sessionBinding } from "../../vibe/scripts/provider.mjs";
import { validationDiff, ValidationChange } from "../../vibe/scripts/validation-diff.mjs";
import { isE2ePath, TEST_SPEC_PATTERN } from "../../../skills/vibe/scripts/test-files.mjs";

const SAFE_PATH = /^(?:[\w.][\w.-]*\/)*[\w.][\w.-]*$/;
const GENERIC_TEST = /^(?:vitest run(?: --config [\w./-]+)?|node --test)$/;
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

/** One CI-native command per changed file. Fall back to the repository lanes when any owner is unknown. */
export function changedTestLanes(worktree, base, head = null, binding = sessionBinding(worktree)) {
  if (!base) return null;
  const git = (...args) => execFileSync("git", ["-C", worktree, ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 4 * 1024 * 1024, timeout: 30_000 });
  const manifest = directory => {
    try { return capturedJson(git("show", `${head ?? "HEAD"}:${directory === "." ? "" : directory + "/"}package.json`)); }
    catch { return null; }
  };
  try {
    const { byPath, onlyTests } = validationDiff(worktree, base, head);
    if (!onlyTests) return null;
    const routes = providerDataOr(binding, "recipes", "changedTests", []);
    const lanes = [];
    for (const [file, kind] of byPath) {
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
      } else if (kind === ValidationChange.Test && TEST_SPEC_PATTERN.test(file) && GENERIC_TEST.test(owner.scripts?.[script] ?? "")) {
        argv = [...prefix, "run", script, localFile];
      } else {
        return null;
      }
      // These existing CI selectors are set by shard and affected-suite jobs.
      // The positional file is the scope when replaying one of those jobs here.
      const unsharded = ["VITEST_SHARD=", "NODE_TEST_SHARD=", "AFFECTED_SCRIPT_SUITES="];
      lanes.push({ name: file, command: [...unsharded, ...argv].map(quoteLaneArgument).join(" ") });
    }
    return lanes.sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return null;
  }
}
