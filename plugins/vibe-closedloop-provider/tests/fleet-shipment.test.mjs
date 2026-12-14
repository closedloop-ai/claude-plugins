import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { shippedFiles } from "../../vibe/shared/ship-plugins.mjs";

test("fleet shipment includes the generated provider contract and exact-tree inventory bundle", () => {
  const built = fileURLToPath(new URL("../../vibe-closedloop", import.meta.url));
  assert.ok(shippedFiles(["skills/handoff/scripts/frozen-render-gate.mjs"], built).includes("plugins/vibe/provider/provider.json"),
    "the shipped provider binding resolves its own contract on the heavy host");
  assert.ok(shippedFiles(["skills/handoff/scripts/handoff-inventory.mjs"], built)
    .includes("plugins/vibe/skills/vibe/scripts/dist/main-sync.mjs"), "the inventory ships its bundle without treating embedded source as imports");
});
