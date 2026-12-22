import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { cloudWriterFailureDetail, fleetCloudWriter } from "./fleet-cloud-writer.mjs";
import { fixture as fleetFixture } from "./fleet-test-support.mjs";
import { CODE_ONLY, fixture } from "./writer-placement-test-fixture.mjs";
import { bindProviderInProcess } from "../../vibe/scripts/test-fixtures.mjs";

bindProviderInProcess(after);

test("cloud launch retains refusal details from structured stdout or plain stderr", () => {
  assert.equal(cloudWriterFailureDetail({ stdout: '{"ok":false,"error":"Worktree already exists"}', stderr: "" }), "Worktree already exists");
  assert.equal(cloudWriterFailureDetail({ stdout: "", stderr: "starting\nprovider refused\n" }), "provider refused");
});

for (const provider of ["codex", "claude"]) {
  test(`one cloud writer command converts the same brief and board row for ${provider}`, async t => {
    const { dir, run } = fixture(t);
    const worktree = path.join(dir, "checkout");
    mkdirSync(worktree);
    const prompt = path.join(dir, "brief.md");
    const cloud = { reservedVersion: "1.2.3", codexEnvironment: "fixture", evidence: { validationCommands: ["npm test"] } };
    writeFileSync(prompt, `$vibe ISS-1\nImplement parser coverage.\nRulings and ledger searched: fabricated counts\nPlacement: ${JSON.stringify(CODE_ONLY)}\nCloud request: ${JSON.stringify(cloud)}\n`);
    writeFileSync(path.join(dir, "experiments.md"), "");
    const bothSources = provider === "claude";
    if (bothSources) writeFileSync(path.join(dir, "rulings.md"), "");
    assert.equal(run("writer", "sample", "--tickets", "ISS-1", "--worktree", worktree).status, 0);
    const invokes = [];
    let boardAdmissions = 0;
    const driver = (relative, args) => {
      if (relative === "./board.mjs") {
        boardAdmissions += 1;
        const result = run(...args.slice(1));
        assert.equal(result.status, 0, result.stderr);
        return result.stdout;
      }
      invokes.push(args[0]);
      if (args[0] === "record-evidence") {
        assert.deepEqual(JSON.parse(readFileSync(args[4], "utf8")), cloud.evidence);
        return JSON.stringify({ evidenceSha256: "recorded-digest" });
      }
      assert.deepEqual(args.slice(0, 3), ["dispatch", "--start-only", "--request"]);
      const request = JSON.parse(readFileSync(args[3], "utf8"));
      assert.deepEqual(request.placement, CODE_ONLY);
      assert.equal(request.provider, provider);
      assert.equal(request.worktree, worktree);
      assert.equal(request.evidenceSha256, "recorded-digest");
      assert.match(request.fleetBrief, /Implement parser coverage/);
      assert.doesNotMatch(request.fleetBrief, /Cloud request|Placement|fabricated counts/);
      if (bothSources) assert.match(request.fleetBrief, /rulings completed: 0 matches; ledger completed: 0 matches/);
      else assert.match(request.fleetBrief, /Experiment dispatch unavailable: .*could not read rulings\.md/);
      return JSON.stringify({ provider, taskId: "task_fixture" });
    };
    const advisories = [];
    const command = () => fleetCloudWriter(dir, "turn", "sample", provider,
      ["--prompt-file", prompt, "--experiment", "retention"], { run: driver, advisory: row => advisories.push(row) });
    assert.deepEqual(await command(), { provider, taskId: "task_fixture" });
    assert.deepEqual(await command(), { provider, taskId: "task_fixture" });
    assert.deepEqual(invokes, ["record-evidence", "dispatch", "dispatch"]);
    assert.equal(boardAdmissions, 1);
    assert.equal(advisories.some(row => row.code === "EXPERIMENT_BRIEF"), !bothSources);
    assert.match(readFileSync(path.join(dir, "experiments.md"), "utf8"),
      bothSources ? /rulings=0, ledger=0/ : /rulings=unavailable, ledger=0/);
    const board = JSON.parse(readFileSync(path.join(dir, "board.json"), "utf8"));
    assert.deepEqual(Object.keys(board.writers), ["sample"]);
    assert.equal(board.writers.sample.where, "cloud");
  });
}

test("fleet.sh selects the cloud adapter from the same session turn syntax", t => {
  const f = fleetFixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const node = path.join(f.root, "bin", "node");
  writeFileSync(node, `#!/usr/bin/env bash
case "$1" in
  *fleet-cloud-writer.mjs) shift; printf '%s\\n' "$@";;
  *) exec ${JSON.stringify(process.execPath)} "$@";;
esac
`);
  chmodSync(node, 0o755);
  const result = f.run(["cloud", "session", "turn", "sample", "--runtime", "claude", "--prompt-file", f.prompt]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split("\n"), [f.orch, "turn", "sample", "claude", "--prompt-file", f.prompt]);
});
