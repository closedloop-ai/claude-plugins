// @vibe-test-reads plugins/vibe/{lib,skills,hooks}/**/*.{mjs,mts,ts,sh}
// @vibe-test-reads tools/vibe-workers/src/
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { defaultBranchName } from "./fetched-default.mjs";

const repo = fileURLToPath(new URL("../../../../../", import.meta.url));

function* deliverySources(folder) {
  for (const entry of readdirSync(path.join(repo, folder), { withFileTypes: true })) {
    const file = path.join(folder, entry.name);
    if (entry.isDirectory() && !["dist", "fixtures", "node_modules", "tests"].includes(entry.name)) yield* deliverySources(file);
    if (entry.isFile() && /\.(?:mjs|mts|ts|sh)$/.test(entry.name) && !/(?:\.test\.|(?:^|-)test-(?:support|fixtures?)\.|-fixture\.)/.test(entry.name)) yield file;
  }
}

test("generic delivery source delegates default branch resolution to fetched-default", () => {
  const exclusions = new Set([
    "plugins/vibe/lib/vibe/scripts/fetched-default.mjs",
    "plugins/vibe/lib/vibe/scripts/markdown-blocks.mjs", // Generated Markdown grammar, not delivery logic.
    "plugins/vibe/skills/vibe-seed-refresh/scripts/seed-walk-guard.mjs",
  ]);
  const nonBranchUses = new Map([
    ["tools/vibe-workers/src/main-sync-main-comparison.ts", /MainComparison\["main"\]/],
    ["plugins/vibe/skills/handoff/scripts/frozen-build-output.mjs", /named\("main"\)/],
    ["plugins/vibe/lib/vibe/scripts/cloud-validation-prerequisites.mjs", /\["main", "types", "module", "exports", "bin"\]/],
  ]);
  // Existing remote-SHA verification in handoff inventory is tracked separately from fallback selection.
  const strictComparison = "plugins/vibe/skills/handoff/scripts/handoff-inventory.mjs";
  const existingRemoteProof = new Set([
    'const lines = git(["ls-remote", "--symref", "origin", chosen ? `refs/heads/${chosen}` : "HEAD"], 15_000).split("\\n");',
  ]);
  const violations = [];
  for (const root of ["plugins/vibe/lib", "plugins/vibe/skills", "plugins/vibe/hooks", "tools/vibe-workers/src"]) {
    for (const file of deliverySources(root)) {
      if (exclusions.has(file)) continue;
      const lines = readFileSync(path.join(repo, file), "utf8").split("\n");
      for (const [index, line] of lines.entries()) {
        if (/^\s*(?:#|\/\/|\/\*|\*)/.test(line) || (file === strictComparison && existingRemoteProof.has(line.trim()))) continue;
        const source = line.replace(nonBranchUses.get(file) ?? /$^/, "");
        if (/(?:["'`]main["'`]|["'`](?:refs\/heads\/|(?:refs\/remotes\/)?origin\/)(?:main|HEAD)\b|["'`]vibe\.baseRef["'`]|\bdefaultBranchRef\b|--symref\b)/.test(source)) {
          violations.push(`${file}:${index + 1}`);
        }
      }
    }
  }
  assert.deepEqual(violations, [], "Resolve the repository default through fetched-default.mjs.");
});

test("the shared resolver alone supplies the historical fallback", () => {
  assert.equal(defaultBranchName(() => ""), "main");
});
