// The short list of a commit's selected lanes that a writer's final report and the pull request evidence comment show:
// each lane passed on this commit, reused, failed, or not run with the reason, then the CI checks the change can
// trigger that no listed lane covers. Information only: it runs no test, writes no record and refuses nothing.

import path from "node:path";
import { capturedJson } from "../../../lib/vibe/scripts/captured-json.mjs";
import { interruptedRuns } from "./lane-outcomes.mjs";
import { gitBaseReader } from "../../handoff/scripts/frozen-render-base.mjs";
import { isSetupCommand, workflowsAt } from "../../handoff/scripts/pr-workflow-evidence.mjs";
import { pathFilteredPullRequestWorkflows } from "./dist/main-sync.mjs";

export const LaneState = Object.freeze({ Passed: "Passed on this commit", Reused: "Reused", Failed: "Failed", NotRun: "Not run" });
export const NO_RUN = "no run recorded for this commit";
export const LANE_LIST_HEADING = "## Lanes for";

const EVERY_PACKAGE = "*";
const ROOT = ".";
const LONGEST_NAME = 140;
const SINGLE_TESTS_NAMED = 8;
const ASSIGNMENTS = /^(?:[A-Za-z_][\w]*=(?:'[^']*'|"[^"]*"|\S*)\s+)+/;
const FILTER = /\s(?:--filter|-F)[= ](\S+)/g;
const DIRECTORY = /\s(?:--dir|-C|--prefix)[= ](\S+)/;
/** Options that change how a script runs, never what it covers. Any other option may narrow it. */
const SAME_SCOPE_OPTION = /^(?:-s|-w|--(?:silent|workspace-root|if-present|force|continue|stream|parallel|no-daemon|no-cache))$/;
const SAME_SCOPE_SETTING = /\s--(?:concurrency|workspace-concurrency|output-logs|log-order|ui|reporter)[= ]\S+/g;
const SAME_SCOPE_VARIABLE = /^(?:CI|NODE_OPTIONS|FORCE_COLOR|NO_COLOR)=|^\w+=(?:''|"")?$/;
/** One command with no shell operator; a workflow expression counts as an argument. */
const SIMPLE = /^(?:cd [^\s;&|<>]+ && )?(?:(?:pnpm|npm|npx|yarn|bun|node|uvx?|python[\d.]*|pytest|cargo|go|make|bash|sh)\s|pytest$)(?:[^;&|<>$`]|\$\{\{[^}]*\}\})*$/;
const CHECK_WORD = /(?:^|[\s:/_.-])(?:checks?|lint|tests?|typecheck|tsc|verify|validate|audit|guards?|gates?|ruff|pyright|pytest|smoke|coverage)(?=$|[\s:/_.@-])/;

const short = (sha) => sha.slice(0, 12);
const code = (text) => `\`${text.length > LONGEST_NAME ? `${text.slice(0, LONGEST_NAME)}...` : text}\``;
/** A `package#script` as a reader writes it: a root script needs no package. */
const scriptName = (key) => key.replace(/^\.#/, "").replace(/^\*#(.+)$/, "$1 (every package)");
/** The list is published, so an absolute path keeps only its last part. */
const withoutLocalPaths = (text) => text.replace(/(^|[\s"'`(=:])\/(?:[^\s"'`/]+\/)+([^\s"'`/]*)/g, "$1$2");
const plain = (command) => command.trim().replace(ASSIGNMENTS, "").replace(/\s+/g, " ");
/** The leading variables that can narrow a command. Only a short plain value is shown, because the list is published. */
const narrowing = (command) => (ASSIGNMENTS.exec(command.trim())?.[0].match(/\w+=(?:'[^']*'|"[^"]*"|\S*)/g) ?? [])
  .filter((variable) => !SAME_SCOPE_VARIABLE.test(variable)).map((variable) => /^\w+=[\d/]{1,9}$/.test(variable) ? variable : variable.replace(/=.*/s, "=..."));
const asWritten = (command) => [...narrowing(command), plain(command)].join(" ");
/** Each command of an `&&` chain, with the folder a leading `cd` sets. */
function steps(command) {
  const text = command.trim();
  const inside = /^cd \S+ && /.exec(text)?.[0] ?? "";
  return text.slice(inside.length).split(/\s*&&\s*/).map((step) => inside + step);
}

/** The committed package scripts, by package name and by directory; the root package is `.`. */
export function committedScripts(worktree, head) {
  const reader = gitBaseReader(worktree, head);
  const manifests = [...reader.baseFiles].filter((file) => path.posix.basename(file) === "package.json");
  const packages = new Map();
  for (const [file, text] of reader.baseBlobs(manifests)) {
    let manifest;
    try { manifest = capturedJson(text); } catch { continue; }
    const directory = path.posix.dirname(file);
    const entry = { id: directory === ROOT ? ROOT : manifest.name ?? directory, scripts: manifest.scripts ?? {} };
    packages.set(directory, entry);
    if (directory !== ROOT && manifest.name && !packages.has(manifest.name)) packages.set(manifest.name, entry);
  }
  return packages;
}

/** The `package#script` a package-runner command starts, or null when it names no committed script. */
export function scriptOf(command, packages, owner = ROOT) {
  return scriptRun(command, packages, owner)?.key ?? null;
}

/** The same, but null for a command that may run only part of the script, such as one test file or one shard. */
function wholeScriptOf(command, packages, owner = ROOT) {
  const run = scriptRun(command, packages, owner);
  return run?.whole ? run.key : null;
}

function scriptRun(command, packages, owner) {
  let text = plain(command);
  const inside = /^cd (\S+) && /.exec(text);
  if (inside) text = text.slice(inside[0].length);
  if (!/^(?:pnpm|npm|yarn|bun|turbo)\s/.test(text)) return null;
  const filters = [...text.matchAll(FILTER)].map(([, name]) => name);
  if (filters.length > 1) return null;
  const at = filters[0] ?? DIRECTORY.exec(text)?.[1] ?? inside?.[1];
  const turbo = /^(?:pnpm (?:exec )?)?turbo\s/.test(text);
  const rest = text.replace(FILTER, " ").replace(DIRECTORY, " ").replace(SAME_SCOPE_SETTING, " ")
    .replace(/^\S+\s/, "").split(" ").filter((word) => word && !SAME_SCOPE_OPTION.test(word));
  const words = rest.filter((word) => !word.startsWith("-"));
  while (["exec", "turbo", "run"].includes(words[0])) {
    if (words[0] === "exec" && !turbo) return null;
    words.shift();
  }
  const [script] = words;
  if (!script) return null;
  const whole = words.length === 1 && !rest.some((word) => word.startsWith("-")) && !narrowing(command).length;
  if (at === undefined && turbo) return { key: `${EVERY_PACKAGE}#${script}`, whole };
  const found = packages.get(at === undefined ? owner : at.replace(/^\.\//, "").replace(/\/$/, ""));
  return found && (turbo || Object.hasOwn(found.scripts, script)) ? { key: `${found.id}#${script}`, whole } : null;
}

/** Every `package#script` a command runs in full, following `&&` chains through the committed manifests. */
export function scriptsRunBy(command, packages) {
  const byId = new Map([...packages.values()].map((entry) => [entry.id, entry]));
  const seen = new Set();
  const visit = (text, owner) => {
    const key = wholeScriptOf(text, packages, owner);
    if (!key || seen.has(key)) return;
    seen.add(key);
    const at = key.indexOf("#");
    const entry = byId.get(key.slice(0, at));
    for (const step of steps(entry?.scripts[key.slice(at + 1)] ?? "")) visit(step, entry.id);
  };
  for (const step of steps(command)) visit(step, ROOT);
  return seen;
}

const runs = (keys, key) => key !== null && (keys.has(key) || keys.has(`${EVERY_PACKAGE}#${key.slice(key.indexOf("#") + 1)}`));

/**
 * A lane's state from its records for this commit's exact content, the newest first. `problemOf` says why a record no
 * longer counts, and `limitation` why this machine leaves the lane out.
 */
export function laneState(command, { records, head, treeSha256, problemOf = () => null, limitation }) {
  const own = records.filter((record) => record.command === command).sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const record = own.find((item) => item.source?.treeSha256 === treeSha256);
  if (!record) {
    const earlier = own.find((item) => item.result === "pass" && item.targeted === undefined && item.head);
    return { state: LaneState.NotRun, reason: limitation ?? (earlier ? `last passed on ${short(earlier.head)}, not run since` : NO_RUN) };
  }
  const notRun = (reason) => ({ state: LaneState.NotRun, reason });
  switch (record.result) {
    case "pass": {
      const problem = problemOf(record);
      if (problem) return notRun(`its recorded pass could not be confirmed: ${problem}`);
      if (record.targeted !== undefined) return notRun("only its targeted specs passed on this commit");
      return record.head === head ? { state: LaneState.Passed } : { state: LaneState.Reused, reason: `from ${short(record.head)}, same content` };
    }
    case "cached": return { state: LaneState.Reused, reason: record.reusedFrom?.head ? `from ${short(record.reusedFrom.head)}` : undefined };
    case "fail": return { state: LaneState.Failed };
    case "main-preexisting": return { state: LaneState.Failed, reason: `also fails on main ${short(record.mainSha ?? "")}`.trim() };
    case "unverified": return { state: LaneState.Failed, reason: "main fails too, but the two failures could not be compared" };
    case "env-skip": return { state: LaneState.Failed, reason: `timed out: ${(record.envSkip?.timedOut ?? []).join(", ")}; the other ${record.envSkip?.passed ?? 0} tests passed` };
    case "not-run": return notRun(record.reason ?? NO_RUN);
    case "running": return notRun(interruptedRuns([record]).length ? "its run was killed before it finished" : "still running");
    case "interrupted": return notRun("its run was killed before it finished");
    case "remote-not-started": return notRun("the remote slot refused it");
    case "remote-pending": return notRun("its remote run is not confirmed");
    default: return notRun(`recorded as ${record.result}`);
  }
}

const RANK = [LaneState.Failed, LaneState.Passed, LaneState.Reused, LaneState.NotRun];

/**
 * One entry per lane, with each single test placed under the listed lane that already runs its script. A run of
 * part of a script stays its own entry, because its result says nothing about the rest.
 */
export function groupLanes(lanes, packages) {
  const whole = [];
  for (const lane of lanes.filter((item) => !item.test)) {
    const own = wholeScriptOf(lane.command, packages);
    const same = whole.find((item) => item.lane.command === lane.command || (own !== null && item.own === own));
    if (!same) whole.push({ lane, own, keys: scriptsRunBy(lane.command, packages), tests: [] });
    else if (RANK.indexOf(lane.state) < RANK.indexOf(same.lane.state)) same.lane = lane;
  }
  const single = [];
  for (const lane of lanes.filter((item) => item.test)) {
    const owner = lane.test.script ? `${packages.get(lane.test.directory)?.id}#${lane.test.script}` : null;
    const parent = whole.find((item) => item.lane.command !== lane.command && runs(item.keys, owner));
    if (parent) parent.tests.push(lane);
    else single.push({ lane, keys: new Set(), tests: [] });
  }
  return [...whole, ...single];
}

/**
 * The check commands of the pull request jobs a change can trigger that no listed lane covers, once each, and how many
 * triggered jobs hold no single check command.
 */
export function uncoveredCiChecks({ workflows, changedFiles, lanes, packages, workflowPath }) {
  const covered = new Set(lanes.flatMap(({ keys }) => [...keys]));
  const commands = new Set(lanes.flatMap(({ lane }) => [lane.command, ...steps(lane.command)].map(asWritten)));
  const seen = new Set();
  const jobs = new Map();
  const unread = new Set();
  const problems = [];
  for (const file of workflows.filter((item) => item.path !== workflowPath)) {
    let matched;
    try { matched = pathFilteredPullRequestWorkflows([file], changedFiles, { includeUnfiltered: true }); }
    catch (error) { problems.push(error.message); continue; }
    for (const { job, command } of matched.flatMap((workflow) => workflow.jobChecks)) {
      const label = `${path.posix.basename(file.path)} ${job}`;
      const checks = (command ?? "").split("\n").map(plain).filter((line) => SIMPLE.test(line) && CHECK_WORD.test(line) && !isSetupCommand(line));
      if (!checks.length) { unread.add(label); continue; }
      for (const check of checks) {
        const key = scriptOf(check, packages);
        const name = key ?? check;
        if (!jobs.has(label)) jobs.set(label, []);
        if (seen.has(name) || runs(seen, key)) continue;
        seen.add(name);
        if (!runs(covered, key) && !commands.has(check)) jobs.get(label).push(key ? scriptName(key) : check);
      }
    }
  }
  return { jobs: [...jobs].filter(([, checks]) => checks.length), unread: [...unread].filter((label) => !jobs.has(label)).length, problems };
}

const count = (total, noun) => `${total} ${noun}${total === 1 ? "" : "s"}`;
const described = ({ state, reason }) => `${state}${reason ? ` (${reason})` : ""}`;

function tally(lanes) {
  return Object.values(LaneState).map((state) => [state, lanes.filter((lane) => lane.state === state).length])
    .filter(([, total]) => total).map(([state, total]) => `${total} ${state.toLowerCase()}`).join(", ");
}

/** The list as Markdown: one line per state and reason, so a long selection stays short. */
export function renderLaneList({ head, groups, ci, notes = [] }) {
  const lines = [`${LANE_LIST_HEADING} \`${short(head)}\``, ""];
  const all = groups.flatMap(({ lane, tests }) => [lane, ...tests]);
  lines.push(all.length ? `${count(all.length, "lane")} selected: ${tally(all)}.` : "No lane is selected for this commit.", "");
  const byOutcome = new Map();
  const ordered = [...groups].sort((a, b) => RANK.indexOf(a.lane.state) - RANK.indexOf(b.lane.state));
  for (const { lane, own, tests } of ordered) {
    const outcome = described(lane);
    const failed = tests.filter((item) => item.state === LaneState.Failed).map((item) => code(item.test.file));
    const inside = tests.length ? ` (also runs ${count(tests.length, "selected single test")}: ${tally(tests)}${failed.length ? `; failed ${failed.join(", ")}` : ""})` : "";
    if (!byOutcome.has(outcome)) byOutcome.set(outcome, { names: [], single: [] });
    const { names, single } = byOutcome.get(outcome);
    if (lane.test) single.push(code(lane.test.file));
    else names.push(`${code(own ? scriptName(own) : lane.name ?? asWritten(lane.command))}${inside}`);
  }
  for (const [outcome, { names, single }] of byOutcome) {
    const more = single.length - SINGLE_TESTS_NAMED;
    lines.push(`- ${outcome}: ${[...names, ...single.slice(0, SINGLE_TESTS_NAMED), ...(more > 0 ? [`${more} more single tests`] : [])].join(", ")}`);
  }
  if (ci?.jobs.length) {
    lines.push("", "CI checks this change can trigger that no listed lane covers:", "");
    for (const [job, checks] of ci.jobs) lines.push(`- ${job}: ${checks.map(code).join(", ")}`);
  }
  if (ci?.unread) notes = [...notes, `${count(ci.unread, "other triggered CI job")} ${ci.unread === 1 ? "has" : "have"} no single check command to name.`];
  notes = [...notes, ...(ci?.problems ?? [])];
  if (notes.length) lines.push("", ...notes.map((note) => `Note: ${note}`));
  return `${withoutLocalPaths(lines.join("\n")).replace(/\n{3,}/g, "\n\n")}\n`;
}

/** The whole list for `head`, from lanes the caller selected and the records it read. */
export function laneList({ worktree, head, lanes, workflowPath, changedFiles, notes, ...evidence }) {
  const packages = committedScripts(worktree, head);
  const groups = groupLanes(lanes.map((lane) => ({ ...lane, ...laneState(lane.command, { ...evidence, head, limitation: evidence.limitationOf?.(lane.command) }) })), packages);
  const ci = uncoveredCiChecks({ workflows: workflowsAt(worktree, head), changedFiles, lanes: groups, packages, workflowPath });
  return renderLaneList({ head, groups, ci, notes });
}
