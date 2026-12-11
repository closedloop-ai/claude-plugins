// Runner code frames and frame paths a mutation proof binds through (ISS-14883 AQ and AD).
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { testIntegrityCandidates, testIntegrityProblems } from "./test-integrity.mjs";
import { bindProviderInProcess } from "../../vibe/scripts/test-fixtures.mjs";
import { changedLines, COMMIT, RECEIPT_DIR, withReceipt } from "./test-integrity-test-fixture.mjs";

// Bound to the provider this repository ships, whose listed diagnostic roots leave out packages/api and apps/api.
bindProviderInProcess(after);

/** An absence proof for `file` whose Vitest run printed `framePath` (relative to the runner's root); `packageRoots` hold a package.json. */
function packageRelativeProof(file, framePath, packageRoots) {
  const source = [
    'test("no loading row", () => {',
    "  expect(",
    '    screen.queryByText("Loading documents")',
    "  ).toBeNull();",
    "});",
  ].join("\n");
  const fixture = changedLines(file, source, [4]);
  const read = (wanted) => wanted === file ? source
    : packageRoots.some((root) => wanted === `${root}package.json`) ? '{ "name": "fixture" }\n' : null;
  const [candidate] = testIntegrityCandidates([fixture.file], read);
  const command = `pnpm exec vitest run ${framePath}`;
  const raw = [
    ` FAIL  ${framePath} > no loading row`,
    "AssertionError: expected <span>Loading documents</span> to be null",
    ` ❯ ${framePath}:4:5`,
    "     2|   expect(",
    '     3|     screen.queryByText("Loading documents")',
    "     4|   ).toBeNull();",
    "       |     ^",
  ].join("\n");
  const proof = { candidate: candidate.id, path: candidate.path, case: candidate.case, class: "absence",
    mutation: "render loading row", presentState: "loading row is mounted", assertionLine: candidate.assertionLine,
    assertionLocation: candidate.assertionLocation, command, observedFailure: raw, restoredPass: true,
    commit: COMMIT, ownerBoundary: "production", mountedSignal: "list mounted",
    mutationRun: { command, exitCode: 1, assertionFailure: raw } };
  return testIntegrityProblems({ testIntegrityProofs: [withReceipt(proof, source)] }, [fixture.file], read, COMMIT, RECEIPT_DIR);
}

test("ISS-14883 AC-5 AC-6 a frame relative to the test's package root binds; an unlisted root refuses naming it", () => {
  assert.deepEqual(packageRelativeProof("packages/api/src/types/document.test.ts", "src/types/document.test.ts", ["packages/api/"]), [],
    "a packages/api Vitest frame binds through the package root");
  assert.deepEqual(packageRelativeProof("apps/api/app/v1/documents/[id]/route.test.ts", "app/v1/documents/[id]/route.test.ts", ["apps/api/"]), [],
    "an apps/api frame under a bracketed route folder binds whole");
  assert.deepEqual(packageRelativeProof("apps/api/app/(auth)/session/route.test.ts", "app/(auth)/session/route.test.ts", ["apps/api/"]), [],
    "an apps/api frame under a route group folder binds whole");
  for (const folder of ["[[...slug]]", "@slot", "(.)photo", "(..)(..)photo", "$param"]) {
    const frame = `app/${folder}/route.test.ts`;
    assert.deepEqual(packageRelativeProof(`apps/api/${frame}`, frame, ["apps/api/"]), [],
      `a package-relative frame holds the ${folder} route segment intact`);
  }
  assert.deepEqual(packageRelativeProof("packages/app/shared/list.test.tsx", "shared/list.test.tsx", []), [],
    "a listed diagnostic root still binds without a package.json read");
  const unlisted = packageRelativeProof("services/worker/src/job.test.ts", "src/job.test.ts", []).join("\n");
  assert.match(unlisted, /primary assertion location/);
  assert.match(unlisted, /frame path "src\/job\.test\.ts" does not match expected path "services\/worker\/src\/job\.test\.ts"/);
  assert.doesNotMatch(unlisted, /setup or runtime error/);
  assert.match(unlisted, /services\/worker\//, "the refusal names the unlisted root");
  const nested = packageRelativeProof("services/worker/src/job.test.ts", "src/job.test.ts", ["services/"]).join("\n");
  assert.match(nested, /services\/worker\//, "a package.json above the derived root is not the frame's root");
});

/** Problems for an absence proof on `file`'s line `line` whose runner printed `raw(candidate)`. */
function framedProof(file, lines, line, raw) {
  const source = lines.join("\n");
  const fixture = changedLines(file, source, [line]);
  const read = (wanted) => wanted === file ? source : null;
  const [candidate] = testIntegrityCandidates([fixture.file], read);
  const output = raw(candidate);
  const command = `run ${file}`;
  const proof = { candidate: candidate.id, path: candidate.path, case: candidate.case, class: "absence",
    mutation: "mount the loading row", presentState: "loading row mounted", assertionLine: candidate.assertionLine,
    assertionLocation: candidate.assertionLocation, command, observedFailure: output, restoredPass: true,
    commit: COMMIT, ownerBoundary: "production", mountedSignal: "list mounted",
    mutationRun: { command, exitCode: 1, assertionFailure: output } };
  return testIntegrityProblems({ testIntegrityProofs: [withReceipt(proof, source)] }, [fixture.file], read, COMMIT, RECEIPT_DIR);
}

test("ISS-14883 AC-1 AC-2 a Vitest frame with a blank line before the failing line binds the failing line's snippet", () => {
  const file = "packages/app/shared/loading.test.tsx";
  const lines = [
    'test("no loading row", () => {',
    "  render(<List />);",
    "",
    '  expect(screen.queryByText("Loading documents")).toBeNull();',
    "});",
  ];
  const problems = framedProof(file, lines, 4, (candidate) => {
    const column = Number(candidate.assertionLocation.split(":").at(-1));
    return [
      " FAIL  shared/loading.test.tsx > no loading row",
      "AssertionError: expected <span>Loading documents</span> to be null",
      ` ❯ shared/loading.test.tsx:4:${column}`,
      "      2|   render(<List />);",
      "      3|",
      '      4|   expect(screen.queryByText("Loading documents")).toBeNull();',
      `       | ${" ".repeat(column - 1)}^`,
      "      5| });",
    ].join("\n");
  });
  assert.deepEqual(problems, []);
  const crlf = framedProof(file, lines, 4, (candidate) => {
    const column = Number(candidate.assertionLocation.split(":").at(-1));
    return [
      " FAIL  shared/loading.test.tsx > no loading row",
      "AssertionError: expected <span>Loading documents</span> to be null",
      ` ❯ shared/loading.test.tsx:4:${column}`,
      "      2|   render(<List />);",
      "      3|",
      '      4|   expect(screen.queryByText("Loading documents")).toBeNull();',
      `       | ${" ".repeat(column - 1)}^`,
    ].join("\r\n");
  });
  assert.deepEqual(crlf, [], "a frame printed with CRLF line ends reads each line alone");
});

test("ISS-14883 AC-1 AC-2 a Playwright frame with a blank line before the failing line binds the failing line's snippet", () => {
  const file = "e2e/loading-rows.spec.ts";
  const lines = [
    'test("no loading rows", async ({ page }) => {',
    '  await page.goto("/documents");',
    "",
    '  await expect(page.locator("[data-loading-row]")).toHaveCount(0);',
    "});",
  ];
  const problems = framedProof(file, lines, 4, (candidate) => {
    const column = Number(candidate.assertionLocation.split(":").at(-1));
    return [
      "Running 1 test using 1 worker",
      "1) [chromium] › e2e/loading-rows.spec.ts:1:1 › no loading rows",
      "    Error: expect(locator).toHaveCount(expected) failed",
      "    Expected: 0",
      "    Received: 1",
      '      2 |   await page.goto("/documents");',
      "      3 |",
      '    > 4 |   await expect(page.locator("[data-loading-row]")).toHaveCount(0);',
      `        | ${" ".repeat(column - 1)}^`,
      "      5 | });",
      `        at /work/e2e/loading-rows.spec.ts:4:${column}`,
    ].join("\n");
  });
  assert.deepEqual(problems, []);
  const wrapped = framedProof(file, lines, 4, (candidate) => {
    const column = Number(candidate.assertionLocation.split(":").at(-1));
    return [
      "Running 1 test using 1 worker",
      "1) [chromium] › e2e/loading-rows.spec.ts:1:1 › no loading rows",
      "    Error: expect(locator).toHaveCount(expected) failed",
      "    Expected: 0",
      "    Received: 1",
      "      3 |",
      '    > 4 |   await expect(page.locator("[data-loading-row]")).toHaveCount(0);',
      `        | ${" ".repeat(column - 1)}^`,
      `        at Object.<anonymous> (e2e/loading-rows.spec.ts:4:${column})`,
    ].join("\n");
  });
  assert.deepEqual(wrapped, [], "a stack frame's wrapping parenthesis is not read as part of the path");
});

test("ISS-14883 AC-2 a frame whose failing line really is blank still fails validation", () => {
  const file = "packages/app/shared/blank-frame.test.tsx";
  const lines = [
    'test("no loading row", () => {',
    "  expect(",
    "",
    '    screen.queryByText("Loading documents"),',
    "  ).toBeNull();",
    "});",
  ];
  const problems = framedProof(file, lines, 5, () => [
    " FAIL  shared/blank-frame.test.tsx > no loading row",
    "AssertionError: expected <span>Loading documents</span> to be null",
    " ❯ shared/blank-frame.test.tsx:3:1",
    "      2|   expect(",
    "      3|",
    '      4|     screen.queryByText("Loading documents"),',
    "       | ^",
  ].join("\n"));
  assert.match(problems.join("\n"), /primary assertion location/);
});
