import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { desktopLaneSeconds, desktopStop, runDesktopOutcomes } from "./cloud-desktop-outcomes.mjs";
import { INTERRUPTED_LANE, readHostLaneProgress } from "./cloud-host-lifecycle.mjs";
import { markedLine, materializePrivateStreams, retainPrivateStream } from "./cloud-private-streams.mjs";
import { unfinishedValidation } from "./cloud-worker.mjs";

test("the Desktop supervisor retains completed and interrupted lanes when the Electron step stops", t => {
  const directory = mkdtempSync(path.join(tmpdir(), "desktop-outcomes-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const key = "a".repeat(64);
  const names = ["passing", "failing", "interrupted", "unstarted"];
  const lanes = names.map(name => ({ name, command: name }));
  const lines = [];
  let calls = 0;
  runDesktopOutcomes({ key, names }, lanes, directory, {
    run: (binary, args, options) => {
      assert.equal(binary, "timeout");
      assert.equal(args.at(-1), names[calls]);
      if (++calls === 3) writeSync(options.stdio[2], "CLOUD_E2E_STEP Run Electron e2e\n");
      return { status: [0, 2, 124][calls - 1] };
    },
    now: () => 1000, emit: line => lines.push(line),
  });
  assert.equal(calls, 3);
  const records = names.map((_, index) => JSON.parse(readFileSync(path.join(directory, `${index}.json`), "utf8")));
  assert.deepEqual(records.map(({ exitCode }) => exitCode), [0, 2, null, null]);
  assert.equal(records[2].diagnosis, INTERRUPTED_LANE);
  const text = lines.join("\n");
  const stop = desktopStop(text, key);
  assert.deepEqual(stop, { lane: "interrupted", step: "Run Electron e2e", reason: "execution deadline" });
  assert.deepEqual(unfinishedValidation({ lanes }, lanes, readHostLaneProgress(text, key, lanes), stop), {
    stop, knownLanes: [{ name: "passing", exitCode: 0 }, { name: "failing", exitCode: 2 }],
    retryLanes: ["interrupted", "unstarted"],
  });
});

test("a Desktop mutation uses the declared deadline and separates executions that do not fit one call", async t => {
  const { cloudMutationLane } = await import("./cloud-mutation-proof.mjs");
  const directory = mkdtempSync(path.join(tmpdir(), "vibe-lane-results-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const lane = { name: "one-case", command: "pnpm test:e2e" };
  const commit = "a".repeat(40);
  const tree = "b".repeat(40);
  const spec = { key: "c".repeat(64), names: [lane.name] };
  const input = { binding: { sessionId: "desktop-case", head: commit, tree }, case: { command: lane.command, timeoutSeconds: 1100 } };
  const resolved = expectedMinutes => cloudMutationLane(lane, input, {
    commit, tree, tools: ".", desktop: "owned CI command", expectedMinutes,
  });
  const serial = resolved(38);
  assert.deepEqual(serial.desktopMutationBudget, [2280]);
  const plan = value => [{ ...value, command: value.cloudE2E }];
  const calls = [];
  const options = { now: () => 1000, emit() {}, run: (_binary, argv) => { calls.push(argv); return { status: 0 }; } };
  const serialDir = mkdtempSync(path.join(tmpdir(), "desktop-serial-"));
  t.after(() => rmSync(serialDir, { recursive: true, force: true }));
  runDesktopOutcomes(spec, plan(serial), serialDir, options);
  assert.equal(calls[0][1], "2280s");
  const split = plan(resolved(50));
  assert.deepEqual(split[0].desktopMutationBudget, [1900, 1100]);
  runDesktopOutcomes(spec, split, directory, { ...options, phase: "mutant" });
  runDesktopOutcomes(spec, split, directory, { ...options, phase: "restored" });
  assert.deepEqual(calls.slice(1).map(args => [args[1], args.at(-1).split(" ").at(-2)]), [["1900s", "mutant"], ["1100s", "restored"]]);
  assert.throws(() => resolved(92), /5520 seconds.*4620 seconds total.*2310 seconds per call/);
});

test("ISS-16211 AC-10 a Desktop lane's deadline follows its expected minutes, from the default up to one call's limit", t => {
  assert.deepEqual([undefined, 3, 15, 38.5, 60, Infinity, "15"].map(desktopLaneSeconds), [510, 510, 900, 2310, 2310, 510, 510]);
  const limit = (lane) => {
    const directory = mkdtempSync(path.join(tmpdir(), "desktop-outcomes-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const limits = [];
    let time = 0;
    const lanes = [{ name: "setup", command: "setup", prerequisite: true }, { name: "desktop", command: "desktop", ...lane }];
    runDesktopOutcomes({ key: "a".repeat(64), names: ["setup", "desktop"] }, lanes, directory, { now: () => time, emit: () => {},
      run: (_, args) => { limits.push(args[1]); time += 100_000; return { status: 0 }; } });
    return limits;
  };
  assert.deepEqual(limit({}), ["510s", "410s"]);
  assert.deepEqual(limit({ desktopSeconds: 900 }), ["900s", "800s"], "setup and the suite share the lane's time");
  for (const desktopSeconds of [0, 2311, "900"]) assert.throws(() => limit({ desktopSeconds }), /no valid execution budget/);
});

test("a provider stop before publication retains completed, timed-out and unfinished Desktop lanes", t => {
  const directory = mkdtempSync(path.join(tmpdir(), "desktop-outcomes-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const key = "a".repeat(64);
  const lanes = [
    { name: "done", command: "process.exit(0)" },
    { name: "timeout", command: "console.error('CLOUD_E2E_STEP Electron'); setInterval(() => {}, 500)" },
    { name: "unstarted", command: "process.exit(4)" },
  ];
  const module = new URL("./cloud-desktop-outcomes.mjs", import.meta.url);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { spawnSync } from "node:child_process";
    import { runDesktopOutcomes } from ${JSON.stringify(module.href)};
    const lanes = ${JSON.stringify(lanes)};
    runDesktopOutcomes({ key: "${key}", names: lanes.map(lane => lane.name) }, lanes,
      ${JSON.stringify(directory)}, {
        budgetMs: 1500,
        run: (_, args, { stdio }) => {
          const result = spawnSync(process.execPath, ["-e", args.at(-1)], { stdio, timeout: 1000 });
          return result.error?.code === "ETIMEDOUT" ? { status: 124 } : result;
        },
      });
    // Simulate the provider ending the driver while it is still waiting to publish.
    setInterval(() => {}, 500);
  `], { encoding: "utf8", timeout: 3500 });
  assert.equal(child.error?.code, "ETIMEDOUT");
  const stop = desktopStop(child.stderr, key);
  assert.deepEqual(stop, { lane: "timeout", step: "Electron", reason: "execution deadline" });
  assert.deepEqual(unfinishedValidation({ lanes }, lanes, readHostLaneProgress(child.stderr, key, lanes), stop), {
    stop, knownLanes: [{ name: "done", exitCode: 0 }], retryLanes: ["timeout", "unstarted"],
  });
  assert.equal(JSON.parse(readFileSync(path.join(directory, "1.json"), "utf8")).diagnosis, INTERRUPTED_LANE);
});

test("caller receives teardown beyond the failure window and early named sections with verified bytes", t => {
  const directory = mkdtempSync(path.join(tmpdir(), "private-streams-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const output = "Error: failed\nBEGIN EVIDENCE\nfirst reported sample\nEND EVIDENCE\n" +
    "verbose preparation rows for the long suite\n".repeat(70_000) + "global teardown summary\n";
  const file = path.join(directory, "cloud.stdout");
  const sha256 = createHash("sha256").update(output).digest("hex");
  const source = { file, sha256, bytes: Buffer.byteLength(output) };
  writeFileSync(file, output);
  const full = retainPrivateStream(source);
  const lanes = [{ name: "suite", privateStreams: { stdout: source } }];
  const fileFrom = entry => materializePrivateStreams(path.join(directory, "returned"), lanes, { lane0: { stdout: entry } })[0].streamAttachments.stdout;
  const retained = retainPrivateStream(source, { count: 5, markers: [{ name: "evidence", start: "BEGIN EVIDENCE", end: "END EVIDENCE" }] });
  assert.match(fileFrom(retained).notice, /Stream truncated.*tail bytes and 1 marked sections/);
  assert.match(readFileSync(fileFrom(retained).file, "utf8"), /global teardown summary\n$/);
  assert.equal(readFileSync(fileFrom(retained).sections[0].file, "utf8"), "BEGIN EVIDENCE\nfirst reported sample\nEND EVIDENCE\n");
  assert.throws(() => fileFrom({ ...retained, data: "Ym9ndXM=" }), /does not match/);
  const smaller = output.slice(-64_000);
  writeFileSync(file, smaller);
  const small = { ...source, sha256: createHash("sha256").update(smaller).digest("hex"), bytes: Buffer.byteLength(smaller) };
  const exact = retainPrivateStream(small);
  assert.equal(exact.sha256, small.sha256);
  assert.equal(Buffer.from(exact.data, "base64").toString("utf8"), smaller);
  assert.equal(full.truncated, true);
});

test("ISS-16226 AC-102: a marked record keeps its JSON and loses its secrets, and other output is redacted as before", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "private-record-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const marker = { name: "record", start: "BEGIN RECORD", end: "END RECORD" };
  const token = "ghp_" + "a1B2".repeat(9);
  const retained = (record, options = {}) => {
    const line = typeof record === "string" ? record : JSON.stringify(record);
    const output = [line, marker.start, line, marker.end, ""].join("\n");
    const file = path.join(directory, "cloud.stdout");
    writeFileSync(file, output);
    const entry = retainPrivateStream({ file, bytes: Buffer.byteLength(output), sha256: createHash("sha256").update(output).digest("hex") },
      { markers: [marker], ...options });
    const text = Buffer.from(entry.data, "base64").toString("utf8");
    return { outside: text.split("\n")[0], inside: markedLine(text, marker) };
  };
  const record = { authoring: { requestId: "r1", at: "2026-12-24" }, title: "a failed read leaves no row busy", exit: 1 };
  const clean = retained(record);
  assert.equal(clean.inside, JSON.stringify(record));
  assert.equal(clean.outside, '{"authoring":<redacted> failed read leaves no row busy","exit":1}', "ordinary output stays as strict");

  const kept = { find: "row", exit: 0 };
  const secret = retained({ ...kept, output: `first line\nsent ${token} to the shelf`, authoring: "Basic", note: "session known-value-7",
    api_token: { value: "hunter2", parts: [31337] }, [token]: "named by it" }, { secrets: ["known-value-7"] });
  assert.deepEqual(JSON.parse(secret.inside), { ...kept, output: "first line\nsent <redacted> to the shelf", authoring: "<redacted>",
    note: "session <redacted>", api_token: { value: "<redacted>", parts: [31337] }, "<redacted>": "named by it" });

  const repeated = retained(`{"api_token":"hunter2","api_token":null,"exit":0}`);
  assert.deepEqual(JSON.parse(repeated.inside), { api_token: null, exit: 0 }, "a repeated name hides no value");
  assert.doesNotMatch(repeated.inside, /hunter2/);
  assert.equal(retained(`{"api_token":"hunter2", cut`).inside, '{"api_token":<redacted>, cut', "a damaged line gets the ordinary filter");
});

test("ISS-16226 AC-133 marked mutation proof keeps numeric counts and hides numeric secrets", t => {
  const directory = mkdtempSync(path.join(tmpdir(), "private-count-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const marker = { name: "proof", start: "BEGIN PROOF", end: "END PROOF" };
  const record = { verdict: "killed", stats: { tokenCount: 103, auth: [42, "secret text", 31337] } };
  const output = [marker.start, JSON.stringify(record), marker.end, ""].join("\n");
  const file = path.join(directory, "proof.stdout");
  writeFileSync(file, output);
  const retained = retainPrivateStream({ file, bytes: Buffer.byteLength(output), sha256: createHash("sha256").update(output).digest("hex") },
    { markers: [marker], secrets: ["31337"] });
  const text = Buffer.from(retained.data, "base64").toString("utf8");
  assert.deepEqual(JSON.parse(markedLine(text, marker)), {
    verdict: "killed", stats: { tokenCount: 103, auth: [42, "<redacted>", "<redacted>"] },
  });
});
