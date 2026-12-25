// The smallest admitted lane: the real check, then wait for the other lane so that neither slot is released early.
import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { hasAdmittedFleetSlot } from "../../plugins/vibe/lib/vibe/scripts/owned-state.mjs";

const [mine, peer] = process.argv.slice(2);
if (!hasAdmittedFleetSlot(process.cwd(), "medium")) console.error("FLEET_LANE_UNADMITTED");
writeFileSync(mine, "");
for (const deadline = Date.now() + 8000; !existsSync(peer);) {
  if (Date.now() >= deadline) throw Error("the other lane did not reach its check");
  await sleep(5);
}
