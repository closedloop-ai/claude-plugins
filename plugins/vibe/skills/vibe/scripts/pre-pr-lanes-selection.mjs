import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { capturedJson } from "../../../lib/vibe/scripts/captured-json.mjs";
import { readEvidence } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { readCodexTurnItems } from "../../../lib/handoff/scripts/codex-review-runtime.mjs";
import { pathFilteredPullRequestWorkflows } from "./dist/main-sync.mjs";
import { workflowLaneDefinitions } from "../../handoff/scripts/ci-job-shape.mjs";
import { E2E_SPEC, observedGraphSelection, relativePath } from "./lane-graph.mjs";

const REPORT_MODULE = "./scripts/lint/report-test-lanes.ts";
const AFFECTED_MODULE = "./scripts/lint/affected-test-lanes.ts";
const PACKAGE_MODULE = "./scripts/lint/packaged-lanes.ts";
// Use the repository's report functions because its CLI always selects the whole branch.
const SELECT_PATHS = `
import fs from "node:fs";
import { laneReportFor, probeInGraphPackages, formatLaneReport, uncoveredPaths } from "${REPORT_MODULE}";
import { loadOutOfGraphLanes } from "${AFFECTED_MODULE}";
import { workspacePackageDirectories } from "${PACKAGE_MODULE}";
(async () => {
  const {base, head, files} = JSON.parse(fs.readFileSync(0, "utf8"));
  const affected = probeInGraphPackages("...[" + base + "..." + head + "]");
  const directories = [...workspacePackageDirectories()];
  const definitions = await loadOutOfGraphLanes();
  const probed = new Map();
  const results = files.map(file => {
    const direct = directories.filter(([, dir]) => file.startsWith(dir + "/"));
    for (const [name] of direct) if (!affected.includes(name) && !probed.has(name)) {
      // Explicit paths also cover packages present only in the abandoned side of a sibling diff.
      probed.set(name, probeInGraphPackages("..." + name));
    }
    const packages = [...new Set([...affected, ...direct.flatMap(([name]) => probed.get(name) ?? [])])];
    const report = laneReportFor({changedPaths: [file], inGraphPackages: packages, lanes: definitions});
    return {file, uncovered: uncoveredPaths(report).includes(file), report: formatLaneReport(report)};
  });
  console.log(JSON.stringify(results));
})().catch(error => { console.error(error.message); process.exitCode = 1; });
`;

/** Select every exact changed or graph-selected path through the owning repository's report. */
export function repositoryCarrySelection(worktree, base, head, files, { runner, workflow, reportLanes }) {
  if (workflow) {
    const recipes = workflowLaneDefinitions(workflow.text);
    const matched = pathFilteredPullRequestWorkflows([workflow], files).flatMap(entry => entry.matchedFiles);
    return Object.fromEntries(matched.map(file => [file, recipes.map(recipe => recipe.command)]));
  }
  if (![REPORT_MODULE, AFFECTED_MODULE, PACKAGE_MODULE].every(file => existsSync(path.join(worktree, file)))) {
    throw new Error("the repository has no supported exact-path lane selector");
  }
  const [bin, ...args] = runner ?? [process.execPath, "--input-type=module", "-e"];
  const run = spawnSync(bin, [...args, SELECT_PATHS], { cwd: worktree, encoding: "utf8", timeout: 150_000,
    maxBuffer: 8 * 1024 * 1024, input: JSON.stringify({ base, head, files }) });
  if (run.error || run.status !== 0) throw new Error("the repository's exact-path lane selector did not complete");
  const rows = capturedJson(run.stdout);
  if (!Array.isArray(rows) || rows.length !== files.length || rows.some((row, index) => row?.file !== files[index]
    || typeof row.uncovered !== "boolean" || typeof row.report !== "string")) throw new Error("the lane selector output is incomplete");
  return Object.fromEntries(rows.filter(row => !row.uncovered).map(row => [row.file, reportLanes(row.report) ?? []]));
}

/** Exact comparison of lane recipes after removing per-run selection bindings. */
export function carryLaneCommand(command) {
  const bindings = /^(?:AFFECTED_SCRIPT_SUITES|(?:DESKTOP_)?E2E_(?:CHANGED_SPECS|SPECS|PROJECTS))=(?:'(?:[^']|'\\'')*'|[^\s]+)\s+/;
  while (bindings.test(command)) command = command.replace(bindings, "");
  return command;
}

function graphPayload(result) {
  if (result?.structuredContent) return result.structuredContent;
  const blocks = typeof result?.content === "string" ? result.content
    : (result?.content ?? []).filter(block => block?.type === "text").map(block => block.text).join("\n");
  return capturedJson(blocks);
}

function selectedTests(payload, pages) {
  const first = payload.tier1 ?? payload.unit_tests ?? payload.tests;
  if (!first || payload.truncated === true || payload.complete === false || payload.unindexed_files?.length) {
    throw new Error("the graph has no complete test selection for this diff");
  }
  const rows = Array.isArray(first) ? first : first.rows ?? first.tests;
  const total = Array.isArray(first) ? first.length : first.candidates_total ?? first.tests_total ?? first.total;
  if (!Array.isArray(rows) || !Number.isSafeInteger(total) || total < rows.length || total > 100_000) {
    throw new Error("the graph test list has no complete candidate count");
  }
  const slots = new Array(total).fill(null);
  const place = (list, offset) => {
    if (!Array.isArray(list) || !Number.isSafeInteger(offset) || offset < 0 || offset + list.length > total) {
      throw new Error("a graph test page is outside the candidate list");
    }
    list.forEach((row, index) => {
      const file = typeof row === "string" ? row : row?.test_path ?? row?.test ?? row?.path ?? row?.file;
      if (!relativePath(file) || (slots[offset + index] && slots[offset + index] !== file)) {
        throw new Error("the graph test pages contain incomplete or conflicting paths");
      }
      slots[offset + index] = file;
    });
  };
  place(rows, 0);
  for (const { args, result } of pages.filter(({ args }) => args.section === "tier1")) {
    place(result.tier1?.rows ?? result.tier1?.tests, args.offset);
  }
  if (slots.includes(null)) throw new Error("read the remaining tier1 pages with the query's page_pin");
  return [...new Set(slots)].sort();
}

/** Reuse the verified turn or launcher evidence for both graph tests and E2E selections. */
export async function observedCarrySelection(values, scope, verifyScope, readTurn = readCodexTurnItems) {
  let items;
  const graph = await observedGraphSelection(values, async (...args) => {
    const turn = await readTurn(...args);
    if (turn.thread?.cwd && path.resolve(turn.thread.cwd) !== path.resolve(values.worktree)) {
      throw new Error("the completed graph turn belongs to another checkout");
    }
    items = turn.items;
    return turn;
  });
  verifyScope(values, graph, scope);
  if (!Array.isArray(graph.result.web) || !Array.isArray(graph.result.desktop)) {
    throw new Error("read every E2E selection page from the graph");
  }
  const ids = [graph.toolCallId, ...(graph.pageCallIds ?? [])];
  if (graph.runtime === "claude") {
    const { trace } = graph.evidence;
    const blocks = readEvidence(trace.path, trace).text.split("\n").filter(Boolean)
      .flatMap(line => JSON.parse(line)?.message?.content ?? []);
    items = blocks.filter(block => block.type === "tool_use").map(block => ({ id: block.id, arguments: block.input,
      result: blocks.find(result => result.type === "tool_result" && result.tool_use_id === block.id && !result.is_error) }));
  }
  const [summary, ...pages] = ids.map(id => {
    const call = items.find(item => item.id === id);
    return { args: call.arguments, result: graphPayload(call.result) };
  });
  const payload = summary.result;
  if (payload.tier2 ? !Number.isSafeInteger(payload.tier2.candidates_total)
    : !payload.desktop_e2e && !Array.isArray(payload.selected) && !Array.isArray(payload.start_here)) {
    throw new Error("the graph has no complete E2E candidate selection");
  }
  const direct = (payload.direct_evidence ?? []).map(row => typeof row === "string" ? row : row?.test_path ?? row?.spec ?? row?.path);
  if (direct.some(file => !relativePath(file) || !E2E_SPEC.test(file))) throw new Error("the graph returned an invalid direct E2E spec");
  const tests = selectedTests(payload, pages);
  const e2e = [...new Set([...graph.result.web, ...graph.result.desktop, ...direct, ...tests.filter(file => E2E_SPEC.test(file))])].sort();
  return { tests, e2e, graph };
}
