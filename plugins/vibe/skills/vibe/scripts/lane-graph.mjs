// The graph's targeted E2E selection, as `pre-pr-lanes.mjs` records and checks it: the graph test lookup a
// worker made (a native Codex turn's tool call or a Claude launcher trace), its pages read back together, and the
// specs it selected for each E2E lane (web and Desktop). `pre-pr-lanes.mjs` owns the record, the changed-file scope
// and the lane; this module only reads what the graph returned.

import { isDeepStrictEqual } from "node:util";
import { capturedJson } from "../../../lib/vibe/scripts/captured-json.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";

const { sourceIdentity, sameSource } = await vibeCore("lib/vibe/scripts/tested-head.mjs");
const { providerDataOr, sessionBinding } = await vibeCore("lib/vibe/scripts/provider.mjs");
const { readCodexTurnItems } = await vibeCore("lib/handoff/scripts/codex-review-runtime.mjs");
const { readEvidence } = await vibeCore("lib/handoff/scripts/handoff-evidence.mjs");

/** A repository-relative E2E spec path. */
export const E2E_SPEC = /(?:^|\/)e2e(?:\/|.*\/)[^/]+\.(?:spec|test)\.[cm]?[jt]sx?$/i;

function parsedToolResult(item) {
  if (item?.result?.structuredContent && typeof item.result.structuredContent === "object") return item.result.structuredContent;
  const text = (item?.result?.content ?? []).filter((block) => block?.type === "text" && typeof block.text === "string");
  if (!text.length) throw new Error("the graph tool call has no structured result");
  return capturedJson(text.map((block) => block.text).join("\n"));
}

export function relativePath(file) {
  return typeof file === "string" && !file.includes("\\") && !file.startsWith("...")
    && file.split("/").every((part) => part && part !== "." && part !== "..");
}

/** Reject capped results and read only the graph's spec records, never incidental paths in its prose. */
function graphSpecs(entries, total = entries?.length) {
  if (!Array.isArray(entries) || entries.length !== total) throw new Error("the graph E2E spec result is incomplete");
  const paths = entries.map((entry) => typeof entry === "string" ? entry : entry?.test_path ?? entry?.spec ?? entry?.path ?? entry?.test ?? entry?.file);
  if (paths.some((file) => !relativePath(file) || !E2E_SPEC.test(file))) throw new Error("the graph E2E spec result is incomplete or contains an invalid path");
  return paths;
}

/** Every row of the tier 2 list, from the summary and its `section: tier2` pages (each at its budget offset), or the first unread offset. */
function pagedTierRows(result, pages) {
  const tier = result.tier2;
  const total = tier.candidates_total ?? tier.rows?.length ?? 0;
  const slots = new Array(total).fill(undefined);
  const place = (rows, offset) => (Array.isArray(rows) ? rows : []).forEach((row, index) => { slots[offset + index] = row; });
  place(tier.rows, 0);
  for (const page of pages) if (page?.budget?.section === "tier2") place(page.tier2?.rows, page.budget.offset ?? 0);
  const unread = slots.findIndex((row) => row === undefined);
  return unread >= 0 ? { unread: `section tier2 from offset ${unread} with page_pin ${result.page_pin ?? "<the query's page_pin>"}` } : { rows: graphRows(slots, total) };
}

/** A spec list the summary may cap, completed from the pages that repeat it; a capped name (`...tail`) is never a spec. */
function pagedSpecList(pick, result, pages, section) {
  const first = pick(result);
  const total = first?.specs_total;
  const specs = [...new Set([result, ...pages].flatMap((reply) => pick(reply)?.specs ?? []).filter((file) => typeof file !== "string" || !file.startsWith("...")))];
  return Number.isInteger(total) && specs.length < total
    ? { unread: `section ${section} with page_pin ${result.page_pin ?? "<the query's page_pin>"}` }
    : { specs: graphSpecs(specs, total) };
}

/** Each tier 2 row's spec and the E2E surface it runs on (null when the row does not say). */
function graphRows(rows, total) {
  const specs = graphSpecs(rows, total);
  return rows.map((row, index) => ({ spec: specs[index], surface: ["browser", "desktop"].includes(row?.surface) ? row.surface : null }));
}

/** A lane's spec list, or the pages still to read for it. */
function laneList(...lists) {
  const unread = lists.find((list) => list.unread);
  return unread ? { unread: unread.unread } : [...new Set(lists.flatMap((list) => list.specs ?? list))].sort();
}

/**
 * The graph's E2E selection per lane after every page is read: the web lane takes the browser tier's specs and the
 * Desktop lane takes `desktop_e2e`'s (and tier 2 rows marked desktop); a row with no surface goes to both, and a
 * result with neither block (the older `mode`/`selected` layout) gives both lanes the same specs.
 */
function graphResult(result, pages = []) {
  const desktop = result?.desktop_e2e;
  const tier = result?.tier2;
  const mode = desktop?.verdict ?? result?.mode ?? (tier ? "SELECTED" : null);
  if (mode !== "RUN_ALL" && mode !== "SELECTED") throw new Error("the graph tool has no usable E2E verdict");
  if (!tier && !desktop) {
    const direct = graphSpecs(result.direct_evidence ?? []);
    const ruled = mode === "RUN_ALL" ? graphSpecs(result.start_here) : graphSpecs(result.selected ?? []);
    const both = [...new Set([...ruled, ...direct])].sort();
    if (mode === "RUN_ALL" && both.length === 0) throw new Error("RUN_ALL has no start-here or direct-evidence specs for targeted validation");
    return { mode, web: both, desktop: both };
  }
  const rows = tier ? pagedTierRows(result, pages) : { rows: [] };
  const onSurface = (surface) => rows.unread ? rows : { specs: rows.rows.filter((row) => row.surface === null || row.surface === surface).map((row) => row.spec) };
  const ruled = !desktop ? { specs: graphSpecs(result.selected ?? []) }
    : mode === "RUN_ALL" ? pagedSpecList((reply) => reply?.desktop_e2e?.start_here, result, pages, "e2e")
    : pagedSpecList((reply) => reply?.desktop_e2e, result, pages, "e2e");
  const web = laneList(onSurface("browser"), ...(desktop ? [] : [ruled]));
  const desktopSpecs = laneList(ruled, onSurface("desktop"));
  if (mode === "RUN_ALL" && Array.isArray(desktopSpecs) && desktopSpecs.length === 0) {
    throw new Error("RUN_ALL has no start-here or direct-evidence specs for targeted validation");
  }
  return { mode, web, desktop: desktopSpecs };
}

/** A successful native graph tool item as a call: its id, arguments and parsed result; null for any other item. */
function nativeGraphCall(item, selector) {
  if (item?.type !== "mcpToolCall" || item.status !== "completed" || item.tool !== selector || typeof item.id !== "string") return null;
  return { id: item.id, arguments: item.arguments ?? {}, result: parsedToolResult(item) };
}

/**
 * One graph query and its pages, normalized into the exact spec selection they returned. The query is the one call
 * with no `section`; every other call must repeat its arguments plus `section`, `offset` and the query's `page_pin`.
 */
function graphSelection(calls, selector, where) {
  const queries = calls.filter((call) => !Object.hasOwn(call.arguments, "section"));
  if (queries.length !== 1) throw new Error(`${where} needs exactly one successful ${selector} graph call`);
  const [query] = queries;
  const pages = calls.filter((call) => call !== query);
  for (const page of pages) {
    const { section: _section, offset: _offset, page_pin: pin, ...rest } = page.arguments;
    if (!isDeepStrictEqual(rest, query.arguments) || typeof query.result?.page_pin !== "string" || pin !== query.result.page_pin) {
      throw new Error(`${where} has a ${selector} call that is neither the query nor one of its pages (the query's arguments plus section, offset and its page_pin)`);
    }
  }
  return { toolCallId: query.id, ...(pages.length ? { pageCallIds: pages.map((page) => page.id) } : {}), query: JSON.stringify(query.arguments),
    repository: typeof query.result?.repo === "string" ? query.result.repo : null, result: graphResult(query.result, pages.map((page) => page.result)) };
}

/** A successful native graph tool item normalized into the exact spec selection it returned. */
export function graphSelectionFromItem(item, selector) {
  const call = nativeGraphCall(item, selector);
  return call ? graphSelection([call], selector, "the graph result") : null;
}

/** The bound provider's graph tool for lane and test selection. */
export function graphSelectorFor(worktree) {
  return providerDataOr(sessionBinding(worktree), "recipes", "prEvidence", null)?.graphSelector;
}

async function nativeGraphSelection(values, readTurn = readCodexTurnItems) {
  const selector = values.graphSelector ?? graphSelectorFor(values.worktree);
  if (typeof selector !== "string" || !selector) throw new Error("the bound provider does not name a graph selector for targeted E2E");
  const native = await readTurn(values["graph-session"], values["graph-turn"]);
  const calls = native.items.map((item) => nativeGraphCall(item, selector)).filter(Boolean);
  return { ...graphSelection(calls, selector, "the completed native turn"), runtime: "codex", sessionId: values["graph-session"], turnId: values["graph-turn"] };
}

function claudeToolResult(block) {
  const text = typeof block?.content === "string" ? block.content
    : (block?.content ?? []).filter((item) => item?.type === "text" && typeof item.text === "string").map((item) => item.text).join("\n");
  try { return capturedJson(text); } catch { throw new Error("the Claude graph tool result is not JSON"); }
}

function claudeGraphSelection(values, selector) {
  const {text: resultText, fingerprint: resultEvidence} = readEvidence(values["graph-launcher-result"]);
  const launcher = JSON.parse(resultText);
  const currentSource = sourceIdentity(values.worktree);
  if (launcher.runtime !== "claude" || launcher.status !== "DONE" || !launcher.sessionId || !launcher.tracePath
    || !sameSource(launcher.source, currentSource)) throw new Error("the Claude graph launcher result is not DONE on the current source");
  const {text: traceText, fingerprint: traceEvidence} = readEvidence(launcher.tracePath);
  const events = traceText.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const blocks = events.flatMap((event) => event?.message?.content ?? []);
  const tools = blocks.filter((block) => block?.type === "tool_use" && typeof block.name === "string"
    && block.name.slice(block.name.lastIndexOf("__") + 2).replaceAll("-", "_") === selector);
  if (tools.length === 0 || tools.some((tool) => typeof tool.id !== "string")) throw new Error(`the Claude trace needs exactly one ${selector} graph call`);
  const calls = tools.map((tool) => {
    const result = blocks.find((block) => block?.type === "tool_result" && block.tool_use_id === tool.id && !block.is_error);
    if (!result) throw new Error("the Claude graph call has no successful tool result");
    return { id: tool.id, arguments: tool.input ?? {}, result: claudeToolResult(result) };
  });
  return { ...graphSelection(calls, selector, "the Claude trace"), runtime: "claude", sessionId: launcher.sessionId, evidence: { result: resultEvidence, trace: traceEvidence } };
}

export async function observedGraphSelection(values, readTurn = readCodexTurnItems) {
  const selector = values.graphSelector ?? graphSelectorFor(values.worktree);
  if (typeof selector !== "string" || !selector) throw new Error("the bound provider does not name a graph selector for targeted E2E");
  if (values["graph-launcher-result"]) return claudeGraphSelection(values, selector);
  return nativeGraphSelection({ ...values, graphSelector: selector }, readTurn);
}
