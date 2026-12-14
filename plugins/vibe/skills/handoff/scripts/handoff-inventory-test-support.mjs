import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeCheckout, makeHome, runNode, seedAlignedDecisionTable, SYMPHONY_PATH_POLICY } from "../../vibe/scripts/test-fixtures.mjs";

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const INVENTORY = path.join(HERE, "handoff-inventory.mjs");
export const SESSIONS = path.join(HERE, "..", "..", "vibe", "scripts", "vibe-sessions.mjs");
export const RETIRED = path.join(HERE, "..", "..", "vibe", "scripts", "retired-tests.mjs");
export const ALLOWLIST = "scripts/lint/source-gate-allowlist.json";
export const FOCUS_RING = { rule: "no-hand-rolled-focus-ring", file: "packages/app/a.tsx", fingerprint: "packages/app/a.tsx", count: 1, reason: "seeded" };
export const HEX = { rule: "no-hex-color-in-jsx-styling", file: "apps/app/b.tsx", fingerprint: "apps/app/b.tsx", count: 3, reason: "seeded" };
export const allowlist = (entries) =>
  `${JSON.stringify({ registeredRules: ["no-hand-rolled-focus-ring", "no-hex-color-in-jsx-styling"], entries }, null, 2)}\n`;

export function setup(t, slug, extraFiles = {}, { repoName = "symphony-alpha", remoteUrl, declared = true } = {}) {
  const fixture = makeHome("handoff-inventory-");
  t.after(fixture.cleanup);
  const checkout = path.join(fixture.home, "Documents", "Closedloop.ai - Active Work", repoName);
  const { origin } = makeCheckout({
    root: fixture.root,
    home: fixture.home,
    checkout,
    files: {
      ".closedloop-ai/vibe-recipes.json": JSON.stringify({ schema: 1, provider: "vibe-closedloop-provider" }),
      "scripts/loops-setup.sh": "echo old\n",
      ".github/workflows/ci.yml": "on: push\n",
      "apps/app/page.tsx": "export const page = 1;\n",
      "apps/web/content/docs/concepts/bulk-actions.mdx": "Bulk actions.\n",
      "apps/web/content/docs/api-reference/projects/listProjects.mdx": "generated\n",
      "apps/web/content/docs/meta.json": "{\"pages\":[]}\n",
      "docs/runbooks/bulk-actions.md": "Runbook.\n",
      [ALLOWLIST]: allowlist([FOCUS_RING, HEX]),
      ...(declared ? { "vibe-handoff-paths.json": SYMPHONY_PATH_POLICY } : {}),
      ...extraFiles,
    },
    ...(remoteUrl ? { remoteUrl } : {}),
  });
  const created = runNode(
    SESSIONS,
    ["new", "--repo", checkout, "--slug", slug, "--summary", slug, "--mode", "seeded", "--operator-id", "user-operator", "--operator-email", "operator@example.com"],
    fixture.home
  );
  assert.equal(created.status, 0, created.stderr);
  seedAlignedDecisionTable(created.json.session.worktree);
  return { ...fixture, checkout, origin, worktree: created.json.session.worktree };
}

export const PATH_POLICY = "vibe-handoff-paths.json";
export const CLAUDE_PLUGIN_POLICY = readFileSync(path.resolve(HERE, "../../../../..", PATH_POLICY), "utf8");
