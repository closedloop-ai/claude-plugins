import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { fleetSlotFor } from "../../../plugins/vibe/lib/vibe/scripts/fleet-slot-classifier.mjs";
import { trackedInputs } from "./main-sync-checks.js";
import { prismaInputFixture } from "./main-sync-input-test-fixtures.js";
import { syncFixture } from "./main-sync-test-fixtures.js";
import { bundleDirectory, PROVIDER_BINDING } from "./test-fixtures.js";

const slot = fileURLToPath(new URL("../../../plugins/vibe/skills/fleet-orchestrator/scripts/slot-lock.sh", import.meta.url));
const provider = new URL("../../../plugins/vibe/lib/vibe/scripts/provider.mjs", import.meta.url).href;
const ownership = new URL("../../../plugins/vibe/lib/vibe/scripts/owned-state.mjs", import.meta.url).href;
const execute = promisify(execFile);

// The first capture must finish and clean its cold checkout while the second still holds its own.
const runner = `
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useLeadBinding } from ${JSON.stringify(provider)};
import { hasAdmittedFleetSlot } from ${JSON.stringify(ownership)};
import { pristineInputReport } from ${JSON.stringify(join(bundleDirectory, "main-sync.mjs"))};
const [input, binding, base, pr] = process.argv.slice(1);
useLeadBinding(JSON.parse(binding));
if (!hasAdmittedFleetSlot(process.cwd(), "medium")) throw Error("Capture did not receive a verified medium slot");
const other = join(base, pr === "first" ? "second" : "first");
const pause = new Int32Array(new SharedArrayBuffer(4));
function until(ready) {
  const deadline = Date.now() + 8000;
  while (!ready()) {
    if (Date.now() >= deadline) throw Error("Captures did not overlap through owned cleanup");
    Atomics.wait(pause, 0, 0, 10);
  }
}
const report = pristineInputReport(process.cwd(), JSON.parse(input), (cold, argv) => {
  if (argv[0] === "bash") {
    writeFileSync(join(base, pr), cold);
    until(() => existsSync(other));
    if (pr === "second") until(() => !existsSync(readFileSync(other, "utf8")));
    if (!existsSync(cold)) throw Error("The other capture removed this checkout");
  }
  execFileSync(argv[0], argv.slice(1), { cwd: cold });
});
console.log(JSON.stringify(report));
`;

it("overlaps two medium pristine captures without sharing or removing each other's worktrees", async () => {
  const value = syncFixture();
  try {
    prismaInputFixture(value);
    const commits = [value.git(["rev-parse", "HEAD"])];
    value.git(["commit", "--allow-empty", "-m", "Second fixture PR"]);
    commits.push(value.git(["rev-parse", "HEAD"]));
    const roots = commits.map((commit, index) => {
      const dir = join(value.base, "proof-" + index);
      value.git(["worktree", "add", "--detach", dir, commit]);
      return dir;
    });
    const results = await Promise.allSettled(roots.map((cwd, index) => execute("bash", [
      slot, "--slots", "2", "--wait-seconds", "0", fleetSlotFor({ pristineInputs: true }),
      "fixture-pr-" + index, process.execPath, "--input-type=module", "-e", runner,
      JSON.stringify({ source: trackedInputs(cwd), producers: ["shared-prisma"] }), JSON.stringify(PROVIDER_BINDING),
      value.base, index === 0 ? "first" : "second",
    ], { cwd, timeout: 18_000, env: { ...process.env, PATH: `${value.bin}:${process.env.PATH}`,
      SLOT_LOCK_DIR: join(value.base, "slot-locks") } })));
    const reports = results.map(result => {
      if (result.status === "rejected") throw result.reason;
      return JSON.parse(result.value.stdout);
    });
    const coldPaths = ["first", "second"].map(name => readFileSync(join(value.base, name), "utf8"));
    expect(coldPaths[0]).not.toBe(coldPaths[1]);
    expect(coldPaths.map(existsSync)).toEqual([false, false]);
    expect(roots.map(existsSync)).toEqual([true, true]);
    expect(reports.map(report => report.source.headSha)).toEqual(commits);
    for (const report of reports) expect(report.timing).toEqual({ worktree: expect.any(Number), bootstrap: expect.any(Number),
      producers: [{ id: "shared-prisma", seconds: expect.any(Number) }] });
  } finally { value.cleanup(); }
}, 25_000);
