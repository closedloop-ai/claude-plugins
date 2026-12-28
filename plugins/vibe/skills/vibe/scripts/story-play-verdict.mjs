#!/usr/bin/env node
// Whether each story's play passed, judged from the Storybook channel events a
// run recorded. Storybook's `storyFinished` event reported success for a play
// that threw, so earlier "play success" verdicts read from it were false
// greens. A play passes only when its completion was observed and no
// exception or error event fired for that story; `storyFinished`'s own status
// is never trusted.
//
// Recording: inject PLAY_EVENT_RECORDER before the story loads (Playwright
// `page.addInitScript`), run the play, then read `window.__vibePlayEvents`
// and save it as JSON lines.
//
// Usage: story-play-verdict.mjs --events <events .jsonl> --story <story id> [--story <id>]...
// Prints {"ok","verdicts":[{"storyId","verdict":"PASS"|"FAIL","reason"}]}; exits 1
// when any story is not PASS. Record the verdicts as `playVerdicts` on the
// `storybook-plays` run in vibe-pr-evidence.json.

import { readFileSync } from "node:fs";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const FAILURE_EVENTS = new Set(["storyThrewException", "storyErrored", "playFunctionThrewException", "storyMissing", "unhandledErrorsWhilePlaying"]);
const COMPLETION_EVENTS = new Set(["storyFinished", "storyRendered"]);
// Storybook formats assertion messages with ANSI CSI sequences. The recorder runs in the browser.
const ANSI_CSI = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;

/** Records every Storybook channel event with its story id; injected before the story loads. */
export const PLAY_EVENT_RECORDER = `(() => {
  window.__vibePlayEvents = [];
  const events = ${JSON.stringify([...FAILURE_EVENTS, ...COMPLETION_EVENTS])};
  const attach = () => {
    const channel = window.__STORYBOOK_ADDONS_CHANNEL__;
    if (!channel) return setTimeout(attach, 50);
    for (const type of events) {
      channel.on(type, (payload) => {
        const directId = typeof payload === "string" && (type === "storyRendered" || type === "storyMissing") ? payload : null;
        const messages = Array.isArray(payload) ? payload.map(error => error?.message).filter(message => typeof message === "string") : [];
        const message = typeof payload?.message === "string" ? payload.message : messages.join("\\n");
        window.__vibePlayEvents.push({ type, storyId: payload?.storyId ?? payload?.id ?? directId, status: payload?.status ?? null,
          message: message ? message.replace(${ANSI_CSI}, "").slice(0, 500) : null });
      });
    }
  };
  attach();
})();`;

/** One verdict per story id from the recorded events. */
export function playVerdicts(events, storyIds) {
  const unattributed = events.filter((event) => !event?.storyId && FAILURE_EVENTS.has(event?.type));
  return storyIds.map((storyId) => {
    const own = events.filter((event) => event?.storyId === storyId);
    const attributed = own.filter(event => FAILURE_EVENTS.has(event.type));
    if (unattributed.length && storyIds.length > 1) {
      return { storyId, verdict: "FAIL", reason: `${unattributed[0].type} fired without a story id` };
    }
    const failures = [...attributed, ...unattributed];
    if (failures.length) {
      const messages = [...new Set(failures.map(({ message }) => typeof message === "string" ? stripVTControlCharacters(message).trim() : ""))];
      const assertions = messages.every(Boolean) ? messages : [];
      return { storyId, verdict: "FAIL", reason: `${failures[0].type} fired`,
        ...(assertions.length === 1 ? { assertion: assertions[0] } : assertions.length ? { assertions } : {}) };
    }
    if (!own.some((event) => COMPLETION_EVENTS.has(event.type))) {
      return { storyId, verdict: "FAIL", reason: "no completion was observed" };
    }
    return { storyId, verdict: "PASS", reason: "completed with no exception or error event" };
  });
}

/** Problems with the `playVerdicts` a storybook-plays run records. */
export function playVerdictProblems(run, verifiedMainComparison = false) {
  const verdicts = Array.isArray(run?.playVerdicts) ? run.playVerdicts : [];
  if (verdicts.length === 0) {
    return ["storybook-plays: no playVerdicts; judge each play with story-play-verdict.mjs, never by storyFinished's status"];
  }
  const compared = verifiedMainComparison && Array.isArray(run.failures) ? run.failures : [];
  const matched = new Set();
  const passes = (entry) => {
    if (entry?.verdict === "PASS") return true;
    const assertions = entry?.assertions ?? (entry?.assertion ? [entry.assertion] : []);
    if (entry?.verdict !== "FAIL" || !entry.storyId || !Array.isArray(assertions) || !assertions.length) return false;
    const found = [];
    for (const assertion of assertions) {
      const index = compared.findIndex((failure, i) => !matched.has(i) && !found.includes(i)
        && failure.id === entry.storyId && failure.assertion === assertion);
      if (index === -1) return false;
      found.push(index);
    }
    for (const index of found) matched.add(index);
    return true;
  };
  return verdicts.filter((entry) => !passes(entry)).map((entry) => `storybook-plays: ${entry?.storyId ?? "a story"} is ${entry?.verdict ?? "unjudged"}${entry?.reason ? ` (${entry.reason})` : ""}`);
}

function main(argv) {
  const { values } = parseArgs({ args: argv, options: { events: { type: "string" }, story: { type: "string", multiple: true } } });
  if (!values.events || !values.story?.length) {
    throw new Error("Usage: story-play-verdict.mjs --events <events .jsonl> --story <story id> [--story <id>]...");
  }
  const events = readFileSync(values.events, "utf8").split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
  const verdicts = playVerdicts(events, values.story);
  const ok = verdicts.every((entry) => entry.verdict === "PASS");
  process.stdout.write(`${JSON.stringify({ ok, verdicts }, null, 2)}\n`);
  return ok ? 0 : 1;
}

if (isEntryPoint(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
