import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { startCodex } from "./cloud-worker.mjs";

const thread = "01234567-89ab-cdef-0123-456789abcdef";
const request = { codexEnvironment: `${thread}~asenvcfg_fixture`, model: "test-model", maxWallMs: 123_000 };
const help = () => ({ status: 0, stdout: "      --cloud     Run in Cloud" });

test("starts only after a thread event and awaits a successful completion plus the final file", async t => {
  const cwd = mkdtempSync(path.join(tmpdir(), "codex-cloud-exec-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const receipts = [];
  const result = await startCodex(request, "report the pinned commit", { cwd, run: help, recordDispatch: receipt => receipts.push(receipt),
    async stream(args, options) {
      assert.equal(options.timeout, request.maxWallMs);
      assert.deepEqual(args.slice(0, 5), ["exec", "--cloud", "--env", request.codexEnvironment, "--json"]);
      assert.deepEqual(receipts, []);
      options.onLine(JSON.stringify({ type: "thread.started", thread_id: thread }));
      assert.equal(receipts[0].taskId, thread);
      assert.equal(receipts[0].status, "running");
      options.onLine('{"type":"turn.completed"}');
      writeFileSync(args[6], '{"commit":"fixture","lanes":[{"exitCode":0}]}');
      return { status: 0 };
    },
  });
  assert.equal(result.status, "completed");
  assert.equal(result.completionConfirmed, true);
  assert.match(result.finalMessage, /"exitCode":0/);
});

test("missing cloud surface names the version and neither dispatches nor reports a start", async t => {
  const cwd = mkdtempSync(path.join(tmpdir(), "codex-cloud-exec-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  await assert.rejects(startCodex(request, "brief", { cwd, run: (_, args) => ({
    status: 0, stdout: args.includes("--version") ? "codex-cli 0.174.0" : "Usage: codex exec",
  }), stream: () => assert.fail("unexpected cloud dispatch"), recordDispatch: () => assert.fail("unexpected receipt") }), /codex-cli 0\.174\.0 does not expose/);
  await assert.rejects(startCodex(request, "brief", { cwd, run: help,
    async stream() { return { status: 0 }; }, recordDispatch: () => assert.fail("unexpected receipt"),
  }), /did not start a thread/);
  const failed = await startCodex(request, "brief", { cwd, run: help, async stream(_, options) {
    options.onLine(JSON.stringify({ type: "thread.started", thread_id: thread }));
    options.onLine('{"type":"turn.completed"}');
    return { status: 1 };
  } });
  assert.equal(failed.status, "failed");
  const missingCompletion = await startCodex(request, "brief", { cwd, run: help, async stream(_, options) {
    options.onLine(JSON.stringify({ type: "thread.started", thread_id: thread }));
    return { status: 0 };
  } });
  assert.equal(missingCompletion.status, "failed");
});
