import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as progress from "./progress-report.mjs";
import { commitCheckpoint, progressReport, recordSnapshot } from "./progress-report.mjs";

const files = () => {
  const dir = mkdtempSync(join(tmpdir(), "progress-report-"));
  return { dir, snapshotFile: join(dir, "snapshots.json"), checkpointFile: join(dir, "checkpoint.json") };
};
const ticket = (slug, status, assignedToOperator = true) => ({ slug, status, assignedToOperator });
const record = (paths, now, tickets) => recordSnapshot(paths.snapshotFile, { tickets, now });
const report = (paths, now, timeZone) => progressReport({ ...paths, now, ...(timeZone ? { timeZone } : {}) });

test("the module exports exactly the snapshot, report and commit functions", () => {
  assert.deepEqual(Object.keys(progress).sort(), ["commitCheckpoint", "progressReport", "recordSnapshot"]);
});

test("the first report names the missing earlier report and still counts today", () => {
  const paths = files();
  record(paths, "2026-12-20T22:00:00-06:00", [ticket("ISS-1", "IN_PROGRESS")]);
  record(paths, "2026-12-21T09:00:00-06:00", [ticket("ISS-1", "IN_REVIEW")]);
  const result = report(paths, "2026-12-21T10:00:00-06:00");
  assert.equal(result.line, "Progress: since last report: no earlier report; 1 today (ISS-1)");
  assert.deepEqual(result.candidate, { at: "2026-12-21T16:00:00.000Z" });
});

test("a verified window with no moves prints explicit zeroes", () => {
  const paths = files();
  record(paths, "2026-12-20T22:00:00-06:00", [ticket("ISS-1", "IN_PROGRESS"), ticket("ISS-2", "DONE")]);
  assert.equal(commitCheckpoint(paths.checkpointFile, { at: "2026-12-21T08:00:00-06:00" }), true);
  record(paths, "2026-12-21T09:00:00-06:00", [ticket("ISS-1", "IN_PROGRESS"), ticket("ISS-2", "DONE")]);
  assert.equal(report(paths, "2026-12-21T09:05:00-06:00").line, "Progress: 0 since last report (none); 0 today (none)");
});

test("review then done counts the ticket once per window and again in the next report's window", () => {
  const paths = files();
  record(paths, "2026-12-20T22:00:00-06:00", [ticket("ISS-5", "IN_PROGRESS")]);
  record(paths, "2026-12-21T09:00:00-06:00", [ticket("ISS-5", "IN_REVIEW")]);
  record(paths, "2026-12-21T11:00:00-06:00", [ticket("ISS-5", "DONE")]);
  record(paths, "2026-12-21T12:00:00-06:00", [ticket("ISS-5", "DONE")]);
  commitCheckpoint(paths.checkpointFile, { at: "2026-12-21T08:00:00-06:00" });
  assert.equal(report(paths, "2026-12-21T11:05:00-06:00").line, "Progress: 1 since last report (ISS-5); 1 today (ISS-5)");
  const first = report(paths, "2026-12-21T09:05:00-06:00");
  assert.equal(first.line, "Progress: 1 since last report (ISS-5); 1 today (ISS-5)");
  assert.equal(commitCheckpoint(paths.checkpointFile, first.candidate), true);
  const second = report(paths, "2026-12-21T11:05:00-06:00");
  assert.equal(second.line, "Progress: 1 since last report (ISS-5); 1 today (ISS-5)");
  commitCheckpoint(paths.checkpointFile, second.candidate);
  assert.equal(report(paths, "2026-12-21T12:05:00-06:00").line, "Progress: 0 since last report (none); 1 today (ISS-5)");
});

test("a ticket not assigned to the operator when it moves, or first seen already done, is not counted", () => {
  const paths = files();
  record(paths, "2026-12-20T22:00:00-06:00", [ticket("sample-8", "IN_PROGRESS", false), ticket("sample-9", "IN_PROGRESS")]);
  commitCheckpoint(paths.checkpointFile, { at: "2026-12-21T08:00:00-06:00" });
  record(paths, "2026-12-21T09:00:00-06:00", [ticket("sample-8", "DONE", false), ticket("sample-9", "IN_REVIEW"), ticket("sample-10", "DONE")]);
  assert.equal(report(paths, "2026-12-21T09:05:00-06:00").line, "Progress: 1 since last report (sample-9); 1 today (sample-9)");
});

test("a move at 23:30 -06:00 belongs to that Chicago day and not the next", () => {
  const paths = files();
  record(paths, "2026-12-19T23:00:00-06:00", [ticket("ISS-3", "IN_PROGRESS")]);
  record(paths, "2026-12-20T20:00:00-06:00", [ticket("ISS-3", "IN_PROGRESS")]);
  record(paths, "2026-12-20T23:30:00-06:00", [ticket("ISS-3", "DONE")]);
  const evening = report(paths, "2026-12-20T23:45:00-06:00");
  assert.equal(evening.line, "Progress: since last report: no earlier report; 1 today (ISS-3)");
  commitCheckpoint(paths.checkpointFile, evening.candidate);
  record(paths, "2026-12-21T08:55:00Z", [ticket("ISS-3", "DONE")]);
  assert.equal(report(paths, "2026-12-21T09:00:00Z").line, "Progress: 0 since last report (none); 0 today (none)");
  assert.equal(report(paths, "2026-12-21T09:00:00Z", "UTC").line, "Progress: 0 since last report (none); 1 today (ISS-3)");
});

test("without a commit the next report repeats the same window, and an older candidate never moves the checkpoint back", () => {
  const paths = files();
  record(paths, "2026-12-20T22:00:00-06:00", [ticket("ISS-4", "IN_PROGRESS")]);
  commitCheckpoint(paths.checkpointFile, { at: "2026-12-21T08:00:00-06:00" });
  record(paths, "2026-12-21T09:00:00-06:00", [ticket("ISS-4", "IN_REVIEW")]);
  const attempt = report(paths, "2026-12-21T09:05:00-06:00");
  assert.deepEqual(report(paths, "2026-12-21T09:05:00-06:00"), attempt);
  record(paths, "2026-12-21T10:00:00-06:00", [ticket("ISS-4", "IN_REVIEW")]);
  const retry = report(paths, "2026-12-21T10:05:00-06:00");
  assert.equal(retry.line, "Progress: 1 since last report (ISS-4); 1 today (ISS-4)");
  assert.equal(commitCheckpoint(paths.checkpointFile, retry.candidate), true);
  assert.equal(commitCheckpoint(paths.checkpointFile, attempt.candidate), false);
  assert.equal(JSON.parse(readFileSync(paths.checkpointFile, "utf8")).at, "2026-12-21T16:05:00.000Z");
  record(paths, "2026-12-21T11:00:00-06:00", [ticket("ISS-4", "IN_REVIEW")]);
  assert.equal(report(paths, "2026-12-21T11:05:00-06:00").line, "Progress: 0 since last report (none); 1 today (ISS-4)");
});

test("missing, unreadable or uncovering snapshots give the unavailable line, never a zero", () => {
  const paths = files();
  assert.equal(report(paths, "2026-12-21T09:05:00-06:00").line, "Progress unavailable: snapshot history is missing");
  writeFileSync(paths.snapshotFile, "{not json");
  assert.match(report(paths, "2026-12-21T09:05:00-06:00").line, /^Progress unavailable: snapshot history is unreadable: /);
  assert.throws(() => record(paths, "2026-12-21T09:10:00-06:00", [ticket("ISS-1", "DONE")]), /snapshot history is unreadable/);
  assert.equal(readFileSync(paths.snapshotFile, "utf8"), "{not json");

  const fresh = files();
  record(fresh, "2026-12-21T07:00:00-06:00", [ticket("ISS-1", "IN_PROGRESS")]);
  record(fresh, "2026-12-21T09:00:00-06:00", [ticket("ISS-1", "IN_PROGRESS")]);
  assert.equal(report(fresh, "2026-12-21T09:05:00-06:00").line,
    "Progress unavailable: no snapshot at or before the start of today (2026-12-21T06:00:00.000Z, America/Chicago)");

  const stale = files();
  record(stale, "2026-12-20T22:00:00-06:00", [ticket("ISS-1", "IN_PROGRESS")]);
  record(stale, "2026-12-21T07:00:00-06:00", [ticket("ISS-1", "IN_PROGRESS")]);
  commitCheckpoint(stale.checkpointFile, { at: "2026-12-21T08:00:00-06:00" });
  assert.equal(report(stale, "2026-12-21T09:05:00-06:00").line,
    "Progress unavailable: no snapshot since the last report at 2026-12-21T14:00:00.000Z");
  writeFileSync(stale.checkpointFile, "[]");
  assert.equal(report(stale, "2026-12-21T09:05:00-06:00").line, "Progress unavailable: report checkpoint is unreadable: unexpected format");
});

test("the report line format is pinned with sorted ticket lists", () => {
  const paths = files();
  record(paths, "2026-12-20T22:00:00-06:00", [ticket("sample-12", "TODO"), ticket("sample-5", "IN_PROGRESS"), ticket("sample-7", "IN_PROGRESS")]);
  record(paths, "2026-12-21T07:00:00-06:00", [ticket("sample-12", "TODO"), ticket("sample-5", "DONE"), ticket("sample-7", "IN_PROGRESS")]);
  commitCheckpoint(paths.checkpointFile, { at: "2026-12-21T08:00:00-06:00" });
  record(paths, "2026-12-21T09:00:00-06:00", [ticket("sample-12", "IN_REVIEW"), ticket("sample-5", "DONE"), ticket("sample-7", "DONE")]);
  assert.equal(report(paths, "2026-12-21T09:05:00-06:00").line, "Progress: 2 since last report (sample-7, sample-12); 3 today (sample-5, sample-7, sample-12)");
});

test("snapshots are written atomically and keep at least 48 hours, one older baseline and the edges of unchanged runs", () => {
  const paths = files();
  const start = Date.parse("2026-12-18T00:00:00Z");
  for (let hour = 0; hour <= 72; hour += 1) {
    record(paths, start + hour * 3_600_000, [ticket("ISS-1", hour % 2 ? "IN_PROGRESS" : "TODO")]);
  }
  const kept = JSON.parse(readFileSync(paths.snapshotFile, "utf8")).snapshots;
  assert.equal(kept[0].at, "2026-12-18T23:00:00.000Z");
  assert.equal(kept[1].at, "2026-12-19T00:00:00.000Z");
  assert.equal(kept.at(-1).at, "2026-12-21T00:00:00.000Z");
  assert.equal(kept.length, 50);
  assert.deepEqual(readdirSync(paths.dir), ["snapshots.json"]);

  const runs = files();
  for (const at of ["2026-12-21T01:00:00Z", "2026-12-21T02:00:00Z", "2026-12-21T03:00:00Z", "2026-12-21T04:00:00Z"]) {
    record(runs, at, [ticket("ISS-2", "IN_PROGRESS")]);
  }
  assert.deepEqual(JSON.parse(readFileSync(runs.snapshotFile, "utf8")).snapshots.map(entry => entry.at),
    ["2026-12-21T01:00:00.000Z", "2026-12-21T04:00:00.000Z"]);
  assert.throws(() => record(runs, "2026-12-21T03:30:00Z", []), /precedes the latest snapshot/);
});
