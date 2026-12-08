import assert from "node:assert/strict";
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

test("plain null assertions and a rendered absence use their own mutation proof shapes", () => {
  const path = "src/summary.test.tsx";
  const lines = [
    'test("distinguishes a lookup from a rendered element", async () => {',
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
    '});',
  ];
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
