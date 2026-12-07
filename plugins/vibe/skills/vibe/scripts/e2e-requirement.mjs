#!/usr/bin/env node
// The e2e specs a change owes locally before its pull request opens, beyond what the graph test selector chose. The
// repository's rule: an e2e lane is satisfied by the graph-selected specs, plus specs the branch's own changes newly
// reach, plus every spec the change adds or edits; without a graph result, by the CI changes job's changed-spec union.
// Changes to shared suite inputs that the workflow cannot narrow require the whole lane even with a graph result.
// A pull request once changed a shared e2e helper, six
// stories and one spec, ran two targeted specs, and broke main in a spec that opens one of those stories by its
// Storybook URL. The graph selector cannot see that edge (a spec reaches its story through the id parameter of the iframe page,
// not an import), so this module computes it: a changed story owes every suite spec that names the story's id, read
// at `head`; a story whose id or whose specs cannot be found completely owes the whole lane.
//
// The provider names the workflow, its change-detection job, the paths-filter step and, per surface, the suite job,
// the filter that decides whether that job runs and the step that lists its narrowable specs. Everything else comes
// from the workflow file at `head` (git show, never a copy): the filter globs, and the classifier step's own shell,
// which runs read-only in a scratch folder holding only the files it reads. A workflow this reader cannot parse, or a
// classifier it cannot run as CI runs it, owes the whole lane when there is no graph result; it never narrows.
//
// Usage: e2e-requirement.mjs --worktree <path> --base <sha> --head <sha>
//   prints one JSON line per surface (no graph result: the changes-job fallback); nothing when no provider declares one.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, lstatSync, readlinkSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

import { containerizedIntent } from "../../../lib/vibe/scripts/docker-disk-admission.mjs";
import { LANE_RECORDS_FILE } from "./lane-outcomes.mjs";
import { E2E_SELECTION_KEYS, laneRunCommit } from "./lane-run-witness.mjs";
import { witnessProblem } from "./lane-witness-check.mjs";
import { attestedNativeLanes, nativeCiRecipe, nativeSelectorWitness } from "../../../lib/handoff/scripts/native-lane-evidence.mjs";

const { absoluteGitDir, git } = await vibeCore("lib/vibe/scripts/session-record.mjs");
const { boundWith, installedProviders } = await vibeCore("lib/vibe/scripts/provider.mjs");

export const E2eSurface = Object.freeze({ Web: "web", Desktop: "desktop" });
export const NO_GRAPH = "no graph test selection for this change: the changes job's changed-spec union applies";
export const FULL_LANE = "full";
// The repo's web Playwright lanes (`pnpm test:e2e`, `pnpm test:web-smoke`); a lane naming desktop is the Electron one.
const WEB_E2E_LANE = /\b(?:test:e2e|test:web-smoke)\b/;
// Match the desktop path, workspace selector, or the npm script suffix used by the runners.
const DESKTOP_LANE = /(?:^|[\s/=:])desktop(?=$|[\s/:'"])/;
const STORY = /\.stories\.[cm]?[jt]sx?$/;
const SPEC = /\.spec\.[cm]?[jt]sx?$/;
const STORY_URL = `iframe.html${"?id="}`;
const DEFAULT_EXPORT = /^export default (?:(\{)|([A-Za-z_$][\w$]*);?\s*$)/;
const META_TITLE = /^ {2}title:\s*(["'`])((?:(?!\1).)*)\1,?\s*$/;
const WRAPPED_TITLE_KEY = /^ {2}title:\s*$/;
const FILES_OUTPUT = /^\$\{\{\s*steps\.([A-Za-z0-9_-]+)\.outputs\.([A-Za-z0-9_-]+)_files\s*\}\}$/;
const EVENT_EXPRESSION = /^\$\{\{\s*github\.event_name\s*\}\}$/;
const EXPRESSION = /\$\{\{/;
const PATH_TOKEN = /[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+/g;
const SAFE_SHELL_WORD = /^[\w@%+=:,./-]+$/;
const CLASSIFIER_TIMEOUT_MS = 10_000;
const GREP_BUFFER = 256 * 1024 * 1024;
// Where a lane this machine recorded not-run does run (orchestrator ruling).
export const RUN_ELSEWHERE = Object.freeze({
  [E2eSurface.Web]: "in the containerized web lane, or on the heavy host with pre-pr-lanes.mjs run --fleet-where remote",
  [E2eSurface.Desktop]: "in cloud validation, which runs the whole Desktop suite, or on the heavy host with pre-pr-lanes.mjs run --fleet-where remote",
});
// Lane results pre-pr-lanes.mjs check accepts as a run of the lane (a cached record is not one; not-run is left to CI).
const RAN_RESULTS = new Set(["pass", "env-skip", "main-preexisting"]);

/**
 * What the change from `base` to `head` owes each e2e lane the provider declares:
 * `[{ surface, required, full, reasons, lane, specs }]`. `specs` are the specs owed beyond the graph selection (those a
 * changed story's id reaches, those that import a file the change adds, and the surface's changed specs). `full` is true
 * for a changed story whose specs cannot be found completely, a shared input the workflow cannot narrow,
 * or a change the changes job's union cannot narrow when there is no graph result. `reasons` name the story ids that
 * added specs, the incomplete story, or the missing graph and the paths the union could not narrow.
 * `binding` is the session's provider binding; with none (a row outside a vibe session) the installed provider serving
 * this repository's origin is read. `files` replaces the committed diff with the caller's changed-file set, read from
 * the worktree (uncommitted files included). [] when no provider declares a workflow for this repository.
 */
export function e2eLaneRequirement(worktree, { base, head, binding = null, files, graphSelection = null, providers } = {}) {
  const declared = declaredRequirement(worktree, binding, providers);
  if (!declared) return [];
  const source = files ? worktreeSource(worktree, head) : treeSource(worktree, head);
  const changed = files ? [...new Set(files)].sort() : changedFiles(worktree, base, head);
  const added = base ? changed.filter((file) => !existsAt(worktree, base, file)) : [];
  const surfaces = Object.entries(declared.surfaces ?? {});
  let workflow;
  try {
    workflow = readWorkflow(worktree, head, declared);
  } catch (error) {
    const why = `${declared.workflow} at ${head.slice(0, 12)} cannot be read as CI reads it (${error.message})`;
    return surfaces.map(([surface, spec]) => ({ surface, required: true, full: true, reasons: [why], lane: laneName(declared, spec), specs: [] }));
  }
  const context = { worktree, head, base, source, changed, added, declared, workflow, fromWorktree: Boolean(files) };
  return surfaces.map(([surface, spec]) => surfaceRequirement(context, surface, spec, graphSelection?.[surface]));
}

/**
 * What the change still owes after `receipts`, the passing local runs (`[{ surface, full, specs }]`; a `full` run of a
 * surface covers all of it), and `notRun`, the lanes recorded not-run (recordedE2eEvidence's): `[{ surface, spec, reason }]`,
 * with `spec` "full" where only the whole lane will do, and [] when nothing is owed. A not-run lane satisfies nothing
 * unless its record quotes the skip ruling that waived it (orchestrator ruling); otherwise its rows stay owed
 * and their reason names where the lane does run. `graphSelection` and the other options are e2eLaneRequirement's.
 */
export function missingE2eSpecs(worktree, { receipts = [], notRun = [], ...options } = {}) {
  return e2eLaneRequirement(worktree, options).filter((row) => row.required).flatMap((row) => {
    const runs = receipts.filter((receipt) => receipt?.surface === row.surface);
    if (runs.some((receipt) => receipt.full === true)) return [];
    const left = notRun.filter((entry) => entry?.surface === row.surface);
    if (left.some((entry) => entry.ruling)) return [];
    const where = left.length ? `; recorded not-run here, which satisfies nothing: run it ${RUN_ELSEWHERE[row.surface]}` : "";
    if (row.full) return [{ surface: row.surface, spec: FULL_LANE, reason: `${row.reasons.join("; ")}${where}` }];
    const ran = new Set(runs.flatMap((receipt) => receipt.specs ?? []));
    const owed = [...new Set([...(options.graphSelection?.[row.surface] ?? []), ...row.specs])].sort();
    return owed.filter((spec) => !ran.has(spec)).map((spec) => ({ surface: row.surface, spec,
      reason: `${row.specs.includes(spec) ? specReason(row) : "selected by the graph"}${where}` }));
  });
}

function specReason(row) {
  const ids = row.reasons.filter((reason) => reason !== NO_GRAPH);
  return ids.length ? `changed, reached by an added file, or naming a changed story (${ids.join(", ")})` : "changed or reached by an added file";
}

/** Whether a lane is the repo's local web e2e lane. */
export function isWebE2eLane(lane) {
  return WEB_E2E_LANE.test(lane) && !DESKTOP_LANE.test(lane);
}

/** Whether a lane is the repo's Desktop Electron e2e lane. */
export function isDesktopE2eLane(lane) {
  return WEB_E2E_LANE.test(lane) && DESKTOP_LANE.test(lane);
}

/** The e2e surface a recorded lane command runs, or null: the web Playwright lane or its containerized form, or the Desktop one. */
export function laneSurface(command) {
  if (isDesktopE2eLane(command)) return E2eSurface.Desktop;
  if (isWebE2eLane(command) || (!DESKTOP_LANE.test(command) && containerizedIntent("sh", ["-c", command]))) return E2eSurface.Web;
  return null;
}

/** A plain full-lane name is insufficient when the command or its witnessed environment filters the run. */
function ranWholeE2e({ command, environment, targeted }) {
  if (targeted || /\btest:web-smoke\b/.test(command)) return false;
  const args = /(?:^|\s)(?:--(?:grep(?:-invert)?|project|shard|last-failed|only-changed|list)|-g)(?=\s|=|$)/;
  if (args.test(command) || /\btest:e2e\b.*\s[^\s]*\.spec\.[cm]?[jt]sx?/.test(command)) return false;
  return !E2E_SELECTION_KEYS.some((key) => {
    const assignment = new RegExp(`(?:^|\\s)${key}=(?:"([^"]*)"|'([^']*)'|([^\\s]*))`).exec(command);
    return Boolean(assignment ? (assignment[1] ?? assignment[2] ?? assignment[3]) : environment?.[key]);
  });
}

/**
 * The e2e evidence pre-pr-lanes.mjs recorded for `head` (default: the worktree's HEAD) in the session's lane records.
 * `receipts`: one per witnessed e2e lane run that `check` accepts as run (`pass`, `env-skip`, `main-preexisting`), `full`
 * when it ran without a spec, tag, shard or project filter, with the known specs otherwise. `notRun`: the e2e lanes recorded not-run, with the record's reason
 * and the skip ruling it quotes (`{ id, source }`, else null); only a quoted ruling lets one stand in for a run. `graphSelection`: the union of the graph selections the targeted records carry,
 * null when none does. No records (a worktree outside a vibe session) is empty evidence; an unparseable file throws.
 */
export function recordedE2eEvidence(worktree, { head, native = false, binding } = {}) {
  const empty = { graphSelection: null, receipts: [], notRun: [] };
  let file;
  try { file = path.join(git(worktree, ["rev-parse", "--absolute-git-dir"]), LANE_RECORDS_FILE); } catch { return empty; }
  let text;
  try { text = readFileSync(file, "utf8"); } catch (error) { if (error?.code !== "ENOENT") throw error; text = "[]"; }
  const records = JSON.parse(text);
  if (!Array.isArray(records)) throw new Error(`${file} is not a list of lane records`);
  const at = head ?? git(worktree, ["rev-parse", "HEAD"]);
  const current = records.filter((record) => record?.head === at && typeof record.command === "string" && laneSurface(record.command));
  const ran = current.filter((record) => RAN_RESULTS.has(record.result) && laneRunCommit(record) === at && !witnessProblem(record));
  const receipts = ran.map((record) => ({ surface: laneSurface(record.command), lane: record.command, result: record.result,
    full: ranWholeE2e(record), specs: Array.isArray(record.targeted?.specs) ? [...record.targeted.specs] : [] }));
  const recipe = native && !receipts.some(receipt => receipt.surface === E2eSurface.Desktop && receipt.full)
    ? nativeCiRecipe(worktree, binding ?? undefined) : null;
  if (recipe?.desktop) {
    for (const { row, id } of attestedNativeLanes(worktree, at)) {
      const environment = nativeSelectorWitness(worktree, at, id, recipe.command, E2E_SELECTION_KEYS);
      if (!environment) continue;
      for (const { lane, mode } of row.lanes) {
        if (mode !== "executed" || lane.replace(/^(?:DESKTOP_E2E_(?:SMOKE_TAG|CHANGED_SPECS|SHARD)='' )*/, "") !== recipe.desktop ||
            !ranWholeE2e({ command: lane, environment })) continue;
        receipts.push({ surface: E2eSurface.Desktop, lane, result: "pass", full: true, specs: [] });
      }
    }
  }
  const notRun = current.filter((record) => record.result === "not-run").map((record) => ({ surface: laneSurface(record.command),
    lane: record.command, reason: record.reason ?? null, ruling: quotedRuling(record) }));
  let graphSelection = null;
  for (const result of ran.map((record) => record.targeted?.graph?.result).filter(Boolean)) {
    for (const surface of Object.values(E2eSurface)) {
      if (!Array.isArray(result[surface])) continue;
      graphSelection ??= {};
      graphSelection[surface] = [...new Set([...(graphSelection[surface] ?? []), ...result[surface]])].sort();
    }
  }
  return { graphSelection, receipts, notRun };
}

/**
 * The `recipes.e2eRequirement` block of the provider serving this worktree's origin (its `memory.repository.remote`),
 * or null: the bound provider's in a session, else each installed one's.
 */
function declaredRequirement(worktree, binding, providers) {
  let origin = "";
  try { origin = git(worktree, ["config", "--get", "remote.origin.url"]); } catch { return null; }
  const contracts = binding ? [boundWith(binding, "recipes")?.contract] : (providers ?? installedProviders({ cwd: worktree })).map((item) => item.contract);
  for (const contract of contracts) {
    const remote = contract?.data?.memory?.repository?.remote;
    const block = contract?.data?.recipes?.e2eRequirement;
    if (block && typeof remote === "string" && new RegExp(remote).test(origin)) return block;
  }
  return null;
}

/** Whether a provider (the bound one, else each installed one) declares e2e lanes for this repository's origin. */
export function e2eRequirementDeclared(worktree, binding = null) {
  return declaredRequirement(worktree, binding) !== null;
}

function laneName(declared, spec) {
  return `${path.posix.basename(declared.workflow)}:${spec.job}`;
}

function changedFiles(worktree, base, head) {
  return git(worktree, ["diff", "--name-only", "--no-renames", "-z", base, head, "--"]).split("\0").filter(Boolean).sort();
}

function existsAt(worktree, commit, file) {
  return spawnSync("git", ["-C", worktree, "cat-file", "-e", `${commit}:${file}`]).status === 0;
}

function surfaceRequirement(context, surface, spec, graphSelection) {
  const { declared, workflow, changed } = context;
  const lane = laneName(declared, spec);
  const row = (fields) => ({ surface, required: true, full: false, reasons: [], lane, specs: [], ...fields });
  let runs, suiteGlobs, classifier;
  try {
    const globs = (key) => {
      if (!workflow.filters[key]) throw new Error(`the ${workflow.filterStep} step declares no ${key} filter`);
      return workflow.filters[key];
    };
    runs = changed.filter((file) => globs(spec.runs).some((glob) => glob.test(file)));
    classifier = workflow.steps.get(spec.classifier);
    if (!classifier) throw new Error(`the changes job has no ${spec.classifier} step`);
    suiteGlobs = globs(classifierInput(classifier).filter);
  } catch (error) {
    return row({ full: true, reasons: [`${declared.workflow}: ${error.message}`] });
  }
  const inSuite = (file) => suiteGlobs.some((glob) => glob.test(file));
  const stories = storyReach(context, inSuite);
  const reached = newlyReached(context, inSuite);
  const changedSpecs = changed.filter((file) => SPEC.test(file) && inSuite(file) && context.source.exists(file));
  if (runs.length === 0 && stories.specs.length === 0 && stories.incomplete.length === 0 && reached.length === 0) {
    return row({ required: false });
  }
  const owed = (extra) => [...new Set([...stories.specs, ...reached, ...extra])].sort();
  if (stories.incomplete.length) return row({ full: true, reasons: stories.incomplete, specs: owed(changedSpecs) });
  const suite = changed.filter(inSuite);
  if (Array.isArray(graphSelection)) {
    const shared = suite.filter((file) => !SPEC.test(file));
    try {
      if (shared.length && runClassifier(context, classifier, shared).length === 0) {
        return row({ full: true, reasons: shared, specs: owed(changedSpecs) });
      }
    } catch (error) {
      return row({ full: true, reasons: [`${spec.classifier} could not check shared inputs (${error.message})`], specs: owed(changedSpecs) });
    }
    return row({ reasons: stories.ids, specs: owed(changedSpecs) });
  }
  if (suite.length === 0) return row({ reasons: [NO_GRAPH, ...stories.ids], specs: owed([]) });
  try {
    // The whole set decides, as in CI; each path is then asked alone so the reasons name only those it cannot narrow.
    const narrowed = runClassifier(context, classifier, suite);
    if (narrowed.length > 0) return row({ reasons: [NO_GRAPH, ...stories.ids], specs: owed(changedSpecs) });
    const blocking = suite.filter((file) => runClassifier(context, classifier, [file]).length === 0);
    return row({ full: true, reasons: [NO_GRAPH, ...(blocking.length ? blocking : suite)], specs: owed(changedSpecs) });
  } catch (error) {
    return row({ full: true, reasons: [NO_GRAPH, `${spec.classifier} could not run as CI runs it (${error.message})`], specs: owed(changedSpecs) });
  }
}

/**
 * The suite specs that name a changed story's Storybook id (its component id, the sanitized meta title, which every
 * story id in the file starts with), directly or through a helper they import. `incomplete` names each story whose
 * title is not a plain literal, or whose id appears in a helper no spec imports by name.
 */
function storyReach(context, inSuite) {
  const ids = new Map();
  const incomplete = [];
  for (const file of context.changed.filter((entry) => STORY.test(entry))) {
    const text = context.source.read(file) ?? (context.base ? showAt(context.worktree, context.base, file) : null);
    const title = text === null ? null : metaTitle(text);
    if (title === null) incomplete.push(`${file}: no literal Storybook title to derive its story ids from`);
    else ids.set(storybookId(title), file);
  }
  if (ids.size === 0 && incomplete.length === 0) return { specs: [], ids: [], incomplete };
  // A surface none of whose specs opens a story by URL, itself or through a helper it imports, cannot reach one.
  const opening = [...new Set(context.source.grep([STORY_URL]).map(({ file }) => file).filter(inSuite))];
  if (!opening.some((file) => SPEC.test(file) || importingSpecs(context, inSuite, file).length > 0)) return { specs: [], ids: [], incomplete: [] };
  if (ids.size === 0) return { specs: [], ids: [], incomplete };
  // A spec may hold the component id alone and append the story name; any other file counts only for a whole story id.
  const named = (id, file) => new RegExp(`(?<![a-z0-9-])${escapeRegExp(id)}${SPEC.test(file) ? "(?![a-z0-9]|-(?!-)|\\.stories\\.)" : "--[a-z0-9]"}`);
  const hits = context.source.grep([...ids.keys()]).filter(({ file }) => inSuite(file));
  const specs = new Set();
  const used = new Set();
  for (const id of ids.keys()) {
    const files = [...new Set(hits.filter(({ file, line }) => named(id, file).test(line)).map(({ file }) => file))];
    for (const file of files) {
      const reaching = SPEC.test(file) ? [file] : importingSpecs(context, inSuite, file);
      if (reaching.length === 0) incomplete.push(`${ids.get(id)}: story id ${id} appears in ${file}, which no spec imports by name`);
      for (const spec of reaching) { specs.add(spec); used.add(id); }
    }
  }
  return { specs: [...specs].sort(), ids: [...used].sort(), incomplete };
}

/** Suite specs that import a non-spec file the change adds, which the trunk-indexed graph cannot have seen. */
function newlyReached(context, inSuite) {
  const specs = new Set();
  for (const file of context.added.filter((entry) => inSuite(entry) && !SPEC.test(entry) && context.source.exists(entry))) {
    for (const spec of importingSpecs(context, inSuite, file)) specs.add(spec);
  }
  return [...specs].sort();
}

/** Suite specs whose import specifier ends in `file`'s module name (`.../<name>` or `.../<name>.<ext>`). */
function importingSpecs(context, inSuite, file) {
  const name = path.posix.basename(file).replace(/\.[cm]?[jt]sx?$/, "");
  const specifier = new RegExp(`(?:from|import\\()\\s*["'][^"']*/${escapeRegExp(name)}(?:\\.[cm]?[jt]sx?)?["']`);
  return [...new Set(context.source.grep([`/${name}`]).filter(({ file: hit, line }) => hit !== file && SPEC.test(hit) && inSuite(hit) && specifier.test(line))
    .map(({ file: hit }) => hit))].sort();
}

/** The default-exported Storybook meta's `title` when it is a plain string literal, else null. */
export function metaTitle(text) {
  const lines = text.split("\n");
  let start = -1;
  for (const [index, line] of lines.entries()) {
    const match = DEFAULT_EXPORT.exec(line);
    if (!match) continue;
    if (match[1]) { start = index; break; }
    const declaration = new RegExp(`^(?:export )?(?:const|let|var) ${escapeRegExp(match[2])}\\b[^=]*=\\s*\\{\\s*$`);
    start = lines.findIndex((entry) => declaration.test(entry));
    break;
  }
  if (start < 0) return null;
  const titles = [];
  const body = lines.slice(start + 1);
  for (const [index, line] of body.entries()) {
    if (/^\}/.test(line)) break;
    // A formatter wraps a long title onto the line after its key.
    const match = META_TITLE.exec(WRAPPED_TITLE_KEY.test(line) ? `  title: ${(body[index + 1] ?? "").trim()}` : line);
    if (match) titles.push(match[1] === "`" && match[2].includes("${") ? null : match[2]);
  }
  return titles.length === 1 ? titles[0] : null;
}

/** Storybook's id for a title (its `sanitize`): lower case, punctuation and spaces to single dashes. */
export function storybookId(title) {
  return title.toLowerCase().replace(/[ ’–—―′¿'`~!@#$%^&*()_|+\-=?;:'",.<>{}[\]\\/]/gi, "-").replace(/-+/g, "-").replace(/^-+/, "").replace(/-+$/, "");
}

function showAt(worktree, commit, file) {
  const result = spawnSync("git", ["-C", worktree, "show", `${commit}:${file}`], { encoding: "utf8", maxBuffer: GREP_BUFFER });
  return result.status === 0 ? result.stdout : null;
}

/** Reads, lists and greps the committed tree at `head`. */
function treeSource(worktree, head) {
  return {
    read: (file) => showAt(worktree, head, file),
    exists: (file) => existsAt(worktree, head, file),
    grep: (patterns) => grepLines(worktree, [head], patterns, `${head}:`),
  };
}

/** Reads, lists and greps the worktree's files as they are now, untracked ones included. */
function worktreeSource(worktree) {
  const on = (file) => path.join(worktree, file);
  return {
    read: (file) => { try { return readFileSync(on(file), "utf8"); } catch { return null; } },
    exists: (file) => { try { return lstatSync(on(file)).isFile() || lstatSync(on(file)).isSymbolicLink(); } catch { return false; } },
    grep: (patterns) => grepLines(worktree, ["--untracked"], patterns, ""),
  };
}

/** `git grep -F` for any of `patterns`, as `{ file, line }`; a grep that fails throws. */
function grepLines(worktree, scope, patterns, prefix) {
  const result = spawnSync("git", ["-C", worktree, "grep", "-I", "-F", ...patterns.flatMap((pattern) => ["-e", pattern]), ...scope, "--"],
    { encoding: "utf8", maxBuffer: GREP_BUFFER });
  if (result.status === 1) return [];
  if (result.status !== 0) throw new Error(`git grep failed: ${(result.stderr ?? "").trim()}`);
  return result.stdout.split("\n").filter(Boolean).map((entry) => {
    const rest = entry.slice(prefix.length);
    const at = rest.indexOf(":");
    return { file: rest.slice(0, at), line: rest.slice(at + 1) };
  });
}

/** The classifier step's inputs: the filter whose `_files` list it reads, the env name, and the event variable. */
function classifierInput(step) {
  let input = null;
  const env = {};
  for (const [key, value] of Object.entries(step.env)) {
    const files = FILES_OUTPUT.exec(value);
    if (files) {
      if (input) throw new Error(`${step.id} reads more than one changed-file list`);
      input = { filter: files[2], name: key };
    } else if (EVENT_EXPRESSION.test(value)) {
      env[key] = "pull_request";
    } else if (EXPRESSION.test(value)) {
      throw new Error(`${step.id} binds ${key} to an expression this reader cannot evaluate`);
    } else {
      env[key] = value;
    }
  }
  if (!input) throw new Error(`${step.id} reads no changed-file list`);
  if (!step.run || EXPRESSION.test(step.run)) throw new Error(`${step.id} has no plain shell run`);
  return { ...input, env };
}

/**
 * Runs the classifier step's own shell, as the changes job runs it on a pull request, in the worktree's private Git
 * directory. Its scratch folder holds the changed suite files and every repository file its script names, as they are
 * at `head`. Returns the specs it names and removes the scratch folder after execution.
 */
function runClassifier({ worktree, head, fromWorktree }, step, suite) {
  const input = classifierInput(step);
  const scratch = mkdtempSync(path.join(absoluteGitDir(worktree), "vibe-e2e-classifier-"));
  try {
    const tree = path.join(scratch, "tree");
    mkdirSync(tree);
    const scripts = [...new Set(step.run.match(PATH_TOKEN) ?? [])];
    for (const file of [...new Set([...suite, ...scripts])]) materialize(worktree, head, tree, file, fromWorktree && suite.includes(file));
    const output = path.join(scratch, "output");
    writeFileSync(output, "");
    const result = spawnSync("bash", ["-c", step.run], { cwd: tree, encoding: "utf8", timeout: CLASSIFIER_TIMEOUT_MS,
      env: { PATH: process.env.PATH, ...input.env, [input.name]: suite.map(shellWord).join(" "), GITHUB_OUTPUT: output } });
    if (result.status !== 0) throw new Error(`exit ${result.status ?? result.signal}: ${(result.stderr ?? "").trim().split("\n").at(-1) ?? ""}`);
    const lines = readFileSync(output, "utf8").split("\n").filter(Boolean);
    if (lines.length !== 1 || !lines[0].includes("=")) throw new Error(`wrote ${lines.length} outputs, not one`);
    return lines[0].slice(lines[0].indexOf("=") + 1).split(/\s+/).filter(Boolean);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Writes `file` under `tree` as it is in the worktree now (`fromWorktree`) or at `head`; a symlink stays one, an absent file stays absent. */
function materialize(worktree, head, tree, file, fromWorktree) {
  const target = path.join(tree, file);
  if (!target.startsWith(`${tree}${path.sep}`)) return;
  if (fromWorktree) {
    let stat;
    try { stat = lstatSync(path.join(worktree, file)); } catch { return; }
    mkdirSync(path.dirname(target), { recursive: true });
    if (stat.isSymbolicLink()) symlinkSync(readlinkSync(path.join(worktree, file)), target);
    else if (stat.isFile()) writeFileSync(target, readFileSync(path.join(worktree, file)));
    return;
  }
  const entry = git(worktree, ["ls-tree", "-z", head, "--", file]).split("\0").find((line) => line.endsWith(`\t${file}`));
  if (!entry) return;
  const [mode, type, object] = entry.split("\t")[0].split(" ");
  if (type !== "blob") return;
  mkdirSync(path.dirname(target), { recursive: true });
  const blob = spawnSync("git", ["-C", worktree, "cat-file", "blob", object], { maxBuffer: GREP_BUFFER });
  if (blob.status !== 0) throw new Error(`cannot read classifier input ${file}`);
  const content = blob.stdout;
  if (mode === "120000") symlinkSync(content.toString("utf8"), target);
  else writeFileSync(target, content);
}

/** A path as the paths-filter action's `list-files: shell` writes it: bare when safe, else single-quoted. */
function shellWord(file) {
  return SAFE_SHELL_WORD.test(file) ? file : `'${file.replaceAll("'", "'\\''")}'`;
}

/**
 * The parts of the workflow at `head` the requirement reads: the change-detection job's steps by id, and the
 * paths-filter step's filters as glob matchers. Throws on any shape it does not recognize.
 */
export function readWorkflow(worktree, head, declared) {
  const text = git(worktree, ["show", `${head}:${declared.workflow}`]);
  const steps = jobSteps(text.split("\n"), declared.changesJob);
  const filterStep = steps.get(declared.filterStep);
  if (!filterStep?.with.filters) throw new Error(`the ${declared.changesJob} job has no ${declared.filterStep} step with filters`);
  return { steps, filters: parseFilters(filterStep.with.filters), filterStep: declared.filterStep };
}

const indentOf = (line) => line.length - line.trimStart().length;
const isBlankOrComment = (line) => line.trim() === "" || line.trimStart().startsWith("#");

/** The steps of job `name` under `jobs:`, by id. */
function jobSteps(lines, name) {
  const jobsAt = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  if (jobsAt < 0) throw new Error("no jobs");
  const start = lines.findIndex((line, index) => index > jobsAt && new RegExp(`^ {2}${escapeRegExp(name)}:\\s*$`).test(line));
  if (start < 0) throw new Error(`no ${name} job`);
  let end = start + 1;
  while (end < lines.length && (isBlankOrComment(lines[end]) || indentOf(lines[end]) > 2)) end += 1;
  const job = lines.slice(start + 1, end);
  const stepsAt = job.findIndex((line) => /^ {4}steps:\s*$/.test(line));
  if (stepsAt < 0) throw new Error(`the ${name} job has no steps`);
  const items = [];
  let itemIndent = null;
  for (const line of job.slice(stepsAt + 1)) {
    if (isBlankOrComment(line)) { if (items.length) items.at(-1).push(line); continue; }
    if (indentOf(line) <= 4) break;
    const dash = /^( *)- /.exec(line);
    itemIndent ??= dash ? dash[1].length : null;
    if (itemIndent === null) throw new Error("steps is not a list");
    if (dash && dash[1].length === itemIndent) items.push([`${" ".repeat(itemIndent + 2)}${line.slice(itemIndent + 2)}`]);
    else items.at(-1).push(line);
  }
  const steps = new Map();
  for (const item of items) {
    const step = mapping(item, itemIndent + 2);
    if (typeof step.id === "string") steps.set(step.id, { id: step.id, env: step.env ?? {}, with: step.with ?? {}, run: step.run ?? null });
  }
  return steps;
}

/** A YAML block mapping at `indent`: plain or quoted scalars, `|` block scalars and nested mappings. */
function mapping(lines, indent) {
  const result = {};
  for (let index = 0; index < lines.length;) {
    const line = lines[index];
    if (isBlankOrComment(line)) { index += 1; continue; }
    if (indentOf(line) !== indent) throw new Error(`unexpected indentation at "${line.trim()}"`);
    const pair = /^ *([A-Za-z0-9_-]+):(?: +(.*?))?\s*$/.exec(line);
    if (!pair) throw new Error(`unrecognized line "${line.trim()}"`);
    let next = index + 1;
    while (next < lines.length && (lines[next].trim() === "" || indentOf(lines[next]) > indent)) next += 1;
    const body = lines.slice(index + 1, next);
    const value = pair[2] ?? "";
    if (/^\|-?$/.test(value)) result[pair[1]] = blockScalar(body);
    else if (value === "") result[pair[1]] = body.some((entry) => !isBlankOrComment(entry)) ? mapping(body, indentOf(body.find((entry) => !isBlankOrComment(entry)))) : "";
    else if (body.some((entry) => !isBlankOrComment(entry))) throw new Error(`multi-line scalar at ${pair[1]}`);
    else result[pair[1]] = scalar(value);
    index = next;
  }
  return result;
}

function blockScalar(lines) {
  const content = lines.filter((line) => line.trim() !== "");
  if (content.length === 0) return "";
  const indent = Math.min(...content.map(indentOf));
  return `${lines.map((line) => line.slice(indent)).join("\n").replace(/\n+$/, "")}\n`;
}

function scalar(value) {
  if (/^'.*'$/.test(value)) return value.slice(1, -1).replaceAll("''", "'");
  if (/^".*"$/.test(value)) return JSON.parse(value);
  if (/^[|>&*!{[]/.test(value)) throw new Error(`unsupported scalar ${value}`);
  return value.replace(/\s+#.*$/, "");
}

/** The paths-filter `filters` text: each key's globs as anchored matchers. */
export function parseFilters(text) {
  const filters = {};
  let key = null;
  for (const line of text.split("\n")) {
    if (isBlankOrComment(line)) continue;
    const name = /^([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (name) { key = name[1]; filters[key] = []; continue; }
    const item = /^\s+-\s+(.+?)\s*$/.exec(line);
    if (!item || key === null) throw new Error(`unrecognized filter line "${line.trim()}"`);
    const glob = scalar(item[1]);
    // Outside this subset the workflow read cannot prove the native planner will skip Desktop.
    if (!/^[A-Za-z0-9._/@*?-]+$/.test(glob)) throw new Error(`unsupported glob ${glob}`);
    filters[key].push(globMatcher(glob));
  }
  return filters;
}

/** A paths-filter glob (picomatch with dotfiles) as an anchored matcher; braces, classes and negation are refused. */
export function globMatcher(glob) {
  if (/[{}[\]!]/.test(glob)) throw new Error(`unsupported glob ${glob}`);
  let source = "";
  for (let index = 0; index < glob.length; index += 1) {
    const rest = glob.slice(index);
    if (rest.startsWith("**/")) { source += "(?:.*/)?"; index += 2; }
    else if (rest === "**") { source += ".*"; index += 1; }
    else if (rest.startsWith("/**") && rest.length === 3) { source += "(?:/.*)?"; index += 2; }
    else if (glob[index] === "*") source += "[^/]*";
    else if (glob[index] === "?") source += "[^/]";
    else source += escapeRegExp(glob[index]);
  }
  return new RegExp(`^${source}$`);
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

if (isEntryPoint(import.meta.url)) {
  const { values } = parseArgs({ options: { worktree: { type: "string" }, base: { type: "string" }, head: { type: "string" } } });
  if (!values.worktree || !values.base || !values.head) {
    process.stderr.write("Usage: e2e-requirement.mjs --worktree <path> --base <sha> --head <sha>\n");
    process.exit(2);
  }
  const { sessionBinding } = await vibeCore("lib/vibe/scripts/provider.mjs");
  for (const row of e2eLaneRequirement(values.worktree, { base: values.base, head: values.head, binding: sessionBinding(values.worktree) })) {
    process.stdout.write(`${JSON.stringify(row)}\n`);
  }
}

/** The skip ruling a not-run record quotes, `{ id, source }`, or null when it names none. */
function quotedRuling(record) {
  const id = typeof record.ruling === "string" ? record.ruling.trim() : "";
  const source = typeof record.rulingSource === "string" ? record.rulingSource.trim() : "";
  return id && source ? { id, source } : null;
}
