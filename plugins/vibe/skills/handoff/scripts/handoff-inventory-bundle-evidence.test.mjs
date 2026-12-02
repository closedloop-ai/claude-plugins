import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { git, makeCheckout, makeHome, runNode, seedAlignedDecisionTable, SYMPHONY_PATH_POLICY } from "../../vibe/scripts/test-fixtures.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INVENTORY = path.join(HERE, "handoff-inventory.mjs");
const SESSIONS = path.join(HERE, "..", "..", "vibe", "scripts", "vibe-sessions.mjs");

test("the pull-request inventory refuses changed bundle inputs with no passing build-and-dist record", (t) => {
  const { root, home, cleanup } = makeHome("handoff-inventory-bundle-evidence-");
  t.after(cleanup);
  const input = "plugins/vibe/lib/vibe/scripts/first-line.mjs";
  const checkout = path.join(home, "repo");
  makeCheckout({ root, home, checkout, files: {
    "vibe-handoff-paths.json": SYMPHONY_PATH_POLICY,
    "tools/vibe-workers/build.mjs": "export const build = true;\n",
    "tools/vibe-workers/src/main-sync.ts": `export { firstLine } from "../../../${input}";\n`,
    [input]: "export const firstLine = (text) => text.split('\\n', 1)[0];\n",
  } });
  const created = runNode(SESSIONS, ["new", "--repo", checkout, "--slug", "bundle", "--summary", "bundle", "--mode", "seeded",
    "--operator-id", "user-operator", "--operator-email", "operator@example.com"], home);
  assert.equal(created.status, 0, created.stderr);
  const worktree = created.json.session.worktree;
  seedAlignedDecisionTable(worktree);
  writeFileSync(path.join(worktree, input), "export const firstLine = (text) => text.trim();\n");
  git(worktree, ["commit", "-qam", "bundle input"], home);
  const commit = git(worktree, ["rev-parse", "HEAD"], home).trim();
  const file = (name, text) => {
    const target = path.join(root, "evidence", name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
    return target;
  };
  const result = runNode(INVENTORY, ["--worktree", worktree, "--phase", "pull-request", "--body", file("body.md", "## Summary\n"),
    "--prs-json", file("prs.json", "[]"), "--runs", file("runs.json", "{}"), "--commit", commit], home);
  assert.equal(result.status, 1);
  assert.equal(result.json.blocking?.prEvidence, false, JSON.stringify(result.json));
  assert.deepEqual(result.json.prEvidenceProblems.filter((problem) => problem.startsWith("vibe-workers bundle inputs changed")),
    [`vibe-workers bundle inputs changed (${input}): run the repository workflow job that runs npm run build and verifies committed dist, and record a passing result at the tested source.`]);
});
