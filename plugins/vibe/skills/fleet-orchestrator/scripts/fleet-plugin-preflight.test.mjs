import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { shippedFiles } from "../../../shared/ship-plugins.mjs";
import { stagedPluginProblems } from "./fleet-plugin-preflight.mjs";

function manifest(root, folder, name, version) {
  const dir = path.join(root, "plugins", folder, ".codex-plugin");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "plugin.json"), JSON.stringify({ name, version }));
}

// Each `new URL("<literal>", import.meta.url)` file a shipped script loads by path, relative to that script.
function pathLoadedFiles(shipped) {
  const root = fileURLToPath(new URL("../../..", import.meta.url));
  const loaded = [];
  for (const file of shipped.filter((name) => name.endsWith(".mjs"))) {
    const absolute = path.join(root, file.slice("plugins/vibe/".length));
    for (const [, spec] of readFileSync(absolute, "utf8").matchAll(/\bnew URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)/g)) {
      const target = path.resolve(path.dirname(absolute), spec);
      if (target.startsWith(root) && existsSync(target) && statSync(target).isFile()) loaded.push(`plugins/vibe/${path.relative(root, target)}`);
    }
  }
  return loaded;
}

test("the remote frozen and exact-tree shipments hold every script their shipped files load by path", () => {
  const frozen = shippedFiles(["skills/handoff/scripts/frozen-render-gate.mjs"]);
  for (const file of ["plugins/vibe/skills/vibe/scripts/run-bounded.mjs", "plugins/vibe/skills/vibe/scripts/setup-ctl.mjs",
    "plugins/vibe/skills/fleet-orchestrator/scripts/slot-lock.sh"]) assert.ok(frozen.includes(file), file);
  const exact = shippedFiles(["skills/fleet-orchestrator/scripts/exact-tree-check.mjs"]);
  assert.ok(exact.includes("plugins/vibe/skills/vibe/scripts/dist/main-sync.mjs"));
  for (const shipped of [frozen, exact]) {
    const missing = pathLoadedFiles(shipped).filter((file) => !shipped.includes(file));
    assert.deepEqual(missing, []);
  }
});

test("frozen render shipment carries vibe alone and names an older target version", (t) => {
  const shipped = shippedFiles(["skills/handoff/scripts/frozen-render.mjs"]);
  assert.ok(shipped.includes("plugins/vibe/skills/handoff/scripts/frozen-render.mjs"));
  assert.ok(shipped.includes("plugins/vibe/.codex-plugin/plugin.json"));
  assert.ok(shipped.some((file) => file.startsWith("plugins/vibe/lib/")), "frozen-render's lib dependencies are staged");
  assert.deepEqual(shipped.filter((file) => !file.startsWith("plugins/vibe/")), []);

  const layout = mkdtempSync(path.join(tmpdir(), "frozen-render-layout-"));
  t.after(() => rmSync(layout, { recursive: true, force: true }));
  manifest(layout, "vibe", "vibe-generic", "1.1.89");
  assert.deepEqual(stagedPluginProblems(layout, "1.1.90"),
    ["vibe plugin installed version 1.1.89 is older than required version 1.1.90"]);
  manifest(layout, "vibe", "vibe-generic", "1.1.90");
  assert.deepEqual(stagedPluginProblems(layout, "1.1.90"), []);
});
