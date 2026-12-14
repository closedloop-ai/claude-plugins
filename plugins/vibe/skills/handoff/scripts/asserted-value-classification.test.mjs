import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { compileFunction } from "node:vm";
import test from "node:test";
import { changedLines, COMMIT, RECEIPT_DIR, withReceipt } from "./test-integrity-test-fixture.mjs";
import { testIntegrityCandidates, testIntegrityProblems } from "./test-integrity.mjs";

function classify(lines) {
  const path = "src/summary.test.tsx";
  const source = lines.join("\n");
  return testIntegrityCandidates([{ path, status: "M", added: lines.map((text, index) => ({ line: index + 1, text })) }],
    file => file === path ? source : null).map(({ kind }) => kind);
}

test("a test can assert null values and DOM absence side by side", () => {
  assert.deepEqual(classify([
    'expect(budget.check(batch, "org-a", "user-a")).toBeNull();',
    'expect(sessionMeshWakeFile(directory, "../outside")).toBeNull();',
    'expect(sessionMeshWakeFile(directory, "a/b")).toBeNull();',
    'expect(sessionMeshWakeFile(directory, "")).toBeNull();',
    'expect(sessionMeshWatcherOf(harness, data)).toBeNull();',
    'expect(daemon).toBeNull();',
    'await expect(readAuthoredMessageStatus({ organizationId: ORG })).resolves.toBeNull();',
    'expect(await openCodexDaemon({ codexPath: "/nowhere/codex" })).toBeNull();',
    'expect(await resolveSessionMeshCodexDaemonTarget({ ...found, ...change })).toBeNull();',
    'expect(screen.queryByRole("dialog")).toBeNull();',
  ]), [...Array(9).fill("value"), "absence"]);
});

test("the single-card rule distinguishes collection values from rendered elements", () => {
  assert.deepEqual(classify([
    'expect(summary.results).toHaveLength(1);',
    'expect(screen.queryAllByTestId("summary-card")).toHaveLength(1);',
    'expect(page.locator(".summary-card")).toHaveCount(1);',
  ]), ["value", "layout", "layout"]);
});

const incidentAssertions = [
    '  expect(budget.check(batch, "org-a", "user-a")).toBeNull();',
    '  expect(budget.check(new Request("http://localhost/session-mesh/messages", { method: "POST" }), "org-a", "user-a")).toBeNull();',
    '  await expect(readAuthoredMessageStatus({ organizationId: ORG, userId: USER, idempotencyKey: "docker-budget-1" })).resolves.toBeNull();',
    '  expect(daemon).toBeNull();',
    '  expect(await openCodexDaemon({ codexPath: "/nowhere/codex", socketPath: "/the/daemon.sock", connectTimeoutMs: 2000, requestTimeoutMs: 300 })).toBeNull();',
    '  expect(await resolveSessionMeshCodexDaemonTarget({ ...found, ...change })).toBeNull();',
    '  expect(sessionMeshWakeFile(directory, "../outside")).toBeNull();',
    '  expect(sessionMeshWakeFile(directory, "a/b")).toBeNull();',
    '  expect(sessionMeshWakeFile(directory, "")).toBeNull();',
    '  expect(sessionMeshWatcherOf(harness, data)).toBeNull();',
    '  expect(migrationDdl(migration).match(TRANSACTION_WRAP_TRIGGER_G)).toBeNull();',
    '  expect(daemon).not.toBeNull();',
    '  expect(screen.queryByRole("dialog")).toBeNull();',
];

test("the proof validator accepts value and absence receipt fixtures", () => {
  const path = "src/summary.test.tsx";
  const lines = ['test("distinguishes a lookup from a rendered element", async () => {', ...incidentAssertions, '});'];
  const source = lines.join("\n");
  const fixture = changedLines(path, source, lines.slice(1, -1).map((_, index) => index + 2));
  const read = file => file === path ? source : null;
  const candidates = testIntegrityCandidates([fixture.file], read);
  assert.deepEqual(candidates.map(candidate => candidate.kind), [...Array(12).fill("value"), "absence"]);
  const proofs = candidates.map(candidate => {
    const command = `pnpm vitest ${path}`;
    const presence = candidate.assertionLine.includes(".not.toBeNull()");
    const failure = presence ? "expected non-null, received null" : "expected null";
    return withReceipt({ candidate: candidate.id, path, case: candidate.case, class: candidate.kind, command,
      assertionLine: candidate.assertionLine, assertionLocation: candidate.assertionLocation,
      mutation: presence ? "replace the daemon result with null" : "make the expected missing value present",
      observedFailure: failure, restoredPass: true, commit: COMMIT,
      ...(candidate.kind === "absence" ? { ownerBoundary: "production", mountedSignal: "dialog mounted", presentState: "dialog found" } : {}),
      mutationRun: { command, exitCode: 1, assertionFailure: `AssertionError: ${failure} at ${candidate.assertionLocation}` },
    }, source);
  });
  assert.deepEqual(testIntegrityProblems({ testIntegrityProofs: proofs }, [fixture.file], read, COMMIT, RECEIPT_DIR), []);
  const withoutPresence = proofs.filter(proof => !proof.assertionLine.includes(".not.toBeNull()"));
  const missing = testIntegrityProblems({ testIntegrityProofs: withoutPresence }, [fixture.file], read, COMMIT, RECEIPT_DIR);
  assert.equal(missing.length, 1);
  assert.match(missing[0], /value:src\/summary\.test\.tsx:13/);
});

test("asserted DOM values survive scoped aliases, helper returns and split matchers", () => {
  assert.deepEqual(classify([
    'const original = screen.queryByRole("dialog");',
    'const alias = original;',
    'const dialog = alias;',
    'expect(dialog).toBeNull();',
    'const query = () => screen.queryAllByRole("article");',
    'const results = query();',
    'const cards = results;',
    'expect(cards)',
    '  .toHaveLength(1);',
    'expect(screen.queryAllByRole("article"))',
    '  .toHaveLength(1);',
    'expect(database.getByTitle("draft")).toBeNull();',
    '{ const dialog = null; expect(dialog).toBeNull(); }',
    'expect(await waitFor(() => screen.queryByRole("dialog"))).toBeNull();',
  ]), ["absence", "value", "value", "absence", "layout", "layout"]);
});

function kindsOf(file, source, sources = {}) {
  const added = source.split("\n").map((text, index) => ({ line: index + 1, text }))
    .filter(({ text }) => /toBeNull|toHaveLength|toHaveCount|toBeVisible|toBeHidden/.test(text));
  const read = target => target === file ? source : sources[target] ?? null;
  return testIntegrityCandidates([{ path: file, status: "M", added }], read).map(({ kind }) => kind);
}

test("ISS-14152 file context alone does not make asserted values UI queries", () => {
  const ts = "packages/app/owner.test.ts";
  const body = lines => ["import { expect, it } from \"vitest\";", ...lines].join("\n");
  const value = ['it("summary", async () => {', "  expect(await owner()).toBeNull();", "  expect(rows).toHaveLength(1);", "});"];
  for (const [source, sources, why, expected = "value"] of [
    [body(['import { screen } from "@testing-library/react";', ...value]), {}, "the test imports a UI test library"],
    [body(['import { owner } from "./owner";', ...value]), { "packages/app/owner.tsx": "export const owner = () => null;" }, "it imports a component file"],
    [body(['import { owner } from "./support/banner";', ...value]),
      { "packages/app/support/banner.ts": 'export const owner = () => document.querySelector(".banner");' }, "a helper queries the page", "absence"],
    [body(['import { owner } from "./support/banner";', ...value]), {}, "a helper that cannot be read is not proven plain"],
    [body(['import { owner } from "./support/index";', ...value]),
      { "packages/app/support/index.ts": 'export { owner } from "./banner";',
        "packages/app/support/banner.ts": 'export const owner = () => screen.queryByRole("status");' }, "a re-exported helper queries the screen", "absence"],
    [body(['import { owner } from "./owner";', ...value]),
      { "packages/app/owner.ts": 'import { find } from "./dom";\nexport const owner = () => find();',
        "packages/app/dom.ts": 'export const find = () => document.querySelector(".banner");' }, "a module two imports away queries the page", "absence"],
    [body(['import { owner } from "@repo/test-support/owner";', ...value]), {}, "a workspace helper that cannot be read is not proven plain"],
    [body(["const owner = () => root.querySelector('.banner');", ...value]), {}, "the test queries a root itself", "absence"],
    [body(["const { container } = setup();", ...value]), {}, "the test holds a rendered container"],
  ]) assert.deepEqual(kindsOf(ts, source, sources), [expected, "value"], why);
  for (const file of ["packages/app/owner.test.tsx", "e2e/summary.spec.ts", "packages/app/owner.stories.ts", "apps/desktop/test/e2e/owner.test.ts"]) {
    assert.deepEqual(kindsOf(file, body(value)), ["value", "value"], file);
  }
  assert.deepEqual(kindsOf(ts, body(['it("gone", () => {', "  expect(banner).toBeHidden();", "  expect(rows).toHaveCount(1);", "});", "// summary"])),
    ["absence", "layout"], "a matcher only a UI value has is never plain");
});


/** Query an actual DOM document. The mutation mounts a dialog in the document body before querying. */
function dialogDocument(mount) {
  const code = [
    "import json, sys",
    "from xml.dom.minidom import parseString",
    "doc = parseString('<body/>')",
    "if sys.argv[1] == 'mounted':",
    "    dialog = doc.createElement('dialog')",
    "    dialog.setAttribute('role', 'dialog')",
    "    doc.documentElement.appendChild(dialog)",
    "element = next((node for node in doc.getElementsByTagName('*') if node.getAttribute('role') == sys.argv[2]), None)",
    "print(json.dumps(element.toxml() if element else None))",
  ].join("\n");
  return { queryByRole: role => JSON.parse(execFileSync("python3", ["-c", code, mount ? "mounted" : "empty", role], { encoding: "utf8" })) };
}

function exerciseAssertion(line, number, mutated) {
  const value = mutated ? { present: true } : null;
  const expect = actual => ({
    toBeNull: () => assert.equal(actual, null),
    not: { toBeNull: () => assert.notEqual(actual, null) },
    resolves: { toBeNull: async () => assert.equal(await actual, null) },
  });
  const scope = {
    expect, budget: { check: () => value }, batch: {}, ORG: "org-a", USER: "user-a",
    readAuthoredMessageStatus: async () => value,
    daemon: line.includes(".not.toBeNull()") ? (mutated ? null : { connected: true }) : value,
    openCodexDaemon: async () => value, resolveSessionMeshCodexDaemonTarget: async () => value,
    found: {}, change: {}, sessionMeshWakeFile: () => value, directory: "/tmp", sessionMeshWatcherOf: () => value,
    harness: {}, data: {}, migrationDdl: () => mutated ? "BEGIN" : "SELECT 1", migration: {},
    TRANSACTION_WRAP_TRIGGER_G: /BEGIN/g, screen: dialogDocument(mutated),
  };
  const filename = "fixture/summary.test.mjs";
  const execute = compileFunction(`return (async () => {\n${line}\n})();`, Object.keys(scope), {
    filename, lineOffset: number - 2,
  });
  return execute(...Object.values(scope));
}

test("each incident assertion fails at its own line under mutation and passes after restore", async t => {
  for (const [index, line] of incidentAssertions.entries()) {
    const number = index + 2;
    await t.test(`assertion ${index + 1}`, async () => {
      await exerciseAssertion(line, number, false);
      await assert.rejects(exerciseAssertion(line, number, true), error =>
        error.code === "ERR_ASSERTION" && error.stack.includes(`fixture/summary.test.mjs:${number}:`));
      await exerciseAssertion(line, number, false);
    });
  }
});
