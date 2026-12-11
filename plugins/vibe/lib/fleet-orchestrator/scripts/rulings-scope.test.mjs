import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { makeHome } from "../../../skills/vibe/scripts/test-fixtures.mjs";
import { scopedRulings } from "./rulings-scope.mjs";

const tracker = { prefixes: { issue: ["WORK"], plan: ["DESIGN"], requirements: ["REQ"], alias: ["OLD"] },
  terminalStatuses: ["DONE", "CANCELED"] };
const now = Date.parse("2026-12-11T12:00:00Z");
const rule = (text, scope, retire = "manual") =>
  `- Ruling 2026-12-10 (operator message): ${text}\n  <!-- scope: ${scope}; retire: ${retire} -->`;
const file = (name, ...rows) => ({ file: name, text: rows.join("\n") });
const link = (target_slug, direction = "out", link_type = "PRODUCES") =>
  ({ target_kind: "DOCUMENT", target_slug, direction, link_type });
const detail = (slug, artifact_links, legacy_slug) => ({ found: true,
  document: { slug, legacy_slug, status: "DONE", last_synced_at: "2026-12-10T12:00:00Z" }, artifact_links });
const lineage = [
  detail("WORK-1", [link("DESIGN-1", "in"), link("REQ-9", "out", "RELATES_TO")], "OLD-1"),
  detail("DESIGN-1", [link("REQ-1", "in"), link("WORK-2")]),
  detail("REQ-1", [link("DESIGN-2")]),
  detail("DESIGN-2", [link("WORK-3")]),
];

test("lookup applies both global sources and follows producing edges to the PRD and its siblings", () => {
  const sources = [file("rulings.md", rule("Program policy", "global"), rule("Exact decision", "WORK-1"),
    rule("PRD policy", "REQ-1"), rule("Sibling exception", "WORK-2"), rule("Sibling in another plan", "WORK-3"),
    rule("Issue plus PRD", "WORK-2, REQ-1"), rule("Unrelated policy", "REQ-9")),
  file("standing-rulings.md", rule("Standing policy", "global"))];
  const result = scopedRulings(sources, { ticket: "old-1", evidence: { lineage }, now, tracker });
  assert.equal(result.lineage.ticket, "WORK-1");
  assert.deepEqual(result.lineage.prds, ["REQ-1"]);
  assert.deepEqual(result.lineage.observations[0], { slug: "WORK-1", syncedAt: "2026-12-10T12:00:00Z",
    observedStatus: "DONE", truncated: null });
  assert.deepEqual(result.groups.global.map(({ source }) => source), ["rulings.md", "standing-rulings.md"]);
  assert.deepEqual(result.groups.applicable.map(({ line, reason }) => [line, reason]),
    [[3, "exact-ticket"], [5, "inherited-prd"], [11, "inherited-prd"]]);
  assert.deepEqual(result.groups.related.map(({ line, reason }) => [line, reason]), [[7, "related-sibling"], [9, "related-sibling"]]);
  assert.deepEqual(scopedRulings(sources, { now }).groups, { global: result.groups.global, applicable: [], related: [] });
});

test("terminal retirement requires fresh live evidence for every named issue and reverses on reopen", () => {
  const sources = [file("rulings.md", rule("Two issues", "WORK-1, WORK-2", "all-scopes-terminal"),
    rule("Past window", "global", "2026-12-11T11:00:00+00:00"), rule("Future window", "global", "2026-12-11T12:00:00-01:00"))];
  const live = (slug, status, observedAt = "2026-12-11T11:59:00Z") => ({ slug, status, observedAt });
  const lookup = (live, history = false) => scopedRulings(sources, { ticket: "WORK-1", evidence: { lineage, live }, history, now, tracker });
  for (const read of [[], [live("WORK-1", "DONE")], [live("WORK-1", "DONE"), live("WORK-2", "DONE", "2026-12-10T11:59:00Z")]]) {
    assert.equal(lookup(read).groups.applicable[0].retirement.reason, "live-status-unresolved");
  }
  const finished = [live("WORK-1", "CANCELED"), live("WORK-2", "DONE")];
  assert.deepEqual(lookup(finished).groups.applicable, []);
  assert.equal(lookup(finished).groups.global.length, 1);
  assert.equal(lookup(finished, true).groups.applicable[0].retirement.reason, "all-scopes-terminal");
  assert.equal(lookup(finished).retired.find(({ line }) => line === 1).retirement.observations.length, 2);
  assert.equal(lookup([...finished, live("WORK-1", "IN_PROGRESS")]).groups.applicable[0].retirement.reason, "scope-still-open");
  const reads = [];
  const refreshed = scopedRulings(sources, { ticket: "WORK-1", evidence: { lineage, live: finished }, now, tracker,
    lookupStatus: (key) => { reads.push(key); return { status: key === "WORK-1" ? "IN_PROGRESS" : "DONE" }; } });
  assert.deepEqual(reads, ["WORK-1", "WORK-2"]);
  assert.equal(refreshed.groups.applicable[0].retirement.reason, "scope-still-open");
});

test("ticketless CLI keeps legacy and malformed entries visible and writes the sourced receipt", (t) => {
  const fixture = makeHome("rulings-scope-");
  t.after(fixture.cleanup);
  writeFileSync(path.join(fixture.root, "rulings.md"), [
    "- Ruling 2026-12-10 (operator message): Keep legacy safety rule",
    rule("Invalid retirement", "global", "all-scopes-terminal"),
    rule("Unrelated ticket", "WORK-4"),
    "- Ruling 2026-12-10 (orchestrator message): Operational note",
  ].join("\n"));
  const cli = spawnSync(process.execPath, [new URL("./rulings-scope.mjs", import.meta.url).pathname, "--orch-dir", fixture.root], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr);
  const receipt = JSON.parse(cli.stdout);
  assert.deepEqual(receipt.groups.global.map(({ metadata }) => metadata), ["legacy", "invalid"]);
  assert.equal(receipt.lineage, null);
  assert.equal(receipt.groups.applicable.length, 0);
  const { path: location, ...saved } = receipt;
  assert.deepEqual(JSON.parse(readFileSync(location, "utf8")), saved);
});

test("an invalid lookup key keeps globals visible and records an advisory warning", () => {
  const result = scopedRulings([file("rulings.md", rule("Global policy", "global"))], { ticket: "../private", tracker, now });
  assert.equal(result.lineage, null);
  assert.equal(result.warnings.length, 1);
  assert.equal(result.groups.global.length, 1);
});
