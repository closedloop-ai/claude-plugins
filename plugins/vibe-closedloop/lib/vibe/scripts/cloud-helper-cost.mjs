/** What the headless Claude helpers of one cloud run cost. Recording never throws, waits for or changes a helper call. */
import { AsyncLocalStorage } from "node:async_hooks";
import { capturedJson } from "./captured-json.mjs";
import { TERMINAL } from "./cloud-receipts.mjs";
import { regularJson, writeAtomic } from "./owned-state.mjs";

/**
 * One run's helper cost, at list price, above which one warning names the cause. Measured on Dec 23 2026: a status read
 * costs $0.0007 to $0.002, the largest `update` $1.45, and a call that loads the person's settings $0.10 to $0.35. So a
 * healthy 100 minute run stays below about $3.40, while reads that load settings again pass $5 after 15 to 50 of them.
 */
export const HELPER_COST_LIMIT_USD = 5;
const LAUNCH_ACTIONS = new Set(["create", "update", "run"]);
const TOKENS = { input: "input_tokens", cacheWrite: "cache_creation_input_tokens", cacheRead: "cache_read_input_tokens", output: "output_tokens" };
const current = new AsyncLocalStorage();

const empty = () => ({ calls: 0, unpriced: 0, usd: 0, tokens: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, models: [], causes: {}, warned: false });
const amount = (value) => (Number.isFinite(value) && value >= 0 ? value : null);
const dollars = (usd) => `$${usd.toFixed(usd > 0 && usd < 0.1 ? 4 : 2)}`;
const plural = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** The last result row of a Claude stream or JSON output, or null when it printed none. */
function resultRow(stdout) {
  for (const line of String(stdout ?? "").trimEnd().split("\n").reverse()) {
    if (!line.includes('"result"')) continue;
    try {
      const row = capturedJson(line);
      if (row?.type === "result") return row;
    } catch { /* A cut line holds no cost. */ }
  }
  return null;
}

function add(total, { action, settings, stdout }) {
  const row = resultRow(stdout);
  const usd = amount(row?.total_cost_usd);
  const models = Object.keys(row?.modelUsage ?? {});
  const name = settings ? `${action} with settings` : action;
  const cause = total.causes[name] ?? { action, settings, calls: 0, usd: 0, models: [] };
  return {
    ...total, calls: total.calls + 1, unpriced: total.unpriced + (usd === null ? 1 : 0), usd: total.usd + (usd ?? 0),
    tokens: Object.fromEntries(Object.entries(TOKENS).map(([key, field]) => [key, total.tokens[key] + (amount(row?.usage?.[field]) ?? 0)])),
    models: [...new Set([...total.models, ...models])],
    causes: { ...total.causes, [name]: { ...cause, calls: cause.calls + 1, usd: cause.usd + (usd ?? 0), models: [...new Set([...cause.models, ...models])] } },
  };
}

/** Both totals as one: calls made before the run's receipt was known, and the ones already saved for it. */
function joined(a, b) {
  const causes = { ...a.causes };
  for (const [name, cause] of Object.entries(b.causes)) {
    const same = causes[name];
    causes[name] = same ? { ...cause, calls: same.calls + cause.calls, usd: same.usd + cause.usd, models: [...new Set([...same.models, ...cause.models])] } : cause;
  }
  return {
    calls: a.calls + b.calls, unpriced: a.unpriced + b.unpriced, usd: a.usd + b.usd,
    tokens: Object.fromEntries(Object.keys(TOKENS).map((key) => [key, (a.tokens[key] ?? 0) + (b.tokens[key] ?? 0)])),
    models: [...new Set([...a.models, ...b.models])], causes, warned: a.warned || b.warned,
  };
}

function savedTotal(file) {
  try {
    const { total } = regularJson(file);
    const known = [total.calls, total.unpriced, total.usd, ...Object.values(total.tokens)].every((value) => amount(value) !== null);
    return known && Array.isArray(total.models) && total.causes ? total : null;
  } catch { return null; }
}

/** One line for the result: how many helper calls, what they cost and on which model. Null without any call. */
export function helperCostLine(total) {
  if (!total?.calls) return null;
  const { calls, unpriced, usd, models } = total;
  const cost = unpriced === calls ? "cost unknown"
    : unpriced ? `at least ${dollars(usd)} at list price (${plural(unpriced, "call")} reported no cost)` : `${dollars(usd)} at list price`;
  return `${plural(calls, "helper call")}, ${cost}, ${models.length ? models.join(", ") : "model unknown"}`;
}

function costWarning(total) {
  const [top] = Object.values(total.causes).sort((a, b) => b.usd - a.usd);
  return `CLOUD_HELPER_COST: the helper calls of this cloud run have cost ${dollars(total.usd)} at list price, above the expected ${dollars(HELPER_COST_LIMIT_USD)}. ` +
    `Most of it: ${plural(top.calls, `${top.action} call`)} for ${dollars(top.usd)} on ${top.models.join(", ") || "an unknown model"}${top.settings ? ", each loading your Claude settings" : ""}. The run continues.`;
}

/** Save the run's total, and warn once when it has passed the limit. */
function keep(meter) {
  const warn = !meter.total.warned && meter.total.usd > HELPER_COST_LIMIT_USD;
  if (warn) meter.total.warned = true;
  if (meter.file) {
    try { writeAtomic(meter.file, { total: meter.total, replaces: meter.replaces }); } catch { /* This process still has the total. */ }
  }
  if (warn) meter.say(costWarning(meter.total));
}

/** Count one helper launch in the run being worked on. Its output's last result row holds the cost. */
export function recordHelperCall({ action, settings = false, result }) {
  const meter = current.getStore();
  // A program that never started ran no session.
  if (!meter || result?.error?.code === "ENOENT") return;
  try {
    const call = { action, settings, stdout: result?.stdout };
    if (meter.file) meter.total = savedTotal(meter.file) ?? meter.total;
    // A launch after the saved run ended starts another run, which owns only the calls this process made for it.
    if (meter.next) meter.next = add(meter.next, call);
    if (meter.next && LAUNCH_ACTIONS.has(action)) Object.assign(meter, { total: meter.next, next: null, replaces: meter.ended });
    else meter.total = add(meter.total, call);
    keep(meter);
  } catch { /* A cost that cannot be counted never touches the run. */ }
}

function savedJson(file) {
  try { return regularJson(file); } catch { return null; }
}

/**
 * Keep the current run's total beside its receipt, so a later poll adds to it. The file names the ended run its total
 * replaced, so launches that fail before they write a new receipt still add up.
 */
export function bindHelperCost(receiptFile, receipt = savedJson(receiptFile)) {
  const meter = current.getStore();
  if (!meter) return;
  try {
    const early = meter.file ? empty() : meter.total;
    meter.file = `${receiptFile}.helper-cost`;
    const saved = savedTotal(meter.file);
    meter.replaces = saved ? savedJson(meter.file)?.replaces ?? null : null;
    const ended = TERMINAL.has(receipt?.status) || receipt?.abandonedAt !== undefined;
    meter.ended = ended ? receipt.runId ?? receipt.taskId ?? receipt.startedAt ?? null : null;
    meter.next = ended && (meter.ended === null || meter.ended !== meter.replaces) ? early : null;
    meter.total = saved ? joined(saved, early) : early;
    if (early.calls) keep(meter);
  } catch { /* A cost that cannot be counted never touches the run. */ }
}

/** Run one cloud action with its own total. Its result, or its error, gets `helperCost` when helpers ran, unless a run it started already named its own. */
export function withHelperCost(work, { say = (line) => process.stderr.write(`${line}\n`) } = {}) {
  const meter = { total: empty(), file: null, next: null, ended: null, replaces: null, say };
  const line = () => helperCostLine((meter.file && savedTotal(meter.file)) || meter.total);
  return current.run(meter, async () => {
    try {
      const result = await work();
      const helperCost = line();
      return helperCost && result?.helperCost === undefined && result && typeof result === "object" && !Array.isArray(result) ? { ...result, helperCost } : result;
    } catch (error) {
      const helperCost = line();
      if (helperCost && error instanceof Error && Object.isExtensible(error)) error.helperCost ??= helperCost;
      throw error;
    }
  });
}
