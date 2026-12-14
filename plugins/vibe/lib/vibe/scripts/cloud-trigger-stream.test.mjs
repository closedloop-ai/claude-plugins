import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createStreamDir, keepCreateStream } from "./cloud-trigger-stream.mjs";

function home(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "vibe-create-stream-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const read = (file) => JSON.parse(readFileSync(file, "utf8"));

test("ISS-14874 ROUTINE-4 a failed create's stream is kept privately with credential strings removed", (t) => {
  const root = home(t);
  const stdout = [
    '{"type":"system","subtype":"init"}',
    '{"type":"user","message":{"content":[{"type":"tool_result","content":"token ghp_abcDEF123456 and Bearer sk.live-123"}]}}',
    "",
  ].join("\n");
  const file = keepCreateStream({ home: root, intent: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed",
    result: { status: 1, stdout, stderr: "auth github_pat_11ABC failed" }, now: new Date("2026-11-30T23:18:33.191Z") });
  assert.equal(file, path.join(root, ".codex", "vibe", "cloud", "create-streams", "20261130T231833191Z-1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed.json"));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(read(file), {
    savedAt: "2026-11-30T23:18:33.191Z", action: "create", intent: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", exitStatus: 1, processError: null,
    stderr: "auth [redacted] failed", droppedLines: 0,
    lines: ['{"type":"system","subtype":"init"}', '{"type":"user","message":{"content":[{"type":"tool_result","content":"token [redacted] and [redacted]"}]}}'],
  });
});

test("ISS-14874 ROUTINE-4 a long stream keeps its last lines within the bound, and only the newest five streams stay", (t) => {
  const root = home(t);
  const line = (index) => JSON.stringify({ index, pad: "x".repeat(100 * 1024) });
  const file = keepCreateStream({ home: root, intent: "intent-a", result: { status: 1, stdout: [0, 1, 2, 3].map(line).join("\n") }, now: new Date("2026-11-30T00:00:00.000Z") });
  const saved = read(file);
  assert.deepEqual(saved.lines.map((entry) => JSON.parse(entry).index), [2, 3], "the tool call and its result end the stream, so the end is kept");
  assert.equal(saved.droppedLines, 2);
  for (let minute = 1; minute <= 6; minute += 1) {
    keepCreateStream({ home: root, intent: `intent-${minute}`, result: { status: 1, stdout: "{}" }, now: new Date(`2026-11-30T00:0${minute}:00.000Z`) });
  }
  writeFileSync(path.join(createStreamDir(root), "notes.txt"), "not a saved stream");
  keepCreateStream({ home: root, intent: "intent-7", result: { status: 1, stdout: "{}" }, now: new Date("2026-11-30T00:07:00.000Z") });
  assert.deepEqual(readdirSync(createStreamDir(root)).sort(), [
    "20261130T000300000Z-intent-3.json", "20261130T000400000Z-intent-4.json", "20261130T000500000Z-intent-5.json",
    "20261130T000600000Z-intent-6.json", "20261130T000700000Z-intent-7.json", "notes.txt",
  ]);
});

test("ISS-14874 ROUTINE-4 a stream that cannot be saved returns null and never throws", (t) => {
  const root = home(t);
  writeFileSync(path.join(root, ".codex"), "a file where the state folder would go");
  assert.equal(keepCreateStream({ home: root, intent: "intent-x", result: { status: 1, stdout: "{}" } }), null);
  assert.equal(keepCreateStream({ home: root, intent: "../escape", result: { status: 1, stdout: "{}" } }), null);
});

test("ISS-14874 ROUTINE-4 an intent that is not a plain token never names the saved file", (t) => {
  const root = home(t);
  const file = keepCreateStream({ home: root, intent: "../escape", result: { status: 1, stdout: "{}" }, now: new Date("2026-11-30T00:00:00.000Z") });
  assert.equal(file, path.join(createStreamDir(root), "20261130T000000000Z-no-intent.json"));
});
