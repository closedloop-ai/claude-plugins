// A healthy provider helper can take 24 seconds. Leave room for two full calls in each retry round.
import { TERMINAL, claudeRunState } from "./cloud-receipts.mjs";
import { randomUUID } from "node:crypto";
import { completeRunLog, launchLogTokens } from "./cloud-validation-admission.mjs";

const CALL_MS = 35_000;
const ROUND_MS = 2 * CALL_MS;
const MIN_CALL_MS = 25_000;

function inventoryPage(page, id) {
  if (page?.truncated || !Array.isArray(page?.data) || page.data.some(run => !run || typeof run.id !== "string" || !run.id ||
      (run.trigger_id && run.trigger_id !== id) || (run.routine_id && run.routine_id !== id))) return false;
  const next = page.next_cursor;
  return (next == null || typeof next === "string" && next.length > 0) &&
    (page.has_more === undefined || typeof page.has_more === "boolean" && page.has_more === Boolean(next));
}

/** Cursor and ordered run/session identities identify a page boundary independently of changing run statuses. */
function boundary(page) {
  return JSON.stringify([page.next_cursor ?? null, page.data.map(run => [run.id, run.session_id])]);
}

function newWalk(binding) {
  return { binding, runs: new Map(), logs: new Map(), cursors: new Set(), cursor: null, boundaries: new Map(), verify: null, listed: false };
}

/** Keep only unfinished pagination or log reads across rounds. A different claimant invalidates both. */
export function poolInspection({ now = Date.now, deadline = Infinity } = {}) {
  const selector = randomUUID();
  const progress = new Map();
  const reported = new Set();
  let started = false;
  let nextSlot = 1;
  return {
    selector,
    forget(id) { progress.delete(id); },
    start(report) {
      if (!started) report("Checking cloud routine slots");
      started = true;
    },
    skipped(slot, reason, report) {
      if (!reported.has(slot)) report(`Cloud routine slot ${slot} skipped: ${reason}`);
      reported.add(slot);
    },
    round(size) {
      const firstSlot = nextSlot;
      nextSlot = 1;
      let until;
      let lastSlot;
      const answers = new Map();
      return { firstSlot, read(routine, claim, binding, wanted, complete, tokens, remote) {
        const { id, slot } = routine;
        const prior = answers.get(id);
        if (prior) return prior.claim === claim ? prior.answer : null;
        let walk = progress.get(id);
        const continuing = walk?.binding === binding;
        if (!continuing) { walk = newWalk(binding); progress.set(id, walk); }
        const answer = { runs: new Map(), complete: false, tokens: new Map() };
        answers.set(id, { claim, answer });
        let steps = 0;
        const call = (action, payload) => {
          until ??= Math.min(deadline, now() + ROUND_MS);
          const remaining = until - now();
          if (remaining < MIN_CALL_MS || steps >= 32) {
            if (remaining < MIN_CALL_MS) nextSlot = lastSlot ? lastSlot % size + 1 : firstSlot;
            return;
          }
          steps++;
          lastSlot = slot;
          const timeout = Math.min(CALL_MS, remaining);
          const cutoff = now() + timeout;
          try {
            const value = remote(action, payload, { timeout, singleAttempt: true });
            return now() < cutoff ? value : undefined;
          } catch { return undefined; }
        };
        const fresh = new Set();
        try {
          while (!walk.listed && (complete || wanted.some(runId => !walk.runs.has(runId)))) {
            const page = call("list_runs", { trigger_id: id, ...(walk.cursor ? { cursor: walk.cursor } : {}) });
            if (!page) return answer;
            if (!inventoryPage(page, id) || (page.next_cursor && walk.cursors.has(page.next_cursor))) throw new Error("inconsistent run pagination");
            for (const run of page.data) {
              if (walk.runs.has(run.id)) throw new Error("duplicate run across inventory pages");
              walk.runs.set(run.id, run);
              answer.runs.set(run.id, run);
            }
            fresh.add(walk.cursor);
            walk.boundaries.set(walk.cursor, boundary(page));
            walk.cursor = page.next_cursor ?? null;
            if (walk.cursor) walk.cursors.add(walk.cursor);
            else walk.listed = true;
          }
          if (tokens.length && [...walk.runs.values()].some(run => !TERMINAL.has(claudeRunState(run).status))) {
            progress.delete(id);
            return answer;
          }
          if (tokens.length) {
            const sessions = new Set();
            for (const run of walk.runs.values()) {
              if (typeof run.session_id !== "string" || !run.session_id || sessions.has(run.session_id)) throw new Error("run log lacks a unique session binding");
              sessions.add(run.session_id);
              if (walk.logs.has(run.id)) continue;
              const log = call("get_run_log", { session_id: run.session_id });
              if (!log) return answer;
              if (!completeRunLog(log, run.session_id) || typeof log.log !== "string" || !log.log.trim() ||
                  (log.run_id !== undefined && log.run_id !== run.id)) throw new Error("incomplete or mismatched run log");
              walk.logs.set(run.id, launchLogTokens(log.log));
            }
          }
          // Finish saved work before confirming prior page boundaries. Confirm the newest page last.
          if (continuing) {
            walk.verify ??= [...walk.boundaries.keys()].reverse().filter(cursor => !fresh.has(cursor));
            while (walk.verify.length) {
              const cursor = walk.verify[0];
              const page = call("list_runs", { trigger_id: id, ...(cursor ? { cursor } : {}) });
              if (!page) return answer;
              if (!inventoryPage(page, id) || boundary(page) !== walk.boundaries.get(cursor)) throw new Error("run inventory changed");
              for (const run of page.data) walk.runs.set(run.id, run);
              walk.verify.shift();
            }
          }
          if (now() > until) return answer;
          answer.runs = walk.runs;
          answer.complete = walk.listed;
          for (const [runId, markers] of walk.logs) {
            for (const token of tokens) if (markers.includes(token)) {
              if (answer.tokens.has(token)) throw new Error("ambiguous launch marker");
              answer.tokens.set(token, walk.runs.get(runId));
            }
          }
          progress.delete(id);
          return answer;
        } catch {
          progress.delete(id);
          answer.complete = false;
          answer.runs.clear();
          answer.tokens.clear();
          return answer;
        }
      } };
    },
  };
}
