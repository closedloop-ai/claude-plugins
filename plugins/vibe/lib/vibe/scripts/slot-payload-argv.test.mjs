import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { slotPayloadCommand } from "./slot-payload-argv.mjs";

const BUILD = ["env", "SEED=", "e2e/run-containerized.sh", "--", "--grep", "a b"];
const HEAVY = ["node", "/scripts/heavy-payload.mjs"];
const guarded = (argv) => ["sh", "-c", "expected=$1; shift; exec \"$@\"", "fleet-verify-head", "a".repeat(40), "bash", "/scripts/slot-lock.sh", "--run-payload", ...argv];

test("a slot's payload is read through every wrapper the fleet puts in front of it", (t) => {
  const folder = mkdtempSync(path.join(tmpdir(), "slot payload "));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const spaced = path.join(folder, "run-containerized.sh");
  writeFileSync(spaced, "");
  const witness = Buffer.from("pnpm turbo build").toString("base64url");
  for (const [label, argv, expected] of [
    ["no wrapper", BUILD, BUILD],
    ["head check", guarded(BUILD), BUILD],
    ["display harness", guarded([...HEAVY, ...BUILD]), BUILD],
    ["medium tier", [...HEAVY, "--medium", ...BUILD], BUILD],
    ["measurement", [...HEAVY, "--measurement", "{}", ...BUILD], BUILD],
    ["one command string", [...HEAVY, "docker compose build api"], ["bash", "-c", "docker compose build api"]],
    ["one plain word", [...HEAVY, "e2e/run-containerized.sh"], ["e2e/run-containerized.sh"]],
    ["one script whose path has a space", [...HEAVY, spaced], [spaced]],
    ["capture", guarded(["node", "/scripts/capture-command.mjs", "timing.json", "", ...HEAVY, ...BUILD]), BUILD],
    ["installed remote script", ["sh", "-c", 'exec node "$remote_root/$0" "$@"', "skills/a.mjs", "run"], ["node", "skills/a.mjs", "run"]],
    ["lane witness", ["node", "/scripts/lane-run-witness.mjs", "slot-run", "head", "tree", "nonce", witness], ["sh", "-c", "pnpm turbo build"]],
    ["an unrelated shell", ["sh", "-c", "docker compose build", "name", "x"], ["sh", "-c", "docker compose build", "name", "x"]],
    ["a wrapper with nothing in it", HEAVY, HEAVY],
  ]) assert.deepEqual(slotPayloadCommand(argv), expected, label);
});
