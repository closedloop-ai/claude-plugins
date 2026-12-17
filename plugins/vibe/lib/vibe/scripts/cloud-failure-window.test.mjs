import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { git, makeCheckout, makeHome } from "../../../skills/vibe/scripts/test-fixtures.mjs";
import { parseValidationResult } from "./cloud-worker.mjs";

const writer = new URL("./cloud-outcome-writer.mjs", import.meta.url);
const { NODE_TEST_CONTEXT: parentTest, ...env } = process.env;
const marker = "[failure window truncated]";
const firstError = "ERROR: web sign-in entry returned HTTP 400";
const padding = "web-1 | service startup request detail ".repeat(5).trimEnd() + "\n";

function fixture(t, identity = {}) {
  const { root, home, cleanup } = makeHome("cloud-failure-window-");
  t.after(cleanup);
  const worktree = path.join(root, "checkout");
  const repository = "example/widgets";
  const remote = "https://github.com/" + repository + ".git";
  const { origin } = makeCheckout({ root, home, checkout: worktree, remoteUrl: remote });
  const at = (...args) => git(worktree, args, home);
  const commit = at("rev-parse", "HEAD");
  at("config", "--unset", "url." + origin + ".insteadOf");
  const directory = mkdtempSync(path.join(realpathSync(tmpdir()), "vibe-lane-results-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const request = { provider: "claude", model: "fixture", branch: "main", worktree, repository, commit,
    lanes: [{ name: "web-smoke", command: "node web-smoke.mjs" }] };
  const key = createHash("sha256").update(JSON.stringify(request)).digest("hex");
  const spec = { key, commit, repository, names: ["web-smoke"], probe: -1,
    ...(Object.keys(identity).length ? { identity: { 0: Object.keys(identity) } } : {}) };
  const run = (args) => execFileSync(process.execPath, args, {
    cwd: worktree, encoding: "utf8", maxBuffer: 5 * 1024 * 1024,
    env: { ...env, HOME: home, CLAUDE_CODE_REMOTE: "true", TEST_PASSWORD: "fixture-value-printing-by-itself", ...identity },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const streams = (stdout, stderr, exitCode = 1) => {
    writeFileSync(path.join(directory, "0.json"), JSON.stringify({ name: "web-smoke", exitCode }));
    writeFileSync(path.join(directory, "0.stdout"), stdout);
    writeFileSync(path.join(directory, "0.stderr"), stderr);
  };
  const inline = () => run([fileURLToPath(writer), Buffer.from(JSON.stringify(spec)).toString("base64url"), directory]);
  const artifact = { kind: "validation-outcomes", path: ".vibe-validation-outcomes-12345678.json",
    branch: "vibe-validation-results/failure-window" };
  const publish = () => {
    const collect = "import { machineOutcomes } from " + JSON.stringify(writer.href) + ";\n" +
      "process.stdout.write(JSON.stringify(machineOutcomes(JSON.parse(process.argv[1]), process.argv[2])));";
    const evidence = run(["--input-type=module", "-e", collect, JSON.stringify({ ...spec, artifact }), directory]);
    const reportFile = path.join(root, "outcomes.json");
    writeFileSync(reportFile, evidence);
    at("remote", "set-url", "origin", origin);
    const publisher = "import { publishOutcomes } from " + JSON.stringify(writer.href) + ";\n" +
      "import { readFileSync } from 'node:fs';\n" +
      "const report = JSON.parse(readFileSync(process.argv[3], 'utf8'));\n" +
      "process.stdout.write(publishOutcomes(JSON.parse(process.argv[1]), process.argv[2], report.encoded," +
      " report.diagnostics, report.testFailures, report.playwrightReports));";
    const pointer = run(["--input-type=module", "-e", publisher, JSON.stringify(artifact), commit, reportFile]);
    const blob = at("--git-dir", origin, "show", artifact.branch + ":" + artifact.path);
    const lane = parseValidationResult(pointer, { ...request, resultArtifact: artifact },
      { requestKey: key, managedHost: true }).lanes[0];
    return { blob, lane };
  };
  const playwright = report => writeFileSync(path.join(directory, "0.playwright-0.json"), JSON.stringify(report));
  return { inline, publish, request, streams, playwright };
}

test("failed cloud receipt keeps the first error, compose diagnostics and teardown without credentials", (t) => {
  const { publish, streams } = fixture(t);
  const diagnostics = [
    firstError,
    "$ docker compose ps",
    "web-1 running (health: starting)",
    "$ docker compose logs",
    "proxy-1 | upstream rejected the callback state",
    "proxy-1 | fixture-value-printing-by-itself",
    '{"SESSION_TOKEN":"suspicious.fixture+credential"}',
    "proxy-1 | Authorization: Bearer ghp_0123456789abcdef0123456789",
    "proxy-1 | Set-Cookie: secret-state=should-stay-private",
    "proxy-1 | https://fixture-user:userinfo-credential@service.invalid/",
    padding.repeat(Math.ceil(218_000 / padding.length)).trimEnd(),
    "ERROR: secondary error in teardown",
    "$ docker compose down --volumes",
    "network removed",
  ].join("\n");
  streams("private preamble\n".repeat(300) + diagnostics, "stderr companion log\n");
  const { blob, lane } = publish();
  assert.ok(lane.failureWindow, "the cloud receipt must carry the expanded evidence");
  assert.equal(lane.firstError, firstError);
  assert.equal(lane.failureWindow.stdout.split("\n")[0], firstError);
  assert.match(lane.failureWindow.stdout, /docker compose ps[\s\S]+callback state[\s\S]+network removed/);
  assert.ok(Buffer.byteLength(lane.failureWindow.stdout) >= 218_000);
  assert.doesNotMatch(lane.failureWindow.stdout, /truncated|private preamble/);
  assert.match(lane.failureWindow.stdout, /<redacted>/);
  assert.doesNotMatch(blob + JSON.stringify(lane), /fixture-value-printing-by-itself|suspicious\.fixture|ghp_01234567|should-stay-private|userinfo-credential/);
  assert.ok(Buffer.byteLength(blob) < 256 * 1024);
  assert.equal(lane.diagnosticUnavailable, undefined);
  assert.deepEqual(JSON.parse(blob).diagnostics.window0, [lane.failureWindow.stdout, lane.failureWindow.stderr]);
});

test("failure window makes UTF-8 clipping explicit in the artifact and in the inline transport", (t) => {
  const { inline, publish, request, streams } = fixture(t);
  streams(padding.repeat(2_000) + "stdout diagnostic tail\n", firstError + "\n" + "service initialization 📘\n".repeat(30_000));
  const lines = inline().trim().split("\n");
  assert.ok(lines.every((line) => Buffer.byteLength(line) <= 1750));
  const compact = parseValidationResult(lines.join("\n"), request, { managedHost: true }).lanes[0].failureWindow;
  assert.ok(compact?.stderr.startsWith(firstError));
  assert.ok(compact.stderr.endsWith(marker));
  assert.ok(compact.stdout.endsWith(marker));
  const clippedLog = parseValidationResult(lines[0].slice(0, 400), request, { managedHost: true }).lanes[0];
  assert.equal(clippedLog.failureWindow.notice, "[provider clipped the supplemental failure window]");
  const expanded = publish().lane.failureWindow;
  assert.ok(expanded.stderr.startsWith(firstError));
  assert.ok(expanded.stderr.endsWith(marker));
  assert.ok(expanded.stdout.includes("stdout diagnostic tail"));
  assert.ok(expanded.stdout.endsWith(marker));
  assert.ok(Buffer.byteLength(expanded.stderr) <= 256 * 1024);
  assert.doesNotMatch(expanded.stderr, /�/);
});

test("passing lane keeps the existing inline record and artifact shape even if it logged an error", (t) => {
  const { inline, publish, request, streams } = fixture(t);
  streams(firstError + "\n", "");
  assert.equal(parseValidationResult(inline(), request, { managedHost: true }).lanes[0].failureWindow.stdout, firstError);
  streams(firstError + "\n" + padding.repeat(1_200), "", 0);
  assert.match(inline(), /^VIBE_OUTCOMES_V1 [A-Za-z0-9+/=]+\n$/);
  const { blob, lane } = publish();
  assert.deepEqual(Object.keys(JSON.parse(blob)), ["version", "encoded"]);
  assert.equal(lane.passed, true);
  assert.equal(lane.failureWindow, undefined);
});

test("the aggregate artifact budget marks omitted failure windows without exceeding its JSON limit", async () => {
  const { boundedFailureWindows } = await import("./cloud-outcome-artifact.mjs");
  const windows = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [
    "window" + index, [firstError.repeat(10), firstError.repeat(5)],
  ]));
  const result = boundedFailureWindows(windows, 350);
  assert.equal(result.windowLimit, "[failure windows truncated]");
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 350);
  assert.ok(Object.values(result).some(window => Array.isArray(window) && window.some(channel => channel.includes(marker))));
});

test("a markerless failure carries a bounded tail beyond the short diagnostic", (t) => {
  const { publish, streams } = fixture(t);
  streams("", "old startup line\n".repeat(30_000) + "FATAL database failed\n" + padding.repeat(30) + "database teardown finished\n");
  const { lane } = publish();
  assert.match(lane.failureWindow.stderr, /FATAL database failed[\s\S]*database teardown finished[\s\S]*failure window truncated/);
  assert.ok(Buffer.byteLength(lane.failureWindow.stderr) <= 256 * 1024);
  assert.doesNotMatch(lane.stderrTail, /FATAL database failed/);
});

test("declared browser identity is redacted from streams, Playwright reports and failure lists", (t) => {
  const value = "browser-identity-marker@example.invalid";
  const { inline, publish, request, streams, playwright } = fixture(t, { FIXTURE_CONTACT: value });
  streams("the test account is " + value + "\n", "fixture rejection\n");
  playwright({ suites: [{ title: "sign-in", specs: [{ file: "browser.spec.ts", title: "signs in as " + value,
    tests: [{ status: "unexpected", results: [{ error: { message: "access denied for " + value } }] }] }] }] });
  const inlineReport = inline();
  const imported = parseValidationResult(inlineReport, request, { managedHost: true }).lanes[0];
  assert.equal(imported.stdoutTail, "the test account is <redacted>");
  const { blob, lane } = publish();
  assert.equal(lane.stdoutTail, imported.stdoutTail);
  for (const report of [JSON.parse(blob).playwrightReports, JSON.parse(blob).testFailures, lane]) {
    const serialized = JSON.stringify(report);
    assert.match(serialized, /signs in as <redacted>/);
    assert.match(serialized, /access denied for <redacted>/);
    assert.ok(!serialized.includes(value));
  }
  assert.ok(!(blob + inlineReport + JSON.stringify(imported)).includes(value));
});
