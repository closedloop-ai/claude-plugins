import assert from "node:assert/strict";
import { unreapedGroup } from "../../../skills/vibe/scripts/process-gone-test-support.mjs";
import { exclusiveReservation, EXCLUSIVE_RESERVATION } from "./owned-state.mjs";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { BUSY_EXIT, defaultLockDir, readHolder, release, tryAcquire } from "./e2e-lock.mjs";
import { commitAt } from "./fixtures/e2e-lock-args.mjs";

// A machine-wide exclusive heavy reservation (slot-lock.sh --exclusive) and the heavy-wait answer slot-lock.sh asks for.
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "e2e-lock.mjs");
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "vibe-e2e-reservation-")));
after(() => rmSync(root, { recursive: true, force: true }));
const worktree = path.join(root, "worktree");
mkdirSync(worktree);
const SHA = commitAt(worktree);
process.chdir(worktree);
const owner = (pid, token) => ({ pid, token, cwd: root, command: "e2e", startedAt: "2026-12-11T00:00:00.000Z" });

test("a live exclusive heavy reservation keeps the stack free and lets only a run inside it start", () => {
  const slots = path.join(root, "exclusive-slots");
  mkdirSync(path.join(slots, "heavy-capture.fence"), { recursive: true });
  writeFileSync(path.join(slots, "heavy-capture.fence", "pid"), `${process.pid}\n`);
  const lockDir = path.join(root, "exclusive-stack");
  const marker = path.join(root, "exclusive-ran");
  const args = [SCRIPT, "run", "--head", SHA, "--wait-seconds", "0", "--lock-dir", lockDir,
    process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")`];
  const vars = Object.assign({}, process.env, { SLOT_LOCK_DIR: slots });
  delete vars.SLOT_LOCK_EXCLUSIVE_PID;
  const outside = spawnSync(process.execPath, args, { encoding: "utf8", env: vars });
  assert.equal(outside.status, BUSY_EXIT, outside.stderr);
  assert.equal(JSON.parse(outside.stdout).holder.exclusiveReservation, process.pid);
  assert.equal(existsSync(marker), false);
  assert.equal(readHolder(lockDir), null, "the waiter took no stack lock");
  const inside = spawnSync(process.execPath, args, { encoding: "utf8", env: Object.assign({}, vars, { SLOT_LOCK_EXCLUSIVE_PID: String(process.pid) }) });
  assert.equal(inside.status, 0, inside.stderr);
  assert.equal(readFileSync(marker, "utf8"), "ran");
});

test("an unreaped exclusive owner no longer reserves the stack", async (t) => {
  const zombie = await unreapedGroup();
  t.after(zombie.release);
  const slots = path.join(root, "unreaped-slots");
  const fence = path.join(slots, EXCLUSIVE_RESERVATION);
  mkdirSync(fence, { recursive: true });
  writeFileSync(path.join(fence, "pid"), String(zombie.pid));
  assert.equal(exclusiveReservation(slots, {}), null);
  assert.equal(existsSync(fence), true, "reading admission does not remove the fence");
});

test("heavy-wait reports a held e2e stack only when asked for the stack", () => {
  const home = path.join(root, "heavy-wait-home");
  const slots = path.join(root, "heavy-wait-slots");
  mkdirSync(slots, { recursive: true });
  const lockDir = defaultLockDir(home);
  assert.equal(tryAcquire(lockDir, { ...owner(process.pid, "stack-holder"), label: "stack-holder", worktree: path.join(root, "elsewhere") }).acquired, true);
  const vars = Object.assign({}, process.env, { HOME: home, SLOT_LOCK_DIR: slots });
  try {
    const stack = spawnSync(process.execPath, [SCRIPT, "heavy-wait", "--stack"], { encoding: "utf8", env: vars });
    assert.equal(stack.status, 0, stack.stderr);
    assert.equal(stack.stdout, "BUSY the e2e stack is held by stack-holder\n");
    const plain = spawnSync(process.execPath, [SCRIPT, "heavy-wait"], { encoding: "utf8", env: vars });
    assert.equal(plain.stdout, "FREE\n");
  } finally {
    release(lockDir, owner(process.pid, "stack-holder"));
  }
  assert.equal(spawnSync(process.execPath, [SCRIPT, "heavy-wait", "--stack"], { encoding: "utf8", env: vars }).stdout.startsWith("BUSY the e2e"), false);
});
