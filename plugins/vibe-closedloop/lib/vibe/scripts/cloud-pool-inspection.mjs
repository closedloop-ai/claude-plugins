// A healthy provider helper can take 24 seconds. Leave room for two full calls in each retry round.
import { TERMINAL, claudeRunState } from "./cloud-receipts.mjs";
import { randomUUID } from "node:crypto";
import { boundToOtherLaunch, readLaunchLog } from "./cloud-validation-admission.mjs";

const CALL_MS = 35_000;
export const ROUND_MS = 2 * CALL_MS;
const MIN_CALL_MS = 25_000;
/** A slot whose provider check found no time left in its round. A read that failed is "unresolved" instead. */
export const NOT_CHECKED = "not checked yet";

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

/**
 * Keep only unfinished pagination or log reads across rounds. A different claimant invalidates both.
 * `checks` counts the rounds that read each slot, so the slots a round could not reach go first in the next one.
 */
export function poolInspection({ now = Date.now, deadline = Infinity } = {}) {
  const selector = randomUUID();
  const progress = new Map();
  const reported = new Set();
  let started = false;
  const checked = new Map();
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
    checks: slot => checked.get(slot) ?? 0,
    round() {
      let until;
      const answers = new Map();
      return { extend() { until = undefined; }, read(routine, claim, binding, wanted, complete, tokens, remote, ledgerRuns = []) {
        const { id, slot } = routine;
        const prior = answers.get(id);
        if (prior) return prior.claim === claim ? prior.answer : null;
        let walk = progress.get(id);
        const continuing = walk?.binding === binding;
        if (!continuing) { walk = newWalk(binding); progress.set(id, walk); }
        const answer = { runs: new Map(), complete: false, tokens: new Map(), unfinished: false };
        answers.set(id, { claim, answer });
        let steps = 0;
        const call = (action, payload) => {
          until ??= Math.min(deadline, now() + ROUND_MS);
          const remaining = until - now();
          if (remaining < MIN_CALL_MS || steps >= 32) {
            answer.unfinished = true;
            return;
          }
          if (!steps++) checked.set(slot, (checked.get(slot) ?? 0) + 1);
          const timeout = Math.min(CALL_MS, remaining);
          const cutoff = now() + timeout;
          try {
            const value = remote(action, payload, { timeout, singleAttempt: true });
            return now() < cutoff ? value : undefined;
          } catch { return undefined; }
        };
        const fresh = new Set();
        const bindTokens = () => {
          for (const [runId, { tokens: markers }] of walk.logs) {
            for (const token of tokens) if (markers.includes(token)) {
              if (answer.tokens.has(token)) throw new Error("ambiguous launch marker");
              answer.tokens.set(token, walk.runs.get(runId));
            }
          }
        };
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
          let absenceProved = true;
          if (tokens.length) {
            // Every listed run has ended here, so the reads stop once each wanted marker has its run.
            const missing = new Set(tokens);
            const sessions = new Set();
            for (const run of walk.runs.values()) {
              if (typeof run.session_id !== "string" || !run.session_id || sessions.has(run.session_id)) throw new Error("run log lacks a unique session binding");
              sessions.add(run.session_id);
              if (!missing.size || boundToOtherLaunch(run, ledgerRuns, id, tokens)) continue;
              if (!walk.logs.has(run.id)) {
                const log = call("get_run_log", { session_id: run.session_id });
                if (!log) {
                  // Run states listed in this round prove the runs already matched, so their reservations settle now.
                  if ([...walk.boundaries.keys()].every(cursor => fresh.has(cursor))) bindTokens();
                  return answer;
                }
                const read = readLaunchLog(log, run);
                if (!read) throw new Error("blank or mismatched run log");
                walk.logs.set(run.id, read);
              }
              for (const marker of walk.logs.get(run.id).tokens) missing.delete(marker);
            }
            // A marker proves its run even in a partial log. Only whole logs prove that a marker is in no run.
            absenceProved = !missing.size || [...walk.logs.values()].every(({ whole }) => whole);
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
          if (now() > until) { answer.unfinished = true; return answer; }
          answer.runs = walk.runs;
          answer.complete = walk.listed && absenceProved;
          bindTokens();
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
