import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { POLICY_ADVISORIES_FILE, policyAdvisory } from "./policy-advisory.mjs";

function scratch(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "policy-advisory-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("an advisory warns with the suggested route, records one countable line and prints the orchestrator alert", (t) => {
  const directory = scratch(t);
  const lines = [];
  const options = { emit: (line) => lines.push(line), now: () => 42 };
  policyAdvisory({ code: "EXAMPLE", found: "a gate condition\nwas met", suggest: "take the other route", directory }, options);
  policyAdvisory({ code: "EXAMPLE", found: "it happened again", suggest: "take the other route", directory }, options);
  assert.equal(lines[0], "Warning [EXAMPLE]: a gate condition was met. Suggested route: take the other route");
  assert.deepEqual(JSON.parse(lines[1].replace(/^VIBE_POLICY_ADVISORY /, "")),
    { code: "EXAMPLE", found: "a gate condition was met", suggest: "take the other route", at: 42, recorded: true });
  const records = readFileSync(path.join(directory, POLICY_ADVISORIES_FILE), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(records.length, 2);
  assert.deepEqual(records.map((record) => record.found), ["a gate condition was met", "it happened again"]);
});

test("an advisory that cannot be saved still warns and alerts, and says the record is missing", (t) => {
  const blocker = path.join(scratch(t), "not-a-directory");
  writeFileSync(blocker, "");
  const lines = [];
  const event = policyAdvisory({ code: "EXAMPLE", found: "found", suggest: "route", directory: path.join(blocker, "inside") },
    { emit: (line) => lines.push(line) });
  assert.equal(event.code, "EXAMPLE");
  assert.match(lines[0], /^Warning \[EXAMPLE\]: found\. Suggested route: route$/);
  assert.match(lines[1], /^Warning \[EXAMPLE\]: could not save the policy advisory \(/);
  assert.match(lines[2], /^VIBE_POLICY_ADVISORY .*"recorded":false/);
});
