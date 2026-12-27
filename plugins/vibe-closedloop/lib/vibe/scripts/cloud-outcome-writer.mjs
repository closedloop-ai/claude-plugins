import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { markedLine, retainPrivateStream, streamMarkers } from "./cloud-private-streams.mjs";
import { jsonValueAt } from "./captured-json.mjs";
import { PLAYWRIGHT_FAILURE, PLAYWRIGHT_FILE } from "./cloud-playwright-reporter.mjs";
import { runDesktopOutcomes } from "./cloud-desktop-outcomes.mjs";
import { githubRepository } from "./github-remote.mjs";
import { e2eIdentityEnvironment } from "./cloud-e2e-identity.mjs";
import {
  announceFailureWindow,
  boundedDiagnostic,
  boundedDiagnostics,
  boundedFailureWindows,
  boundedPlaywrightReports,
  boundedTestFailures,
  checkOutcomeArtifact,
  clipFailureWindow,
  diagnosticSecrets,
  diagnosticLine,
  DIAGNOSTIC_BYTES,
  encodeOutcomes,
  FAILURE_WINDOW_BYTES,
  FAILURE_WINDOW_TRUNCATED,
  FAILURES_LABEL,
  inlineTestFailureLine,
  inlineFailureWindowLine,
  laneFailureLine,
  MAIN_SYNC_ARTIFACT,
  mergeTestFailures,
  observeProbeLine,
  probeFailureLine,
  outcomeArtifactTarget,
  outcomeDiagnosticValue,
  outcomeLine,
  inlineOutcomeChecksum,
  inlineOutcomeLimit,
  inlineMarkedStdout,
  MARKED_STDOUT_UNAVAILABLE,
  requireOutcomeCapacity,
  resultMessage,
  ARTIFACT_MARKER,
  OUTCOME_LOG_LIMIT,
  PUBLICATION_MARKER,
  PUBLICATION_DETAIL_BYTES,
  testFailureCollector,
} from "./cloud-outcome-artifact.mjs";

const deny = (message) => {
  throw new Error("cloud outcome writer: " + message);
};

/** Give filesystem failures a fixed step without relaying the path or raw OS message. */
function outcomeFileStep(step, operation) {
  try { return operation(); }
  catch (error) {
    if (!/^[A-Z][A-Z0-9_]+$/.test(error?.code ?? "")) throw error;
    const category = { EACCES: "access denied", EPERM: "access denied", ENOSPC: "disk full", ENOENT: "missing file" }[error.code] ?? "filesystem error";
    deny(`${step} failed (${category}, ${error.code})`);
  }
}
function git(...args) {
  return gitOutput(args).trim();
}
/** One git command with optional stdin, run in `cwd` (the checkout by default), its output untouched (a NUL-separated listing keeps every byte). */
function gitOutput(args, input, cwd) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      input,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      timeout: 30000,
    });
  } catch (error) {
    const command = args.find(arg => arg !== "-c" && !arg.includes("="));
    const step = { push: "pushing the result reference", "commit-tree": "writing the outcome commit",
      "hash-object": "writing the outcome blob", mktree: "writing the outcome tree", "ls-remote": "checking the result reference",
      "ls-tree": "reading the outcome parent tree", init: "creating the publication repository",
      "rev-parse": "checking checkout identity", "rev-list": "verifying the outcome parent", "diff-tree": "verifying the outcome tree",
      status: "checking checkout status", remote: "resolving the publication remote" }[command] ?? "running Git";
    const denied = /permission.*denied|access denied|not (?:authorized|allowed)|authentication failed|write access.*not granted|error: (?:403|401)\b|returned error: (?:403|401)\b/i
      .test(error.stderr ?? "");
    const category = denied ? "access denied" : error.code === "ETIMEDOUT" ? "timeout"
      : Number.isInteger(error.status) ? `Git exit ${error.status}` : "Git process failed";
    throw Object.assign(new Error(`cloud outcome writer: ${step} failed (${category})`),
      command === "push" ? { publication: denied ? "push-denied" : "push-failed" } : {});

  }
}
// Keep runner failure names and pytest's count summary even when workflow steps print a postamble.
const NAMED_FAILURE = /^(?:not ok \d+ - |[✖×]\s+(?!\d+\b)|FAIL(?:ED)?\s+|ERROR\s+)/u;
const PYTEST_SUMMARY = /^=+\s+.*\b\d+\s+(?:failed|errors?)\b.*\s+=+$/u;
const WORKFLOW_STATUS = /^CLOUD_WORKFLOW_(?:STEP|LANE) /u;
const WINDOW_ERROR = /(?:^|[\s|\]])error\s*:/iu;

/** Keep the first error and following lines. A companion stream without a marker keeps its latest output. */
function failureWindowCollector() {
  let rows = [], start = 0, bytes = 0, marked = false, clipped = false;
  return {
    add(line, discarded = false) {
      if (!marked && WINDOW_ERROR.test(line)) {
        rows = [];
        start = bytes = 0;
        clipped = false;
        marked = true;
      }
      if (discarded) clipped = true;
      if (!line || (marked && bytes >= FAILURE_WINDOW_BYTES)) {
        if (line) clipped = true;
        return;
      }
      const length = Buffer.byteLength(line) + 1;
      if (marked && bytes + length > FAILURE_WINDOW_BYTES) {
        bytes = FAILURE_WINDOW_BYTES;
        clipped = true;
        return;
      }
      rows.push(line);
      bytes += length;
      while (!marked && bytes > FAILURE_WINDOW_BYTES) {
        bytes -= Buffer.byteLength(rows[start++]) + 1;
        clipped = true;
      }
      if (start > 1024) {
        rows = rows.slice(start);
        start = 0;
      }
    },
    report() {
      if (!marked && clipped) {
        const limit = FAILURE_WINDOW_BYTES - Buffer.byteLength(FAILURE_WINDOW_TRUNCATED) - 1;
        while (bytes > limit && start < rows.length) bytes -= Buffer.byteLength(rows[start++]) + 1;
      }
      return { text: clipFailureWindow(rows.slice(start).join("\n"), FAILURE_WINDOW_BYTES, clipped) };
    },
  };
}

/** Prefer recognized failures. Otherwise keep as many of the latest output lines as the channel can hold. */
function streamDiagnostic(named, summary, tail) {
  if (named.length || summary) return boundedDiagnostic([summary, ...named].filter(Boolean).join("\n"));
  let excerpt = "";
  for (const line of tail.reverse()) {
    const candidate = excerpt ? `${line}\n${excerpt}` : line;
    if (Buffer.byteLength(candidate) > DIAGNOSTIC_BYTES) break;
    excerpt = candidate;
  }
  return excerpt;
}

/** Summaries from runners that report collected cases, excluding suite and file totals. */
export function reportedTestCounts(line) {
  const text = stripVTControlCharacters(line).trim();
  const vitest = /^Tests\s+(.*)$/.exec(text);
  const pytest = /^=+\s+(.+?)\s+=+$/.exec(text);
  const playwright = /^\d+ (?:passed|failed|skipped|did not run|flaky)(?:\s|$)/.test(text);
  if (/^(?:no tests ran|no tests collected)\b/i.test(pytest?.[1] ?? text)) {
    return { passed: 0, failed: 0, skipped: 0 };
  }
  if (!vitest && !pytest && !playwright) return null;
  const summary = vitest?.[1] ?? pytest?.[1] ?? text;
  const counts = { passed: 0, failed: 0, skipped: 0 };
  let found = false;
  for (const [, count, status] of summary.matchAll(/\b(\d+) (passed|failed|skipped|did not run|flaky|deselected)\b/g)) {
    found = true;
    counts[status === "flaky" ? "passed" : status === "did not run" || status === "deselected" ? "skipped" : status] += Number(count);
  }
  return found ? counts : null;
}

const STRUCTURED_LINE_BYTES = 64 * 1024;
function jsonStringEnd(source, start) {
  const token = /[^"\\\x00-\x1f]+|\\(?:["\\/bfnrt]|u[\da-fA-F]{4})/y;
  let end = start;
  token.lastIndex = start;
  while (token.test(source)) end = token.lastIndex;
  return end;
}

/** Recover the case and the complete portion of the first error from an oversized reporter row. */
function clippedPlaywrightEvent(source, secrets) {
  const prefix = PLAYWRIGHT_FAILURE + '{"title":"';
  if (!source.startsWith(prefix)) return null;
  const titleEnd = jsonStringEnd(source, prefix.length);
  const separator = '","error":"';
  if (!source.startsWith(separator, titleEnd)) return null;
  const errorStart = titleEnd + separator.length;
  const errorEnd = jsonStringEnd(source, errorStart);
  const error = JSON.parse('"' + source.slice(errorStart, errorEnd) + '"');
  // The final token might have been cut inside a URL or a known secret. Keep enough
  // lookahead for literal secrets before emitting any prefix of the redacted error.
  let safeEnd = error.length;
  while (safeEnd && !/\s/.test(error[safeEnd - 1])) safeEnd--;
  const complete = error.slice(0, safeEnd);
  const longestSecret = secrets.reduce((max, secret) => Math.max(max, Buffer.byteLength(secret)), 0);
  const available = Buffer.byteLength(complete) - longestSecret;
  const safe = available > 0 ? boundedDiagnostic(complete, secrets, Math.min(available, DIAGNOSTIC_BYTES)) : "";
  return {
    title: JSON.parse('"' + source.slice(prefix.length, titleEnd) + '"'),
    error: safe || "[first error exceeded the diagnostic limit]",
  };
}

function checkedStream(file, probe, commit, frozenLane, secrets = null, countTests = false) {
  const fd = outcomeFileStep("opening a private lane stream", () => openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW)),
    sum = createHash("sha256"),
    buffer = Buffer.alloc(65536);
  let bytes = 0,
    line = "",
    discard = false,
    frozen;
  const evidence={};
  let failures = "", summary = "";
  const named = [], tail = [];
  const tests = secrets ? testFailureCollector() : null;
  const window = secrets ? failureWindowCollector() : null;
  function consume(final) {
    if (countTests && !discard) {
      const counts = reportedTestCounts(Buffer.from(final, "latin1").toString("utf8"));
      if (counts) {
        evidence.counts ??= { passed: 0, failed: 0, skipped: 0 };
        for (const key of Object.keys(counts)) evidence.counts[key] += counts[key];
      }
    }
    if (secrets) {
      const source = discard && !final ? "[output line exceeded the diagnostic limit]" : Buffer.from(final, "latin1").toString("utf8");
      // File progress is collected as data. It must not displace the lane's own last lines.
      if (!discard && source.startsWith(PLAYWRIGHT_FILE)) return tests.add(boundedDiagnostic(source, secrets, 4096));
      const event = !source.startsWith(PLAYWRIGHT_FAILURE) ? null : discard
        ? clippedPlaywrightEvent(source, secrets)
        : jsonValueAt(source, PLAYWRIGHT_FAILURE.length);
      const eventFields = event && typeof event.title === "string" && typeof event.error === "string"
        ? Object.fromEntries(["title", "error"].map(key => [key, boundedDiagnostic(event[key], secrets, 64 * 1024)]))
        : null;
      const boundedFields = eventFields && Object.fromEntries(Object.entries(eventFields)
        .map(([key, value]) => [key, boundedDiagnostic(value)]));
      const sanitized = boundedFields ? PLAYWRIGHT_FAILURE + JSON.stringify(boundedFields)
        : source.startsWith(PLAYWRIGHT_FAILURE) ? "[incomplete Playwright diagnostic]"
          : boundedDiagnostic(source, secrets, FAILURE_WINDOW_BYTES).trimEnd();
      const clipped = discard || (boundedFields
        ? Object.keys(boundedFields).some(key => boundedFields[key] !== eventFields[key])
        : Buffer.byteLength(source) > DIAGNOSTIC_BYTES);
      if (!WORKFLOW_STATUS.test(sanitized)) window.add(sanitized, discard);
      const clean = boundedDiagnostic(sanitized).trim();
      tests.add(boundedFields ? sanitized : clean, clipped);
      if (PYTEST_SUMMARY.test(clean)) summary = clean;
      else if (clean && !WORKFLOW_STATUS.test(clean)) {
        const kept = NAMED_FAILURE.test(clean) ? named : tail;
        kept.push(clean);
        if (kept.length > 4) kept.shift();
      }
    }
    if (discard) return;
    if (frozenLane) {
      const match = /^FROZEN PASS (\d+) files (\d+) stories inputs ([0-9a-f]{16})$/.exec(final);
      const block = /^FROZEN BLOCK (\d+) stories:/.exec(final);
      const verdict = match
        ? { verdict: 1, files: Number(match[1]), stories: Number(match[2]), inputs: match[3] }
        : block
          ? { verdict: 2, stories: Number(block[1]) }
          : final.startsWith("FROZEN ERROR ")
            ? { verdict: 3 }
            : final.startsWith("FROZEN BUSY ")
              ? { verdict: 4 }
              : final.startsWith("CLOUD_FROZEN_UNAVAILABLE:")
                ? { verdict: 5 }
                : null;
      if (verdict) {
        if (frozen) deny("duplicate frozen output");
        frozen = verdict;
      }
    }
    if (probe) {
      observeProbeLine(evidence,final,commit);
      // Lines are read as latin1 for hashing; the probe wrote this one as UTF-8.
      if (final.startsWith(FAILURES_LABEL + " ")) failures += Buffer.from(final, "latin1").toString("utf8") + "\n";
    }
  }
  try {
    if (!fstatSync(fd).isFile()) deny("expected regular stream");
    for (let n; (n = outcomeFileStep("reading a private lane stream", () => readSync(fd, buffer, 0, buffer.length, null))) !== 0; ) {
      const data = buffer.subarray(0, n);
      sum.update(data);
      bytes += n;
      if (probe || frozenLane || secrets || countTests)
        for (const part of data.toString("latin1").split(/(\n)/)) {
          if (part === "\n") {
            consume(line);
            line = "";
            discard = false;
          } else if (!discard) {
            // A structured reporter error can include the assertion's full diff. Decode and redact it
            // before truncating its fields, while keeping a fixed bound on retained raw output.
            const prefix = line.slice(0, PLAYWRIGHT_FAILURE.length) +
              part.slice(0, Math.max(0, PLAYWRIGHT_FAILURE.length - line.length));
            const structured = secrets && prefix.startsWith(PLAYWRIGHT_FAILURE);
            const limit = structured ? STRUCTURED_LINE_BYTES : 4096;
            if (line.length + part.length > limit) {
              discard = true;
              line = structured ? line + part.slice(0, limit - line.length) : "";
            } else line += part;
          }
        }
    }
    if (probe || frozenLane || secrets || countTests) consume(line);
  } finally {
    closeSync(fd);
  }
  return {
    stream: { file, bytes, sha256: sum.digest("hex") },
    ...(frozen ? { frozen } : {}),
    ...(failures ? { failures } : {}),
    ...(secrets ? { diagnostic: streamDiagnostic(named, summary, tail), window: window.report(), tests: tests.report() } : {}),
    ...evidence,
  };
}
/** Pin the pnpm wrapper's combined output with an owned hard link before hashing the actual bytes. */
export function retainedContainerStream(directory,index,status) {
  return retainedContainerOutput(directory, index, status).stream;
}

function retainedContainerOutput(directory,index,status,secrets) {
  const fd=openSync(path.join(directory,index+".stdout"),constants.O_RDONLY|constants.O_NOFOLLOW);
  let summary;
  try{
    const st=fstatSync(fd);
    if(!st.isFile() || st.size>400) deny("invalid pnpm wrapper summary");
    summary=outcomeFileStep("reading the combined lane summary", () => readFileSync(fd,"utf8"));
  }finally{closeSync(fd)}
  // The wrapper names its log and exit file before the lane runs, so a backgrounded lane can be polled; both name one directory.
  const match=/^(?:started log=(\/tmp\/vibe-lane\.[A-Za-z0-9]{8})\/output\.log exit-file=(\/tmp\/vibe-lane\.[A-Za-z0-9]{8})\/exit\n)?exit=(\d+) log=(\/tmp\/vibe-lane\.[A-Za-z0-9]{8}\/output\.log)\n?$/.exec(summary);
  if(!match || String(status)!==match[3] || (match[1] && (match[1]!==match[2] || match[1]+"/output.log"!==match[4]))) deny("pnpm wrapper exit or private locator differs");
  const file=match[4],sourceDir=path.dirname(file);
  const [parent, source] = outcomeFileStep("checking the combined lane stream", () => [lstatSync(sourceDir), lstatSync(file)]);
  if(!parent.isDirectory() || !source.isFile() || [parent,source].some(st=>st.uid!==process.getuid() || (st.mode&0o077)!==0)) deny("pnpm output is not an owned private file");
  const target=path.join(directory,index+".combined");
  outcomeFileStep("retaining the combined lane stream", () => {
    try { linkSync(file, target); } catch (error) { if (error.code !== "EEXIST") throw error; }
  });
  const linked = outcomeFileStep("checking the retained lane stream", () => lstatSync(target));
  if(!linked.isFile() || linked.dev!==source.dev || linked.ino!==source.ino) deny("combined output identity changed");
  return checkedStream(target,false,undefined,false,secrets);
}

/** Project a private Playwright JSON report onto names, counts and first errors. */
function playwrightEvidence(file, secrets) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 32 * 1024 * 1024) return null;
    const report = JSON.parse(readFileSync(fd, "utf8"));
    if (!Array.isArray(report.suites)) return null;
    const clean = value => boundedDiagnostic(value, secrets);
    const counts = report.stats ?? {};
    const countsAvailable = ["expected", "unexpected", "flaky", "skipped"].every(key => Number.isSafeInteger(counts[key]) && counts[key] >= 0);
    const failures = [];
    let truncated = false, failed = 0;
    const pending = report.suites.map(suite => ({ suite, parents: [] })).reverse();
    while (pending.length) {
      const { suite, parents } = pending.pop();
      const titles = [...parents, suite.title].filter(Boolean);
      for (const spec of Array.isArray(suite.specs) ? suite.specs : []) {
        for (const test of Array.isArray(spec.tests) ? spec.tests : []) {
          if (test.status !== "unexpected") continue;
          failed++;
          if (failures.length === 96) { truncated = true; continue; }
          const error = (test.results ?? []).find(result => result.error || result.errors?.length);
          const first = error?.errors?.[0] ?? error?.error;
          failures.push({ test: clean([test.projectName && `[${test.projectName}]`, spec.file, ...titles.filter(title => title !== spec.file), spec.title].filter(Boolean).join(" › ")),
            ...(first?.message ? { error: clean(first.message) } : {}) });
        }
      }
      if (Array.isArray(suite.suites)) for (const child of [...suite.suites].reverse()) pending.push({ suite: child, parents: titles });
    }
    return { failed: countsAvailable ? counts.unexpected : failed, total: countsAvailable ?
      counts.expected + counts.unexpected + counts.flaky + counts.skipped : null, truncated, partial: false, failures };
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Read only fixed private stream files and carry bounded, redacted diagnostics from failed lanes. */
export function machineOutcomes(spec, directory) {
  let failures = "";
  const codex = spec.provider === "codex";
  // The local caller accepts this transport only after its configured cloud task completes.
  if (
    (codex ? !/^[0-9a-f]{40}$/.test(spec.tree ?? "") || git("rev-parse", "HEAD^{tree}") !== spec.tree
      : process.env.CLAUDE_CODE_REMOTE !== "true") ||
    git("rev-parse", "HEAD") !== spec.commit ||
    githubRepository(git("remote", "get-url", "origin"))?.toLowerCase() !== spec.repository.toLowerCase()
  )
    deny("unverified cloud checkout");
  if (git("status", "--porcelain")) deny("checkout has tracked or untracked changes");
  const parent = path.dirname(directory);
  const gitPrivate = codex && parent === realpathSync(git("rev-parse", "--absolute-git-dir"));
  if (
    directory !== outcomeFileStep("resolving the private stream directory", () => realpathSync(directory)) ||
    (!gitPrivate && parent !== realpathSync(tmpdir())) ||
    !/^vibe-lane-results-[a-zA-Z0-9]{6}$/.test(path.basename(directory))
  )
    deny("invalid session-private stream directory");
  const dir = outcomeFileStep("checking the private stream directory", () => lstatSync(directory));
  if (!dir.isDirectory() || (dir.mode & 0o077) !== 0 || dir.uid !== process.getuid())
    deny("stream directory permissions or owner differ");
  requireOutcomeCapacity(spec.names.length, spec.artifact, [], inlineOutcomeLimit(spec));
  const records = [];
  const streams = {};
  const markers = streamMarkers(spec.streamMarkers);
  let markedStdout;
  if (codex && markers.length && spec.names.length !== 1) deny("inline marked stdout requires one lane");
  const diagnostics = {};
  const failureWindows = {};
  const testFailures = {};
  const playwrightReports = {};
  const secrets = diagnosticSecrets();
  const lanes = spec.names.map((name, index) => {
    const file = path.join(directory, index + ".json"),
      fd = outcomeFileStep("opening lane outcome metadata", () => openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW));
    let rec;
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > 1024 * 1024) deny("invalid outcome metadata size");
      rec = JSON.parse(outcomeFileStep("reading lane outcome metadata", () => readFileSync(fd, "utf8")));
    } finally {
      closeSync(fd);
    }
    if (rec.name !== name)
      deny(`lane ${index} expected name=${outcomeDiagnosticValue(name)}; received name=${outcomeDiagnosticValue(rec.name)}`);
    if (rec.exitCode === null && !rec.notRun) deny(`lane ${index} is missing its recorded status`);
    records.push(rec);
    const timedOut = rec.exitCode === 124 && rec.diagnosis?.startsWith("ETIMEDOUT:") && Number.isSafeInteger(rec.seconds) && rec.seconds >= 0;
    const evidence = { exitCode: rec.exitCode, diagnosis: rec.diagnosis, privateStreams: {}, ...(timedOut ? { timeoutSeconds: rec.seconds, timeoutBudgetSeconds: rec.timeoutBudgetSeconds } : {}) };
    const capture = codex || index !== spec.probe && rec.exitCode !== 0
      ? [...secrets, ...Object.values(e2eIdentityEnvironment(spec.identity?.[index] ?? []))
        .flatMap(value => value.split(/[\r\n]+/)).filter(Boolean)].sort((a, b) => b.length - a.length) : null;
    const tails = {};
    const windows = {};
    const streamTests = {};
    const runnerCounts = [];
    for (const ch of ["stdout", "stderr"]) {
      const read = checkedStream(
        path.join(directory, index + "." + ch),
        ch === "stdout" && index === spec.probe,
        spec.commit,
        spec.frozen?.includes(index),
        capture,
        rec.exitCode === 0 && !spec.frozen?.includes(index) && index !== spec.probe,
      );
      if (read.counts) runnerCounts.push(read.counts);
      if (read.frozen) evidence.frozen = read.frozen;
      if (read.failures) failures = probeFailureLine(read.failures, { redact: (value) => boundedDiagnostic(value, secrets) });
      evidence.privateStreams[ch] = read.stream;
      tails[ch] = read.diagnostic ?? "";
      windows[ch] = read.window;
      streamTests[ch] = read.tests;
      if (read.checks) evidence.checks = read.checks;
      if (read.nodeMajor) evidence.nodeMajor = read.nodeMajor;
      if (read.e2eIdentity) evidence.e2eIdentity = read.e2eIdentity;
      if (read.capabilities) evidence.capabilities = read.capabilities;
    }
    if (spec.combined?.includes(index) && rec.exitCode !== null) {
      const retained = retainedContainerOutput(directory, index, rec.exitCode, capture);
      evidence.privateStreams.stdout = retained.stream;
      tails.stdout = retained.diagnostic ?? "";
      windows.stdout = retained.window;
      streamTests.stdout = retained.tests;
    }
    const laneKey = "lane" + index;
    if (runnerCounts.length && runnerCounts.every(({ passed, failed }) => passed === 0 && failed === 0)) {
      const skipped = runnerCounts.reduce((sum, counts) => sum + counts.skipped, 0);
      evidence.exitCode = null;
      tails.stderr = `CLOUD_NO_TESTS: no tests ran (${skipped} skipped)`;
    } else if (rec.exitCode === null && rec.notRun) {
      tails.stderr = boundedDiagnostic(rec.notRun, capture ?? secrets);
    }
    if (spec.artifact && spec.probe !== index) {
      streams[laneKey] = Object.fromEntries(Object.entries(evidence.privateStreams).map(([channel, stream]) => [
        channel, retainPrivateStream(stream, { markers, secrets: capture ?? secrets, count: spec.names.length }),
      ]));
    }
    if (codex && markers.length && rec.exitCode !== null) {
      const retained = retainPrivateStream(evidence.privateStreams.stdout, { markers, secrets: capture ?? secrets });
      const section = marker => {
        const part = retained.sections?.find(({ name }) => name === marker.name);
        const text = Buffer.from(part?.data ?? retained.data, "base64").toString("utf8");
        const line = markedLine(text, marker);
        return line === null ? "" : [marker.start, line, marker.end].join("\n");
      };
      const text = markers.map(section).filter(Boolean).join("\n");
      if (text) markedStdout = inlineMarkedStdout(text);
      else if (retained.truncated) deny(`${MARKED_STDOUT_UNAVAILABLE}: the marked section did not fit in the retained stream`);
    }
    const playwright = capture ? [0, 1].map(position => playwrightEvidence(path.join(directory, `${index}.playwright-${position}.json`), capture)) : [];
    if (playwright.some(Boolean)) playwrightReports[laneKey] = playwright;
    const failedTests = mergeTestFailures([...Object.values(streamTests), ...playwright], rec.exitCode === null || timedOut);
    if (failedTests) testFailures["lane" + index] = failedTests;
    // This managed-runner diagnostic is more specific than named test failures in the surrounding output.
    if (capture && typeof rec.diagnosis === "string" && rec.diagnosis.startsWith("CLOUD_EXEC_FORMAT: ")) {
      tails.stderr = boundedDiagnostic(rec.diagnosis, capture);
    }
    if (capture && Number.isInteger(rec.seconds) && (rec.exitCode === null || rec.diagnosis?.startsWith("ETIMEDOUT:") || rec.signal)) {
      const elapsed = "Elapsed: " + (rec.elapsedLowerBound ? "at least " : "") + rec.seconds + " s";
      tails.stderr = boundedDiagnostic([rec.signal || rec.notRun || rec.diagnosis, elapsed, tails.stderr].filter(Boolean).join("\n"), capture);
    }
    if (capture && !tails.stdout && !tails.stderr) {
      tails.stderr = boundedDiagnostic(rec.stderrTail || rec.stdoutTail || rec.notRun || rec.diagnosis ||
        `Process exited ${rec.exitCode} without stdout or stderr`, capture);
    }
    if (Object.values(windows).some((window) => window?.text)) {
      failureWindows["window" + index] = [windows.stdout?.text ?? "", windows.stderr?.text ?? ""];
      if (spec.artifact) tails.stderr = boundedDiagnostic(
        "[expanded failure window in outcome artifact]\n" + tails.stderr, secrets);
    }
    if (tails.stdout || tails.stderr) diagnostics[laneKey] = [tails.stdout, tails.stderr];
    if (spec.frozen?.includes(index) && rec.exitCode === 0 && evidence.frozen?.verdict !== 1)
      deny("missing successful frozen verdict");
    return evidence;
  });
  return { encoded: encodeOutcomes({ ...spec, directory: (gitPrivate ? ".git/" : "/tmp/") + path.basename(directory), host: hostname(), lanes }),
    failures: failures || laneFailureLine(records),
    diagnostics: { ...boundedDiagnostics(diagnostics), ...boundedFailureWindows(failureWindows) },
    testFailures: boundedTestFailures(testFailures), playwrightReports: boundedPlaywrightReports(playwrightReports), streams, markedStdout };
}
/**
 * A new bare repository with no hooks installed (`--template=` copies none) that reads the checkout's objects through
 * alternates, so the outcome commit is built and pushed where no repository hook runs. The checkout's own hooks are
 * left in place, never skipped: a husky checkout's pre-commit hook reformatted the outcome JSON
 * (cse_0197q2891MvvUQ4Hom1yiDzK), and its pre-push gate refuses a pushed commit that is not HEAD (team-lead ruling (b),
 * 8:55 PM CST). A full clone of a shallow checkout would copy every object; this borrows them. The push sends only the
 * outcome commit, since the remote already holds the validated commit (a shallow checkout needs no shallow list here).
 */
function hookFreeRepository() {
  const common = path.resolve(git("rev-parse", "--git-common-dir"));
  const directory = outcomeFileStep("creating the private publication directory", () =>
    mkdtempSync(path.join(realpathSync(tmpdir()), "vibe-outcomes-publish-")));
  try {
    git("init", "--quiet", "--bare", "--template=", directory);
    outcomeFileStep("configuring the private publication object store", () => {
      mkdirSync(path.join(directory, "objects", "info"), { recursive: true });
      writeFileSync(path.join(directory, "objects", "info", "alternates"), path.join(common, "objects") + "\n");
    });
    return directory;
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Push one file as a one-file child commit of `parent` to its own fresh result ref. The commit is built with plumbing
 * (hash-object, mktree, commit-tree) in a hook-free repository (hookFreeRepository) and pushed from there to the
 * checkout's own push URL, so no hook of the checkout runs and none is bypassed. The checkout's HEAD, index, working
 * tree and object store stay as they were; `status` is the only state its files may be in.
 */
function publishFile(artifact, parent, bytes, message, status = "") {
  const ref = "refs/heads/" + artifact.branch;
  if (git("ls-remote", "--refs", "origin", ref))
    deny("result reference already exists for " + outcomeArtifactTarget(artifact) + "; authorize a new proof ref");
  const url = git("remote", "get-url", "--push", "origin");
  const publisher = hookFreeRepository();
  try {
    const at = (...args) => gitOutput(args, undefined, publisher).trim();
    const entries = gitOutput(["ls-tree", "-z", parent], undefined, publisher);
    if (entries.split("\0").some((entry) => entry.slice(entry.indexOf("\t") + 1) === artifact.path))
      deny("outcome file already exists in the validated commit for " + outcomeArtifactTarget(artifact));
    const blob = gitOutput(["hash-object", "-w", "--stdin"], bytes, publisher).trim();
    const tree = gitOutput(["mktree", "-z"], entries + "100644 blob " + blob + "\t" + artifact.path + "\0", publisher).trim();
    const child = at("-c", "user.name=Validation outcomes", "-c", "user.email=validation@fixture.invalid",
      "commit-tree", tree, "-p", parent, ...message.flatMap((paragraph) => ["-m", paragraph]));
    if (
      at("rev-list", "--parents", "-n", "1", child) !== child + " " + parent ||
      at("diff-tree", "--no-commit-id", "--name-only", "-r", child) !== artifact.path ||
      git("status", "--porcelain") !== status
    )
      deny("unexpected outcome parent, tree or status for " + outcomeArtifactTarget(artifact));
    at("push", "--porcelain", "--force-with-lease=" + ref + ":", url, child + ":" + ref);
    if (git("ls-remote", "--refs", "origin", ref).split(/\s+/)[0] !== child)
      throw Object.assign(new Error("cloud outcome writer: result reference was not verified at the outcome commit for " + outcomeArtifactTarget(artifact)), { publication: "push-failed" });
    return child;
  } finally {
    rmSync(publisher, { recursive: true, force: true });
  }
}

/** Publish only the sanitized outcome document to its expressly requested fresh result ref. */
export function publishOutcomes(artifact, parent, encoded, diagnostics, failures, playwright, streams = {}, stop) {
  checkOutcomeArtifact({ resultArtifact: artifact }, { required: true });
  const safe = { ...boundedDiagnostics(diagnostics), ...boundedFailureWindows(diagnostics) };
  const tests = boundedTestFailures(failures);
  const reports = boundedPlaywrightReports(playwright);
  const bytes = JSON.stringify({ version: 1, encoded, ...(Object.keys(safe).length ? { diagnostics: safe } : {}),
    ...(Object.keys(tests).length ? { testFailures: tests } : {}),
    ...(Object.keys(reports).length ? { playwrightReports: reports } : {}),
    ...(Object.keys(streams).length ? { streams } : {}), ...(stop ? { stop } : {}) }) + "\n",
    hash = createHash("sha256").update(bytes).digest("hex");
  const child = publishFile(artifact, parent, bytes, ["chore(vibe): record validation outcomes"]);
  return ARTIFACT_MARKER + " " + child + ":" + hash;
}

/**
 * Publish the report that a main sync wrote into its checkout, byte for byte, then remove it. The checkout's hooks can
 * repeat a check that failed in the sync, so a commit there could lose the report of that failure.
 * It takes no other file and no branch outside proof/.
 */
function publishReport(branch, commit, requestKey) {
  if (!/^proof\/[\w.-]+$/.test(branch ?? "") || branch.includes("..") || !/^[0-9a-f]{40}$/.test(commit ?? "") || !/^[0-9a-f]{64}$/.test(requestKey ?? ""))
    deny("a main sync report needs its own proof/<name> branch, the validated commit and its request key");
  if (process.env.CLAUDE_CODE_REMOTE !== "true" || git("rev-parse", "HEAD") !== commit) deny("unverified cloud checkout");
  const artifact = { path: MAIN_SYNC_ARTIFACT, branch };
  const bytes = outcomeFileStep("reading the report", () => {
    if (!lstatSync(artifact.path).isFile()) deny("the report is not a regular file");
    return readFileSync(artifact.path);
  });
  try { JSON.parse(bytes.toString("utf8")); } catch { deny("the report is not JSON"); }
  const child = publishFile(artifact, commit, bytes, resultMessage(requestKey), "?? " + artifact.path);
  rmSync(artifact.path);
  return { ...artifact, commit: child, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/** Keep authored errors within the outcome diagnostic budget and hide raw Git and filesystem errors. */
export function outcomeErrorMessage(error, limit) {
  const message = String(error.message);
  return /^(cloud outcome writer:|cloud validation outcome )/.test(message)
    ? boundedDiagnostic(message, diagnosticSecrets(), limit)
    : error.code && /^[A-Z][A-Z0-9_]+$/.test(error.code)
      ? `cloud outcome writer: reading or retaining private lane evidence failed (${error.code})`
      : "cloud outcome writer: invalid private lane evidence; inspect the session privately";
}

function desktopStreams(spec, encoded, phase) {
  if (process.env.CLAUDE_CODE_REMOTE !== "true" || process.platform !== "linux" ||
      git("rev-parse", "HEAD") !== spec.commit ||
      githubRepository(git("remote", "get-url", "origin"))?.toLowerCase() !== spec.repository.toLowerCase() ||
      git("status", "--porcelain")) deny("unverified Desktop cloud checkout");
  const plan = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  const last = plan.length - 1;
  // A split proof is its setup lanes, then the one mutation lane.
  if (phase && (!["mutant", "restored"].includes(phase) || !/^[a-f0-9]{64}$/.test(spec.key) ||
      !plan[last]?.desktopMutation || plan[last].desktopMutationBudget?.length !== 2 ||
      plan.slice(0, last).some(lane => !lane.prerequisite || lane.desktopMutation))) deny("invalid Desktop mutation phase");
  const root = realpathSync(tmpdir());
  const pointer = phase && path.join(git("rev-parse", "--absolute-git-dir"), `vibe-desktop-${spec.key}.json`);
  const saved = phase === "restored" && JSON.parse(readFileSync(pointer, "utf8"));
  if (phase === "mutant" && existsSync(pointer)) deny("the Desktop mutant phase already ran");
  if (phase === "restored" && (!/^vibe-lane-results-[a-zA-Z0-9]{6}$/.test(saved?.directory) || saved.plan !== encoded)) {
    deny("Desktop phase differs from its private checkpoint");
  }
  const directory = saved ? path.join(root, saved.directory)
    : outcomeFileStep("creating the private Desktop stream directory", () => mkdtempSync(path.join(root, "vibe-lane-results-")));
  const stop = saved?.finished ? saved.stop : runDesktopOutcomes(spec, plan, directory, { phase });
  if (phase === "mutant") {
    const finished = existsSync(path.join(directory, `${last}.json`));
    writeFileSync(pointer, JSON.stringify({ directory: path.basename(directory), plan: encoded, finished, stop }), { mode: 0o600, flag: "wx" });
    console.log("Desktop mutant call finished. Run the supplied restored call to publish the combined outcome.");
    return null;
  }
  if (pointer) {
    unlinkSync(pointer);
    // A root session's mutant call lets the proof's own user pass through this directory, and the reporter reads only a private one.
    chmodSync(directory, 0o700);
  }
  return { directory, stop };
}

function main() {
  if (process.argv[2] === "--report") {
    try { console.log(JSON.stringify(publishReport(...process.argv.slice(3)))); }
    catch (error) {
      process.stderr.write(outcomeErrorMessage(error) + ". The report was not published.\n");
      process.exitCode = 1;
    }
    return;
  }
  try {
    const spec = JSON.parse(Buffer.from(process.argv[2], "base64url").toString("utf8"));
    let directory = process.argv[3], stop;
    if (directory === "--desktop") {
      const desktop = desktopStreams(spec, process.argv[4], process.argv[5]);
      if (!desktop) return;
      ({ directory, stop } = desktop);
    }
    const { encoded, failures, diagnostics, testFailures, playwrightReports, streams, markedStdout } = machineOutcomes(spec, directory);
    let line = outcomeLine(encoded);
    let publication = "";
    if (spec.artifact) {
      try { line = publishOutcomes(spec.artifact, spec.commit, encoded, diagnostics, testFailures, playwrightReports, streams, stop); }
      catch (error) {
        publication = `${PUBLICATION_MARKER} ${error.publication ?? "publication-failed"}`;
        // Git's denial category is the diagnostic. Its raw output may contain credentials.
        publication += " " + JSON.stringify(outcomeErrorMessage(error, PUBLICATION_DETAIL_BYTES - 60) +
          (line.length > OUTCOME_LOG_LIMIT ? ". Lane outcomes were not published." : ". Lane outcomes are in the inline receipt."));
      }
    }
    if (publication && line.length > OUTCOME_LOG_LIMIT) {
      process.stdout.write(publication + "\n");
      process.exitCode = 1;
    } else {
      const inline = !spec.artifact || publication;
      const tests = inline && inlineTestFailureLine(testFailures, encoded);
      // Preserve the preflight receipt's dedicated diagnostic and lane isolation.
      // Expanded windows for that run remain available in its artifact.
      const window = inline && !failures && inlineFailureWindowLine(diagnostics, encoded);
      line = announceFailureWindow(line, window);
      const budget = 1750 - Buffer.byteLength([line, failures, publication].join(" "));
      const detail = inline && diagnosticLine(diagnostics, budget, { attached: true });
      // Keep ordinary lane excerpts on the required result line. Probe and preflight failures keep their existing line.
      const record = [line, detail, publication].filter(Boolean).join(" ");
      const report = [record, tests, failures, window, markedStdout].filter(Boolean).join("\n");
      const checksum = spec.provider === "codex" ? inlineOutcomeChecksum(encoded, spec.tree, report) : null;
      process.stdout.write([report, checksum].filter(Boolean).join("\n") + "\n");
    }
  } catch (e) {
    process.stderr.write(outcomeErrorMessage(e) + ". Lane outcomes were not recorded.\n");
    process.exitCode = 1;
  }
}

// Node resolves links in import.meta.url, not in argv: a checkout reached through a link would otherwise run nothing and exit 0.
if (existsSync(process.argv[1] ?? "") && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
