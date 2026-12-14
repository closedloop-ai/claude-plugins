import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { sourceIdentity } from "../../../lib/vibe/scripts/tested-head.mjs";
import { git } from "./test-fixtures.mjs";
import { witnessedLaneRun } from "./lane-run-witness.mjs";
import { witnessProblem } from "./lane-witness-check.mjs";

test("ISS-15803 witness executes the exact changed specs through the CI step", t => {
  const root = mkdtempSync(path.join(os.tmpdir(), "targeted-witness-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ["init", "--quiet", "--initial-branch=main"], root);
  git(root, ["commit", "--quiet", "--allow-empty", "-m", "fixture"], root);
  const program = path.join(root, "pnpm");
  writeFileSync(program, "#!/bin/sh\nprintf '%s|%s\\n' \"$E2E_SMOKE_TAG\" \"$E2E_CHANGED_SPECS\"\n", { mode: 0o700 });
  const command = `E2E_SMOKE_TAG='@smoke' E2E_CHANGED_SPECS='' pnpm test:e2e`;
  const previous = process.env.PATH;
  process.env.PATH = root + path.delimiter + previous;
  t.after(() => { process.env.PATH = previous; });
  const source = sourceIdentity(root);
  const specs = ["e2e/project.spec.ts", "e2e/task.spec.ts"];
  const run = witnessedLaneRun({ worktree: root, command, "targeted-specs": JSON.stringify(specs) }, source);
  assert.equal(run.status, 0);
  const witness = JSON.parse(readFileSync(run.recorded.witness.path, "utf8"));
  assert.equal(witness.command, command);
  assert.equal(readFileSync(witness.log.path, "utf8"), "@smoke|e2e/project.spec.ts e2e/task.spec.ts\n");
  const record = { head: source.head, source, result: "pass", command, ...run.recorded,
    targeted: { specs } };
  assert.equal(witnessProblem(record), null);
  assert.match(witnessProblem({ ...record, targeted: { specs: specs.slice(1) } }), /targeted specs/);
  assert.match(witnessProblem({ ...record, targeted: undefined }), /targeted specs/);
  delete witness.targetedSpecs;
  const body = JSON.stringify(witness);
  writeFileSync(run.recorded.witness.path, body);
  const smokeOnly = { ...record, witness: { ...record.witness, sha256: createHash("sha256").update(body).digest("hex"),
    bytes: Buffer.byteLength(body) } };
  assert.match(witnessProblem(smokeOnly), /targeted specs/);
});
