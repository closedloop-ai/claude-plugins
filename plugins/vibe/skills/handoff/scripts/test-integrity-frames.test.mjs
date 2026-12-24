// Runner code frames and frame paths a mutation proof binds through (ISS-14883 AQ and AD).
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { testIntegrityCandidates, testIntegrityProblems } from "./test-integrity.mjs";
import { bindProviderInProcess } from "../../vibe/scripts/test-fixtures.mjs";
import { changedLines, COMMIT, RECEIPT_DIR, withReceipt, workspaceRead } from "./test-integrity-test-fixture.mjs";

// Exercise the same provider binding as the other integrity fixtures.
bindProviderInProcess(after);

/** An absence proof for `file` whose Vitest run printed `framePath` (relative to the runner's root); `packageRoots` hold a package.json. */
function packageRelativeProof(file, framePath, packageRoots, workspace = null) {
  const source = [
    'test("no loading row", () => {',
    "  expect(",
    '    screen.queryByText("Loading documents")',
    "  ).toBeNull();",
    "});",
  ].join("\n");
  const fixture = changedLines(file, source, [4]);
  const read = (wanted) => wanted === file ? source : wanted === "pnpm-workspace.yaml" ? workspace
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
  assert.deepEqual(packageRelativeProof("packages/app/shared/list.test.tsx", "shared/list.test.tsx", [], 'packages: ["packages/*"]'), [],
    "a declared workspace root still binds without a package.json read");
  const unlisted = packageRelativeProof("services/worker/src/job.test.ts", "src/job.test.ts", []).join("\n");
  assert.match(unlisted, /primary assertion location/);
  assert.match(unlisted, /frame path "src\/job\.test\.ts" does not match expected path "services\/worker\/src\/job\.test\.ts"/);
  assert.doesNotMatch(unlisted, /setup or runtime error/);
  assert.match(unlisted, /services\/worker\//, "the refusal names the unlisted root");
  const nested = packageRelativeProof("services/worker/src/job.test.ts", "src/job.test.ts", ["services/"]).join("\n");
  assert.match(nested, /services\/worker\//, "a package.json above the derived root is not the frame's root");
});

/** Problems for an absence proof on `file`'s line `line` whose runner printed `raw(candidate)`. */
function framedProof(file, lines, line, raw, receiptOptions) {
  const source = lines.join("\n");
  const fixture = changedLines(file, source, [line]);
  const read = workspaceRead(wanted => wanted === file ? source : null);
  const [candidate] = testIntegrityCandidates([fixture.file], read);
  const output = raw(candidate);
  const command = `run ${file}`;
  const proof = { candidate: candidate.id, path: candidate.path, case: candidate.case, class: "absence",
    mutation: "mount the loading row", presentState: "loading row mounted", assertionLine: candidate.assertionLine,
    assertionLocation: candidate.assertionLocation, command, observedFailure: output, restoredPass: true,
    commit: COMMIT, ownerBoundary: "production", mountedSignal: "list mounted",
    mutationRun: { command, exitCode: 1, assertionFailure: output } };
  return testIntegrityProblems({ testIntegrityProofs: [withReceipt(proof, source, undefined, receiptOptions?.(output))] }, [fixture.file], read, COMMIT, RECEIPT_DIR);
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

test("ISS-14742 workspace declarations bind each package-relative frame and honor exclusions", () => {
  const workspace = 'packages: ["apps/*", "packages/*", "!packages/excluded"]';
  for (const root of ["packages/design-system", "packages/lib", "packages/rich-text", "apps/app"]) {
    const file = root === "apps/app" ? "app/(authenticated)/[orgSlug]/route.test.ts" : "src/state.test.ts";
    assert.deepEqual(packageRelativeProof(`${root}/${file}`, file, [], workspace), [], root);
  }
  assert.match(packageRelativeProof("packages/excluded/src/state.test.ts", "src/state.test.ts", [], workspace).join("\n"),
    /primary assertion location/);
});

const wrappedFile = "apps/app/app/(authenticated)/[orgSlug]/route.test.ts";
const assertion = '    expect(screen.queryByText("Loading")).toBeNull();';
const wrappedSource = ['describe("route", () => {', '  describe("loading", () => {',
  '    test("hides the row", () => {', assertion, "    });", "  });", "});"];
const runProof = (output, restored) => framedProof(wrappedFile, wrappedSource, 4, () => output,
  raw => ({ output: raw, restored }));
const fullCase = "route > loading > hides the row";
const failed = (name = fullCase, frame = true) => [` FAIL  ${wrappedFile} > ${name}`,
  "AssertionError: expected <span>Loading</span> to be null",
  ...(frame ? [` ❯ ${wrappedFile}:4:5`, `      4| ${assertion}`] : [])];
const dagger = lines => ["Error: exit code: 1", ...lines.map(line => `17: [1.2s] | ${line}`)].join("\n");
const vitestJson = (name, status, file = wrappedFile) => JSON.stringify({
  testResults: [{ name: `/checkout/${file}`, assertionResults: [{ fullName: name, status }] }],
}, null, 2);

test("ISS-14742 reads a Dagger assertion behind its exit line and rejects unrelated and infrastructure output", () => {
  assert.deepEqual(runProof(dagger(failed())), []);
  assert.deepEqual(runProof(dagger([...failed("other suite > loading > hides the row", false), ...failed()])), [],
    "the named assertion can follow another failing case");
  assert.match(runProof(dagger(failed("other suite > loading > hides the row"))).join("\n"), /does not prove the named Vitest assertion/);
  assert.match(runProof(dagger(["container image failed to start"])).join("\n"), /contains no Vitest case failure/);
  assert.deepEqual(runProof(failed().join("\n")), [], "plain Vitest frame");
});

test("ISS-14742 binds a frameless assertion by the entire case identity, never by the leaf alone", () => {
  assert.deepEqual(runProof(failed(fullCase, false).join("\n")), []);
  assert.deepEqual(runProof(dagger(failed(fullCase, false))), []);
  assert.match(runProof(dagger([" ✓ route > loading > hides the row", ...failed("different > hides the row", false)])).join("\n"),
    /does not prove the named Vitest assertion/);
});

test("ISS-14742 binds Vitest JSON only when the exact file and full name failed", () => {
  const name = "route loading hides the row";
  const restored = vitestJson(name, "passed");
  assert.deepEqual(runProof(vitestJson(name, "failed"), restored), []);
  assert.deepEqual(runProof(dagger(vitestJson(name, "failed").split("\n")), restored), []);
  assert.match(runProof(vitestJson(name, "passed")).join("\n"), /named Vitest case passed/);
  assert.match(runProof(vitestJson("other loading hides the row", "failed")).join("\n"), /target file and full name/);
  assert.match(runProof(vitestJson(name, "failed", "apps/app/other.test.ts")).join("\n"), /target file and full name/);
});

test("ISS-14742 a title filled in per row carries its runner filter and binds to a failing row, never to another case", () => {
  const titled = wrappedSource.map(line => line.replace('test("hides the row"', 'test.each(rows)("hides the %s row"'));
  const source = titled.join("\n");
  const [candidate] = testIntegrityCandidates([changedLines(wrappedFile, source, [4]).file],
    workspaceRead(wanted => wanted === wrappedFile ? source : null));
  assert.equal(candidate.case, "hides the %s row");
  assert.ok(new RegExp(candidate.caseFilter).test("route loading hides the draft row"), "the filter selects the rows the runner names");
  assert.ok(!new RegExp(candidate.caseFilter).test("route loading shows the draft row"));
  const run = (output, restored) => framedProof(wrappedFile, titled, 4, () => output, raw => ({ output: raw, restored }));
  const rows = (first, second) => JSON.stringify({ testResults: [{ name: `/checkout/${wrappedFile}`, assertionResults: [
    { fullName: "route loading hides the draft row", status: first }, { fullName: "route loading hides the sent row", status: second }] }] }, null, 2);
  assert.deepEqual(run(rows("passed", "failed"), rows("passed", "passed")), [], "one failing row proves the case");
  assert.match(run(rows("passed", "passed"), rows("passed", "passed")).join("\n"), /named Vitest case passed/);
  assert.deepEqual(run(dagger(failed("route > loading > hides the draft row", false))), []);
  assert.match(run(dagger(failed("route > loading > shows the draft row", false))).join("\n"), /does not prove the named Vitest assertion/);
  const beside = [...titled.slice(0, 5), '    test("hides the sent row", () => { expect(sent).toBe(1); });', ...titled.slice(5)];
  const reportOf = (source, output, restored) => framedProof(wrappedFile, source, 4, () => output, raw => ({ output: raw, restored })).join("\n");
  assert.match(reportOf(beside, rows("passed", "failed"), rows("passed", "passed")), /the named Vitest case passed/, "the failing row is a sibling's own title");
  assert.match(reportOf(beside, dagger(failed("route > loading > hides the sent row", false))), /does not prove the named Vitest assertion/);
  assert.equal(reportOf(beside, rows("failed", "passed"), rows("passed", "passed")), "", "its own row still proves it");
  const untitled = titled.map(line => line.replace('"hides the %s row"', '"%s"'));
  assert.match(reportOf(untitled, dagger(failed("route > loading > hides the sent row", false))), /does not prove the named Vitest assertion/, "a suite name alone never names the case");
});
