import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { PLAY_EVENT_RECORDER, playVerdictProblems, playVerdicts } from "./story-play-verdict.mjs";
import { makeHome } from "./test-fixtures.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "story-play-verdict.mjs");

/** A Storybook-like channel: the story's play runs, and storyFinished reports success even when the play threw. */
function storybookRun(plays, { attributed = true } = {}) {
  const listeners = new Map();
  const channel = { on: (type, handler) => listeners.set(type, [...(listeners.get(type) ?? []), handler]) };
  const emit = (type, payload) => (listeners.get(type) ?? []).forEach((handler) => handler(payload));
  const window = { __STORYBOOK_ADDONS_CHANNEL__: channel };
  vm.runInNewContext(PLAY_EVENT_RECORDER, { window, setTimeout });
  for (const [storyId, play] of Object.entries(plays)) {
    try {
      play();
    } catch (error) {
      emit("playFunctionThrewException", { ...(attributed ? { storyId } : {}), message: error.message });
    }
    emit("storyFinished", { storyId, status: "success" });
  }
  return window.__vibePlayEvents;
}

test("a play that throws is FAIL even though storyFinished reports success", () => {
  const events = storybookRun({
    "board--drag": () => {
      throw new Error("expected 1 drag, saw 0");
    },
    "board--default": () => {},
  });
  assert.ok(events.some((event) => event.type === "storyFinished" && event.storyId === "board--drag" && event.status === "success"));
  assert.deepEqual(playVerdicts(events, ["board--drag", "board--default"]).map(({ storyId, verdict }) => [storyId, verdict]), [
    ["board--drag", "FAIL"],
    ["board--default", "PASS"],
  ]);
});

test("a serialized exception without a story id fails the only loaded play", () => {
  const events = storybookRun({ "board--drag": () => { throw new Error("drag failed"); } }, { attributed: false });
  assert.equal(events[0].storyId, null);
  assert.deepEqual(playVerdicts(events, ["board--drag"]), [
    { storyId: "board--drag", verdict: "FAIL", reason: "playFunctionThrewException fired", assertion: "drag failed" },
  ]);
});

test("no play passes when a recording contains an unattributed failure", () => {
  const storyIds = ["board--drag", "board--default"];
  const completions = storyIds.map((storyId) => ({ type: "storyFinished", storyId }));
  for (const type of ["playFunctionThrewException", "storyThrewException", "storyErrored", "storyMissing", "unhandledErrorsWhilePlaying"]) {
    const verdicts = playVerdicts([...completions, { type }], storyIds);
    assert.deepEqual(verdicts, storyIds.map((storyId) => ({ storyId, verdict: "FAIL", reason: `${type} fired without a story id` })));
  }
});

test("ISS-15825 records the same first 500 characters of a plain or colored assertion", () => {
  const storyId = "related-sessions-cell--activation-disclosure";
  const expected = "Expected: disclosure is expanded\n";
  const received = "Received: disclosure is collapsed\n".repeat(18);
  const message = expected + received;
  const colored = `\x1b[32m${expected}\x1b[39m${received.replaceAll("Received:", "\x1b[31mReceived:\x1b[39m")}`;
  const record = (text) => storybookRun({ [storyId]: () => { throw new Error(text); } })
    .find(({ type }) => type === "playFunctionThrewException").message;
  assert.equal(record(message), message.slice(0, 500));
  assert.equal(record(colored), record(message));
});

test("the recorder recognizes direct Storybook ids and retains aggregated failures", () => {
  const listeners = new Map();
  const window = { __STORYBOOK_ADDONS_CHANNEL__: { on: (type, handler) => listeners.set(type, handler) } };
  vm.runInNewContext(PLAY_EVENT_RECORDER, { window, setTimeout });
  listeners.get("storyRendered")("board--default");
  listeners.get("storyMissing")("board--missing");
  assert.deepEqual(playVerdicts(window.__vibePlayEvents, ["board--default", "board--missing"]).map(result => result.verdict), ["PASS", "FAIL"]);
  listeners.get("unhandledErrorsWhilePlaying")([{ message: "first failure" }, { message: "another failure" }]);
  assert.equal(window.__vibePlayEvents.at(-1).message, "first failure\nanother failure");
  assert.equal(playVerdicts(window.__vibePlayEvents, ["board--default"])[0].verdict, "FAIL");
});

test("a story with no observed completion is FAIL, and an unjudged or failing storybook-plays run blocks the evidence", () => {
  assert.deepEqual(playVerdicts([], ["board--late"]), [{ storyId: "board--late", verdict: "FAIL", reason: "no completion was observed" }]);
  assert.match(playVerdictProblems({ lane: "storybook-plays" })[0], /no playVerdicts/);
  assert.deepEqual(playVerdictProblems({ playVerdicts: [{ storyId: "a", verdict: "FAIL", reason: "storyErrored fired" }] }), ["storybook-plays: a is FAIL (storyErrored fired)"]);
  assert.deepEqual(playVerdictProblems({ playVerdicts: [{ storyId: "a", verdict: "PASS" }] }), []);
});

test("the command exits 1 when any play is not PASS", (t) => {
  const { root, cleanup } = makeHome("story-play-verdict-");
  t.after(cleanup);
  const events = path.join(root, "events.jsonl");
  writeFileSync(events, `${JSON.stringify({ type: "storyThrewException", storyId: "x" })}\n${JSON.stringify({ type: "storyFinished", storyId: "x", status: "success" })}\n`);
  const result = spawnSync(process.execPath, [SCRIPT, "--events", events, "--story", "x"], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).verdicts[0].verdict, "FAIL");
});

test("only the same recorded assertion for the same play can be main-preexisting", () => {
  const events = storybookRun({ "board--drag": () => { throw new Error("drag failed"); } }, { attributed: false });
  const playVerdictsForRun = playVerdicts(events, ["board--drag"]);
  const failures = [{ id: "board--drag", assertion: "drag failed" }];
  const run = { playVerdicts: playVerdictsForRun, failures };
  assert.deepEqual(playVerdictProblems(run, true), []);
  assert.match(playVerdictProblems(run)[0], /board--drag is FAIL/);
  const twoFailures = { ...run, playVerdicts: [{ ...playVerdictsForRun[0], assertions: ["drag failed", "new error"] }] };
  assert.match(playVerdictProblems(twoFailures, true)[0], /board--drag is FAIL/);
  assert.match(playVerdictProblems({ ...run, failures: [{ id: "board--other", assertion: "drag failed" }] }, true)[0], /board--drag is FAIL/);
  assert.match(playVerdictProblems({ ...run, failures: [{ id: "board--drag", assertion: "could not load" }] }, true)[0], /board--drag is FAIL/);
});
