import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { startCodex } from "./cloud-worker.mjs";

const thread = "01234567-89ab-cdef-0123-456789abcdef";
const request = { codexEnvironment: `${thread}~asenvcfg_fixture`, model: "test-model", maxWallMs: 123_000 };
const help = () => ({ status: 0, stdout: "      --cloud     Run in Cloud" });

test("records a started turn and awaits a successful completion plus the final file", async t => {
  const cwd = mkdtempSync(path.join(tmpdir(), "codex-cloud-exec-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const receipts = [];
  const result = await startCodex(request, "report the pinned commit", { cwd, run: help, recordDispatch: receipt => receipts.push(receipt),
    async stream(args, options) {
      assert.equal(options.timeout, request.maxWallMs);
      assert.deepEqual(args.slice(0, 5), ["exec", "--cloud", "--env", request.codexEnvironment, "--json"]);
      assert.deepEqual(receipts, []);
      options.onLine(JSON.stringify({ type: "thread.started", thread_id: thread }));
      assert.deepEqual(receipts, []);
      options.onLine('{"type":"turn.started"}');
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
  }), /did not start a turn/);
  const failed = await startCodex(request, "brief", { cwd, run: help, async stream(_, options) {
    options.onLine(JSON.stringify({ type: "thread.started", thread_id: thread }));
    options.onLine('{"type":"turn.completed"}');
    return { status: 1 };
  } });
  assert.equal(failed.status, "failed");
  const missingCompletion = await startCodex(request, "brief", { cwd, run: help, async stream(_, options) {
    options.onLine(JSON.stringify({ type: "thread.started", thread_id: thread }));
    options.onLine('{"type":"turn.started"}');
    return { status: 0 };
  } });
  assert.equal(missingCompletion.status, "failed");
});

test("the spawned CLI sees EOF and an allocated thread without a turn is never reported as started", async t => {
  const cwd = mkdtempSync(path.join(tmpdir(), "codex-cloud-exec-"));
  const originalPath = process.env.PATH;
  t.after(() => {
    process.env.PATH = originalPath;
    rmSync(cwd, { recursive: true, force: true });
  });
  writeFileSync(path.join(cwd, "codex"), `#!/bin/sh
if [ "$2" = --help ]; then
  printf '      --cloud     Run in Cloud\\n'
  exit 0
fi
printf '%s\\n' '{"type":"thread.started","thread_id":"${thread}"}'
for prompt do :; done
if IFS= read -r unexpected; then
  printf '%s\\n' 'Expected EOF on stdin' >&2
  exit 1
fi
if [ "$prompt" != hang-before-turn ]; then
  printf '%s\\n' '{"type":"turn.started"}'
fi
case "$prompt" in
  hang-*)
    printf '%s\\n' 'Reading additional input from stdin. Close stdin to start the turn.' >&2
    exec sleep 30
    ;;
esac
printf '%s\\n' '{"type":"turn.completed"}'
`, { mode: 0o700 });
  process.env.PATH = cwd + path.delimiter + originalPath;
  const receipts = [];
  const dispatch = { cwd, recordDispatch: receipt => receipts.push(receipt) };

  const completed = await startCodex({ ...request, maxWallMs: 2_000 }, "wait for EOF", dispatch);
  assert.equal(completed.status, "completed");
  assert.deepEqual(receipts.map(receipt => receipt.taskId), [thread]);

  receipts.length = 0;
  const bounded = { ...request, maxWallMs: 500 };
  await assert.rejects(startCodex(bounded, "hang-before-turn", dispatch), /did not start a turn: dispatch timed out at its 500 ms deadline before a turn started/);
  assert.deepEqual(receipts, []);

  const timedOut = await startCodex(bounded, "hang-after-turn", dispatch);
  assert.deepEqual(receipts.map(receipt => receipt.taskId), [thread]);
  assert.equal(timedOut.status, "failed");
  assert.equal(timedOut.completionConfirmed, false);
  assert.match(timedOut.failureDetail, /dispatch timed out at its 500 ms deadline after a turn started/);
});
