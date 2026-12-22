import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const worker = "tools/vibe-workers";
const test = "src/main-sync-input-boundary.test.ts";
const capture = worker + "/src/main-sync.ts";
const messages = worker + "/src/main-sync-input-files.ts";
const built = "plugins/vibe/skills/vibe/scripts/dist/main-sync.mjs";

function run(file, args, cwd = ".") {
  const result = spawnSync(file, args, { cwd, encoding: "utf8", timeout: 180_000, maxBuffer: 8 * 1024 * 1024 });
  if (result.error) throw result.error;
  return { code: result.status, output: result.stdout + result.stderr };
}

function requireSuccess(result) {
  if (result.code !== 0) throw new Error(result.output);
}

requireSuccess(run("npm", ["ci", "--no-audit", "--no-fund"], worker));
for (const proof of [
  { path: capture, selector: "ISS-16249 AC-2 refuses a producer that appears during capture",
    edit: source => source.replace("  verifyInputReadiness(value.place.root, value.place.dir, inputs);\n", ""),
    failure: /expected \+?0 to be 1/ },
  { path: messages, selector: "ISS-16249 AC-4 tells validation to capture again",
    edit: source => source.replaceAll(". Capture inputs again with main-sync-inputs", ""),
    failure: /to throw.*Capture inputs again|Expected:.*Capture inputs again/s },
]) {
  const before = readFileSync(proof.path, "utf8");
  const changed = proof.edit(before);
  if (changed === before) throw new Error("Revert did not modify " + proof.path);
  try {
    writeFileSync(proof.path, changed);
    requireSuccess(run("npm", ["run", "build"], worker));
    const result = run(process.execPath, ["node_modules/vitest/vitest.mjs", "run", test, "-t", proof.selector], worker);
    console.log(result.output);
    if (result.code !== 1 || !result.output.includes(proof.selector) || !proof.failure.test(result.output)) {
      throw new Error("Expected assertion failure missing for " + proof.selector);
    }
    console.log("REVERT_FAILED_AS_EXPECTED " + proof.selector);
  } finally {
    writeFileSync(proof.path, before);
    requireSuccess(run("git", ["restore", "--worktree", "--", built]));
  }
}
requireSuccess(run("git", ["diff", "--exit-code"]));
