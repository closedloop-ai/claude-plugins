import assert from "node:assert/strict";
import test from "node:test";
import { testIntegrityCandidates, testIntegrityProblems } from "./test-integrity.mjs";
import { COMMIT, RECEIPT_DIR, withReceipt } from "./test-integrity-test-fixture.mjs";

// ISS-14152: twelve assertion lines of the kind ISS-14107's pull request was asked to prove as UI absences or card
// layouts. Each checks a plain function result. The file also renders a banner, so it is not plain as a whole; the
// class now follows the asserted value, not the file.
const FILE = "apps/desktop/test/session-mesh-wake.test.ts";
const OWNER = "apps/desktop/src/main/session-mesh-wake.ts";
const PLAIN_LINES = [
  '    expect(sessionMeshWakeFile(directory, "../outside")).toBeNull();',
  '    expect(sessionMeshWakeFile(directory, "a/b")).toBeNull();',
  '    expect(sessionMeshWakeFile(directory, "")).toBeNull();',
  "    expect(sessionMeshWatcherOf(harness, data)).toBeNull();",
  '    expect(hooksOf(entry("Stop"))).toHaveLength(1);',
  "    expect(ours(claude.FileChanged)).toHaveLength(1);",
  "    expect(summary).toBeNull();",
  "    expect(await wakeTargets(directory)).toHaveLength(1);",
  "    expect(JSON.parse(text).summary).toBeNull();",
  "    expect(Object.keys(wakeTargets(directory))).toHaveLength(1);",
  "    expect(sessionMeshWatcherOf(undefined, data)).toBeNull();",
  "    expect(wakeSummary([])).toBeNull();",
];
const UI_ABSENCE = '    expect(screen.queryByRole("status")).toBeNull();';
const UI_COUNT = '    expect(screen.getAllByRole("article")).toHaveLength(1);';
const SOURCE = [
  'import { describe, expect, it } from "vitest";',
  'import { render, screen } from "@testing-library/react";',
  'import { sessionMeshWakeFile, sessionMeshWatcherOf, wakeSummary, wakeTargets } from "../src/main/session-mesh-wake.js";',
  "const hooksOf = (settings) => settings.hooks ?? [];",
  'function ours(entries) { return entries.filter((entry) => entry.owner === "mesh"); }',
  "const entry = (event) => ({ hooks: [{ event }] });",
  'describe("the wake summary", () => {',
  '  it("names no file for a session id that could leave the folder", async () => {',
  "    const summary = wakeSummary(records);",
  ...PLAIN_LINES,
  "  });",
  '  it("shows the wake banner", () => {',
  "    render(banner);",
  UI_ABSENCE,
  UI_COUNT,
  "  });",
  "});",
].join("\n");
const SOURCES = {
  [FILE]: SOURCE,
  [OWNER]: "export const sessionMeshWakeFile = () => null;\nexport const sessionMeshWatcherOf = () => null;\n"
    + "export const wakeSummary = () => null;\nexport const wakeTargets = (directory) => [directory];\n",
};
const read = (target) => SOURCES[target] ?? null;
const lineOf = (text) => SOURCE.split("\n").indexOf(text) + 1;
const changed = (texts) => [{ path: FILE, status: "M", added: texts.map((text) => ({ line: lineOf(text), text })) }];

test("ISS-14152 the twelve ISS-14107 lines are plain values, not UI absences or card layouts", () => {
  for (const text of PLAIN_LINES) {
    const kinds = testIntegrityCandidates(changed([text]), read).map(({ kind }) => kind);
    assert.deepEqual(kinds, ["value"], text.trim());
  }
});

test("ISS-14152 a real UI query keeps the absence and layout classes in the same file", () => {
  assert.deepEqual(testIntegrityCandidates(changed([UI_ABSENCE]), read).map(({ kind }) => kind), ["absence"]);
  assert.deepEqual(testIntegrityCandidates(changed([UI_COUNT]), read).map(({ kind }) => kind), ["layout"]);
  const helperQueries = { ...SOURCES, [OWNER]: 'export const wakeSummary = () => document.querySelector(".wake");\n' };
  assert.deepEqual(testIntegrityCandidates(changed([PLAIN_LINES[11]]), (target) => helperQueries[target] ?? null).map(({ kind }) => kind),
    ["absence"], "a helper whose module queries the page still yields an element");
});

test("ISS-14152 each class keeps its mutation proof: the plain shape for a value, mounted-element proof for a UI absence", () => {
  const files = changed([PLAIN_LINES[0], UI_ABSENCE]);
  const [value, absence] = testIntegrityCandidates(files, read);
  assert.deepEqual([value.kind, absence.kind], ["value", "absence"]);
  const proof = (candidate, extra = {}) => withReceipt({ candidate: candidate.id, path: FILE, case: candidate.case, class: candidate.kind,
    mutation: "return a path for the outside id", command: `pnpm vitest ${FILE}`, observedFailure: "the assertion failed",
    restoredPass: true, commit: COMMIT, assertionLine: candidate.assertionLine, assertionLocation: candidate.assertionLocation,
    mutationRun: { command: `pnpm vitest ${FILE}`, exitCode: 1, assertionFailure: `AssertionError: expected a value to be null at ${candidate.assertionLocation}` },
    ...extra }, SOURCE);
  const problems = (proofs) => testIntegrityProblems({ testIntegrityProofs: proofs }, files, read, COMMIT, RECEIPT_DIR);
  const plain = problems([proof(value), proof(absence, { ownerBoundary: "production", mountedSignal: "the banner renders", presentState: "a wake is pending" })]);
  assert.deepEqual(plain, [], "the plain proof needs no mounted element");
  assert.match(problems([proof(absence, { ownerBoundary: "production", mountedSignal: "x", presentState: "y" })]).join("\n"),
    /value:.*needs exactly one failing-mutation proof/, "a changed plain assertion still needs its mutation proof");
  assert.match(problems([proof(value), proof(absence)]).join("\n"), /absence proof needs ownerBoundary/,
    "a UI absence still needs its mounted-element proof");
});
