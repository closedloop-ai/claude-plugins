import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { processGone } from "./process-gone-test-support.mjs";

test("a killed process counts as gone once its parent lets it be reaped, and a running one never does", async (t) => {
  // The shell becomes `sleep`, which never reaps the child it started, so the killed child stays a zombie until it ends.
  const parent = spawn("sh", ["-c", "sleep 60 & echo $!; exec sleep 1"], { stdio: ["ignore", "pipe", "ignore"] });
  const [line] = await once(parent.stdout, "data");
  const pid = Number(String(line).trim());
  t.after(() => { parent.kill("SIGKILL"); try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } });
  assert.equal(await processGone(pid, 100), false, "a live process is not gone");
  process.kill(pid, "SIGKILL");
  assert.doesNotThrow(() => process.kill(pid, 0), "right after the kill it still answers");
  assert.equal(await processGone(pid), true);
});
