#!/usr/bin/env node
// The frozen-render check for handoff and pull-request phases. The inventory's `frozen-render` finding lists frozen v1.0 story
// files whose rendered dependencies the session changed. This renders every
// story in those files once on a Storybook serving the base and once on one
// serving the branch, and once more on the base only when those two differ,
// with --workers browsers rendering stories side by side (half the cores, at
// most 8, by default). It waits for each play to finish, judges the play with
// story-play-verdict.mjs and compares the screenshots pixel for pixel, with
// no threshold (png-diff.mjs). Its CLI owns both Storybook servers through
// verify-storybook-process.mjs, including failure cleanup. Sessions never
// write their own capture loop or supply externally served URLs for this gate.
//
// Usage:
//   frozen-render.mjs --repo <session worktree> --base <base commit>
//                     --base-dir <prepared base worktree>
//                     --story-file <repo-relative story path> [--story-file ...]
//                     --out <dir> [--viewport 1280x800] [--timeout-ms 20000]
//                     [--now <ISO time>] [--workers N] [--cache-dir <dir> | --no-cache]
//   frozen-render.mjs prepare-base --repo <session worktree> --base <base commit>
//                     --story-file <path> [--story-file ...] --dir <new worktree>
//
// A frozen story file the session repaired without changing its title, tags or
// story names (a compile-only repair, the inventory's `compileOnlyV1Repairs`
// test) keeps its story IDs, but its base text may hold the broken play the
// session fixed. Comparing each commit's own story file would then always
// differ. So `prepare-base` makes the base worktree for the base Storybook: a
// detached worktree at the base commit with only those repaired story files
// taken from the session, so both Storybooks run the head's story file and
// only the app code differs. The run names those stories. A frozen story file
// changed in any other way is not compared: its stories block.
//
// Every input that could make two renders of the same code differ is pinned:
// Chromium rasterizes in software on one thread with sRGB color and no LCD
// text or font hinting; each render gets a fresh browser context with one
// viewport, scale 1, en-US, UTC, the light color scheme and reduced motion;
// the page clock is fixed at --now (timers still run, so plays finish); story
// args and globals are the story's own defaults; fonts finish loading before
// the screenshot, and the screenshot disables animations and transitions and
// hides the caret.
//
// Story IDs come from each file's base text. Playwright is loaded from the
// session repo (`playwright` or `@playwright/test`). Each story gets one
// outcome:
//   identical         the play passes on every render and the pixels match
//   unstable-on-base  the two base renders differ, so pixels are not compared
//                     with the branch; the branch's play outcome (verdict and
//                     error text) must still match a base one, and a branch
//                     failure beside a passing base render must match a base
//                     render exactly, pixels included. Does not block;
//                     a cropped diff of the two base renders goes under --out.
//   same-failure      the play fails on the base and fails the same way (same
//                     verdict and error text) on the branch. Does not block.
//   blocking          anything else: a stable base render that changed, a
//                     play that passes on the base and fails on the branch
//                     with no base render reproducing that failure exactly, a
//                     changed failure, or a play outcome the base never had.
//                     Before it is reported the story is rendered twice more
//                     on the base and judged again over every base render, so
//                     a base that only matched itself by chance ends up
//                     unstable-on-base. When the branch's play outcome is one
//                     no base render had, the branch is rendered twice more
//                     too: a branch failure no base render had blocks, and a
//                     branch pass blocks only if one of those reproduces it;
//                     otherwise it is judged against a branch render whose
//                     play a base render had. A cropped diff goes under --out
//                     when the pixels differ.
// Prints per-story outcomes and records unchanged frozen renders for handoff on a pass.
// Artifacts stay under --out. Exit 1 blocks; exit 2 is a usage or setup error.

import { CreationKind, noteCreatedWorktree } from "../../../lib/vibe/scripts/created-worktrees.mjs";
import { parseNameStatus, readGitInventory } from "../../../lib/vibe/scripts/git-inventory.mjs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { availableParallelism } from "node:os";
import { machineSlotLockDir } from "../../../lib/vibe/scripts/owned-state.mjs";
import { readTail } from "../../../lib/vibe/scripts/file-tail.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { TIMED_OUT_EXIT } from "../../vibe/scripts/run-bounded.mjs";
import { PLAY_EVENT_RECORDER, playVerdicts } from "../../vibe/scripts/story-play-verdict.mjs";
import { withVerifyStorybook } from "../../vibe/scripts/verify-storybook-process.mjs";
import { storyId } from "./diff-rules.mjs";
import { decodePng, pixelHash, pngHash } from "./png-diff.mjs";
import { semanticSourceText } from "./qa-impact.mjs";
import { createImportClosure, SOURCE_FILE } from "./source-imports.mjs";
import { lockfileChangesImporterResolution } from "./lockfile-manifest.mjs";
import { frozenLocalInputPredicate, gitBaseReader, PNPM_LOCKFILE, renderRelevantManifest, renderRelevantPackageFields, SELECTION_MAX_BUFFER, storybookImporters } from "./frozen-render-base.mjs";
import { runOwnedCommand, StoppedBySignal, withStopSignal } from "./owned-command.mjs";
import { installStaticBuild, subsetFilesMissing, writeSubsetConfig } from "./frozen-build-output.mjs";
import { baseRenderCache, defaultCacheDir, environmentDigest } from "./frozen-render-cache.mjs";
import { confirmParallelFrozenBlocks, describePlay, FrozenOutcome, playOutcome, repeatedFailureLines, repeatedFailureState } from "./frozen-parallel-confirmation.mjs";
import { classifyStory, frozenStoryEvidence, reportCleanBasePlays, saveScreenshot } from "./frozen-story-verdict.mjs";
import { attachFrozenPlay, captureSettledFrozenScreenshot, frozenPixelBlock, recordFrozenPixelBlock } from "./frozen-render-settlement.mjs";
import { isUnversionedStory, keepsStoryIdentity, storyExportNames, storybookSchemeOf, storyMetaTitle } from "./storybook-taxonomy.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { frozenLayout, repositoryLayout } from "../../vibe/scripts/area-paths.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const { withStableSource } = await vibeCore("lib/vibe/scripts/tested-head.mjs");
const { scriptExitCode } = await vibeCore("lib/vibe/scripts/provider.mjs");
const { fleetHeavyPolicy } = await vibeCore("lib/codex-fleet-monitor/scripts/work-dir.mjs");

const SLOT_LOCK = fileURLToPath(new URL("../../fleet-orchestrator/scripts/slot-lock.sh", import.meta.url));
const RUN_BOUNDED = fileURLToPath(new URL("../../vibe/scripts/run-bounded.mjs", import.meta.url));
const BUILD_SECONDS = "600";
// Preserve a build's timeout status even if the other build also fails.
const PARALLEL_BUILDS = [
  `node=$1; bounded=$2; seconds=${BUILD_SECONDS}; timed_out=${TIMED_OUT_EXIT}; shift 2; pids=()`,
  'while [ "$#" -gt 0 ]; do',
  '  cwd=$1; count=$2; shift 2',
  '  args=("${@:1:$count}"); shift "$count"',
  '  (cd "$cwd" && exec "$node" "$bounded" "$seconds" pnpm "${args[@]}") &',
  '  pids+=("$!")',
  'done',
  'status=0',
  'for pid in "${pids[@]}"; do',
  '  wait "$pid" && continue',
  '  if [ "$?" -eq "$timed_out" ]; then status=$timed_out',
  '  elif [ "$status" -eq 0 ]; then status=1; fi',
  'done',
  'exit "$status"',
].join("\n");
const SLOT_WAIT_SECONDS = "1800";
const DIAGNOSTIC_TAIL = 2000;

export { classifyStory, FrozenOutcome, writeSubsetConfig };
/** Software rasterizing on one thread with fixed color and font handling, as the frozen capture launches Chromium. */
export const DETERMINISTIC_CHROMIUM_ARGS = Object.freeze([
  "--disable-gpu", "--disable-gpu-rasterization", "--disable-partial-raster", "--num-raster-threads=1",
  "--force-color-profile=srgb", "--font-render-hinting=none", "--disable-lcd-text",
]);
export const PINNED_CONTEXT = Object.freeze({ deviceScaleFactor: 1, locale: "en-US", timezoneId: "UTC", colorScheme: "light", reducedMotion: "reduce" });
export const DEFAULT_NOW = "2026-01-01T12:00:00.000Z";
const DEFAULT_VIEWPORT = Object.freeze({ width: 1280, height: 800 });
const DEFAULT_TIMEOUT_MS = 20_000;
const VIEWPORT = /^(\d{2,5})x(\d{2,5})$/;
const FINISH_EVENTS = Object.freeze(["storyFinished", "storyThrewException", "storyErrored", "playFunctionThrewException", "storyMissing", "unhandledErrorsWhilePlaying"]);
const Side = Object.freeze({ Base: "base", BaseAgain: "base-again", Head: "head", BaseConfirm: "base-confirm", HeadConfirm: "head-confirm", BaseExtended: "base-extended" });
/** Extra base renders a blocking story gets before its verdict is reported. */
export const CONFIRM_RENDERS = 2;
// Bound the fresh base repetitions after the initial comparison frame.
export const FLAKY_PLAY_RENDER_LIMIT = 10;
const MAX_DEFAULT_WORKERS = 8;
export const StoryFileChange = Object.freeze({ Unchanged: "unchanged", Repaired: "repaired", Changed: "changed" });
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
// The base story files worth reading for a frozen title or tag.
export const FROZEN_CANDIDATE = String.raw`v1\.0|deprecated`;
const STYLESHEET = /\.(?:css|scss|sass|less)$/i;
// The repository's Storybook preview entry, globals and render manifests (the provider's layout recipe; none without one).
const renderLayout = repo => frozenLayout(repo).value ?? {};
const TOKEN_OR_THEME = /(?:^|\/)(?:tokens?|themes?)(?:\/|\.|-)/i;
const TAILWIND_CONFIG = /(?:^|\/)tailwind\.config\.[cm]?[jt]s$/i;

/** Shared preview inputs and token/theme runtime imports of the main configuration, resolved within each revision. */
export function storybookPreviewImportClosure(baseFiles, headFiles, baseTextAt, headTextAt, layout = repositoryLayout()) {
  const preview = layout.storybookPreviewEntry ? new RegExp(layout.storybookPreviewEntry, "i") : null;
  const main = layout.storybookMainEntry ? new RegExp(layout.storybookMainEntry, "i") : null;
  const walk = (files, textAt) => {
    const readMany = (paths) => new Map(paths.map((file) => [file, textAt(file)]));
    const runtime = createImportClosure(files, readMany, undefined, { valueOnly: true });
    const bindings = createImportClosure(files, readMany, undefined, { bindingsOnly: true });
    const previewEntries = [...files].filter(file => preview?.test(file));
    const mainEntries = [...files].filter(file => main?.test(file));
    // Bare imports can lead to shared CSS and named design sources. A neutral module needs a value binding.
    return [...bindings(previewEntries),
      ...[...runtime(previewEntries)].filter(file => STYLESHEET.test(file) || TOKEN_OR_THEME.test(file)),
      ...[...runtime(mainEntries)].filter(file => TOKEN_OR_THEME.test(file))];
  };
  return new Set([...walk(baseFiles, baseTextAt), ...walk(headFiles, headTextAt)]);
}

/** Global inputs that can affect every frozen story without a direct story import. */
export function isFrozenGlobalInput(file, previewClosure = new Set()) {
  return frozenGlobalInputPredicate(previewClosure)(file);
}

/**
 * `isFrozenGlobalInput` for many files: the provider layout is read and its patterns compiled once, where a call per
 * file reads the layout again each time.
 */
export function frozenGlobalInputPredicate(previewClosure = new Set(), layout = repositoryLayout()) {
  const pattern = (key, flags = "") => (layout[key] ? new RegExp(layout[key], flags) : null);
  const preview = pattern("storybookPreviewEntry", "i");
  const globals = pattern("storybookGlobals");
  const designSources = pattern("storybookDesignSources", "i");
  const manifests = new Set(layout.renderManifests ?? []);
  // Storybook's static build has no manualChunks; one would load CSS outside its importer's graph.
  return (file) => Boolean(preview?.test(file)) || Boolean(designSources?.test(file)) || TAILWIND_CONFIG.test(file)
    || Boolean(globals?.test(file)) || manifests.has(file) || previewClosure.has(file);
}

/**
 * A render manifest whose only JSON change is its release version or its dependency specifiers cannot alter any
 * frozen render: what those specifiers resolve to is the lockfile's, and a pnpm lockfile change counts only when it
 * changes what the render manifests' importers resolve.
 */
export function frozenGlobalInputAffectsRender(file, previewClosure, before, after, warn = console.warn, layout = repositoryLayout()) {
  if (!frozenGlobalInputPredicate(previewClosure, layout)(file)) return false;
  const manifests = layout.renderManifests ?? [];
  if (!manifests.includes(file) || before === null || after === null) return true;
  if (PNPM_LOCKFILE.test(file)) {
    return lockfileChangesImporterResolution(before, after, storybookImporters(file, manifests), { warn: message => warn(message, file) });
  }
  try {
    return JSON.stringify(renderRelevantPackageFields(before)) !== JSON.stringify(renderRelevantPackageFields(after));
  } catch {
    return true;
  }
}

/** Pick separate loopback ports; the verifier still refuses a port already recorded by a peer. */
async function freePort(exclude) {
  for (;;) {
    const server = createServer();
    const port = await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve(server.address().port));
    });
    await new Promise((resolve) => server.close(resolve));
    if (port !== exclude) return port;
  }
}

/** Rebuild a static Storybook under the fleet heavy lock, preserving the prior output until success. */
export async function rebuildStatic(worktree, options = {}) {
  await rebuildStatics([worktree], options);
}

/** The frozen-render callers share the fleet program's host-local slot and heavy-work policy. */
export function frozenHeavySlots(env = process.env, fleetDir = env.FLEET_HOME, worktree = null) {
  const { barred, config } = fleetHeavyPolicy(env, fleetDir, worktree);
  if (barred) {
    throw new Error("the fleet config bars heavy work on this host; run frozen rendering on the heavy host: "
      + "fleet.sh <orchDir> remote slot frozen <owner> <proof worktree> --shipped-plugin-script handoff/scripts/frozen-render-gate.mjs "
      + "--repo <proof worktree> --lead-provider '<provider binding JSON>' --remote-selection '<export JSON>' --emit-remote-result. "
      + "Use --export-remote-selection here first, then --remote-result <file> --base <same pinned SHA> to import the pass.");
  }
  const slots = config.HEAVY_SLOTS || env.HEAVY_SLOTS || "1";
  if (!/^[1-9][0-9]*$/.test(slots)) throw new Error("HEAVY_SLOTS must be a positive decimal integer");
  return slots;
}

/** Admission expired before any static build started. */
export class FrozenSlotBusy extends Error {}

/**
 * Rebuild the static Storybook of every worktree in `worktrees` side by side under one fleet heavy slot, each
 * preserving its prior output until its build succeeds. With `storyFiles`, each build collects only those of them its
 * worktree has, through a generated config directory beside `.storybook` that reuses its main and preview
 * (`writeSubsetConfig`); story IDs come from the files' own titles, so they match a full build's. Aborting `signal` stops
 * the slot wait or build it started and rejects with the abort reason.
 */
export async function rebuildStatics(worktrees, { run = runOwnedCommand, env = process.env, storyFiles = null, fleetDir, worktree = worktrees.at(-1), signal } = {}) {
  const slots = frozenHeavySlots(env, fleetDir, worktree);
  const slotRoot = machineSlotLockDir(env);
  mkdirSync(slotRoot, { recursive: true, mode: 0o700 });
  const scratch = mkdtempSync(path.join(slotRoot, "vibe-storybook-build-"));
  try {
    await rebuildInScratch(scratch, slots, worktrees, { run, env, storyFiles, signal });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Keep the build working directory on the checkout so relative imports and CSS source discovery stay stable. */
async function rebuildInScratch(scratch, slots, worktrees, { run, env, storyFiles, signal }) {
  const jobs = worktrees.map((worktree, index) => {
    const storybook = path.join(worktree, "apps", "storybook");
    const output = path.join(storybook, "storybook-static");
    const jobDir = path.join(scratch, String(index));
    mkdirSync(jobDir);
    const present = storyFiles?.filter((file) => existsSync(path.join(worktree, file))) ?? [];
    return { worktree, storybook, output, present, staging: path.join(jobDir, "build"), previous: path.join(jobDir, "previous"),
      configDir: present.length ? writeSubsetConfig(worktree, present, null, path.join(jobDir, ".storybook")) : null };
  });
  const buildArgs = (job) => ["exec", "storybook", "build", ...(job.configDir ? ["--config-dir", job.configDir] : []), "--output-dir", job.staging];
  const label = `frozen-render ${worktrees.map((worktree) => path.basename(worktree)).join(" ")}`;
  const admission = [SLOT_LOCK, "--slots", slots, "--wait-seconds", SLOT_WAIT_SECONDS, "heavy", label];
  let result;
  const descriptors = [];
  let diagnostics = {};
  try {
    for (const channel of ["stdout", "stderr"]) descriptors.push(openSync(path.join(scratch, channel), "wx+", 0o600));
    const options = { cwd: jobs[0].storybook, env, stdio: ["ignore", ...descriptors], ...(signal ? { signal } : {}) };
    result = jobs.length === 1
      ? await run("bash", [...admission, process.execPath, RUN_BOUNDED, BUILD_SECONDS, "pnpm", ...buildArgs(jobs[0])],
        options)
      : await run("bash", [...admission, "bash", "-c", PARALLEL_BUILDS, "frozen-render-builds", process.execPath, RUN_BOUNDED,
        ...jobs.flatMap((job) => [job.storybook, String(buildArgs(job).length), ...buildArgs(job)])], options);
    if (result.error || result.status !== 0 || jobs.some((job) => !existsSync(path.join(job.staging, "index.html")))) {
      diagnostics = { stdout: readTail(descriptors[0], DIAGNOSTIC_TAIL), stderr: readTail(descriptors[1], DIAGNOSTIC_TAIL) };
    }
  } catch (error) {
    result = { error };
  } finally {
    for (const fd of descriptors) closeSync(fd);
  }
  if (result.error || result.status !== 0 || jobs.some((job) => !existsSync(path.join(job.staging, "index.html")))) {
    signal?.throwIfAborted();
    if (result.status === 75 && diagnostics.stderr?.includes("slot-lock: admission deadline exceeded for heavy")) {
      throw new FrozenSlotBusy("the Storybook build is waiting for a heavy slot; retry when one is free");
    }
    const output = ["stdout", "stderr"].flatMap((name) => {
      const tail = diagnostics[name]?.trim();
      return tail ? [`${name}: ${tail}`] : [];
    });
    if (result.status === TIMED_OUT_EXIT) {
      const detail = output.length ? ` ${output.join(" | ")}` : "";
      throw new Error(`Storybook static build timed out after ${BUILD_SECONDS} s. Retry the same frozen-render command.${detail}`);
    }
    const reason = [result.error?.message, ...output].filter(Boolean).join(" | ") || "missing index";
    throw new Error(`Storybook static build failed for the named checkout: ${reason}`);
  }
  // Storybook reads each story entry as a glob, so a path it cannot match is left out with no error; a story the
  // build does not hold would then fail the same way on both sides and pass.
  const unindexed = jobs.filter((job) => job.configDir).flatMap((job) => subsetFilesMissing(job).map((file) => `${file} (${path.basename(job.worktree)})`));
  if (unindexed.length) {
    throw new Error(`Storybook subset build did not index ${unindexed.join(", ")}`);
  }
  signal?.throwIfAborted();
  for (const job of jobs) installStaticBuild(job);
}

function currentHead(worktree) {
  return execFileSync("git", ["-C", worktree, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
}

function resolveCommit(worktree, ref) {
  return execFileSync("git", ["-C", worktree, "rev-parse", `${ref}^{commit}`], { encoding: "utf8" }).trim();
}

/** Own both comparison servers and the `workers` browsers for the whole render, including failures. */
export async function runOwnedFrozenComparison({ repo, baseDir, base, storyFiles, out, viewport, timeoutMs, now, workers = 1, staticBuild = false, cacheDir = null, fleetDir, baseBroken, withCleanBase, signal },
  { withServer = withVerifyStorybook, nextPort = freePort, launch, compare = frozenStoryFiles,
    headOf = currentHead, resolveCommit: resolve = resolveCommit, buildStatic = rebuildStatics } = {}) {
  const basePort = await nextPort();
  const headPort = await nextPort(basePort);
  const baseStatic = path.join(baseDir, "apps", "storybook", "storybook-static");
  const headStatic = path.join(repo, "apps", "storybook", "storybook-static");
  const useStatic = staticBuild || (existsSync(baseStatic) && existsSync(headStatic));
  if (!staticBuild && existsSync(baseStatic) !== existsSync(headStatic)) {
    throw new Error("Frozen render needs both Storybook builds or neither; one side has no build.");
  }
  let comparisonBase = base;
  if (useStatic) {
    comparisonBase = resolve(repo, base);
    const baseHead = headOf(baseDir);
    const head = headOf(repo);
    if (baseHead !== comparisonBase) throw new Error("Prepared base checkout does not match the named base commit.");
    await buildStatic([baseDir, repo], { storyFiles, worktree: repo, ...(fleetDir ? { fleetDir } : {}), ...(signal ? { signal } : {}) });
    if (headOf(baseDir) !== baseHead || headOf(repo) !== head) {
      throw new Error("Storybook checkout head moved during its static build; comparison refused.");
    }
  }
  // From here withVerifyStorybook takes the stop signals; one that arrived before must not start a server.
  signal?.throwIfAborted();
  return withServer(baseDir, basePort, (baseUrl) => withServer(repo, headPort, async (headUrl) => {
    const browsers = [];
    try {
      for (let n = 0; n < workers; n++) browsers.push(await launch());
      const renderMain = withCleanBase && ((stories) => withCleanBase(async (clean) => {
        if (headOf(clean) !== comparisonBase) throw new Error("Clean Storybook checkout does not match the comparison commit");
        await buildStatic([clean], { storyFiles: stories.map((story) => story.overlay), worktree: repo, ...(fleetDir ? { fleetDir } : {}), ...(signal ? { signal } : {}) });
        const mainPort = await nextPort(headPort);
        signal?.throwIfAborted();
        return withServer(clean, mainPort, async (mainUrl) => {
          const outcomes = new Map();
          for (const story of stories) {
            try {
              const render = await renderStory(browsers[0], mainUrl, story.storyId, { viewport, now, timeoutMs: story.timeoutMs, extended: true });
              outcomes.set(story.storyId, { verdict: render.verdict, play: describePlay(render) });
            } catch (error) { outcomes.set(story.storyId, { verdict: "UNAVAILABLE", play: error.message }); }
          }
          return outcomes;
        }, { staticDir: path.join(clean, "apps", "storybook", "storybook-static") });
      }));
      return await compare({ repo, base: comparisonBase, storyFiles, out, viewport, timeoutMs, now, baseUrl, headUrl, browser: browsers[0], browsers, cacheDir,
        ...(baseBroken ? { baseBroken } : {}), ...(renderMain ? { renderMain } : {}) });
    } finally {
      await Promise.all(browsers.map((browser) => browser.close()));
    }
  }, useStatic ? { staticDir: headStatic } : {}),
  useStatic ? { staticDir: baseStatic } : {});
}

/** Every story ID in `storyFiles`, read from their text at `base` in `repo`. */
export function frozenStoryIds(repo, base, storyFiles) {
  return storyFiles.flatMap((file) => {
    const text = baseText(repo, base, file);
    const title = storyMetaTitle(text);
    if (!title) {
      throw new Error(`${file} has no story title at ${base}`);
    }
    return storyExportNames(text).map((name) => storyId(title, name));
  });
}

/** Milliseconds elapsed while `action` runs, recorded under `phase`. */
async function measurePhase(timings, phase, action) {
  const started = performance.now();
  try {
    return await action();
  } finally {
    timings[phase] = Math.round((performance.now() - started) * 1000) / 1000;
  }
}

/**
 * Renders one story in a fresh browser context and returns its play result, screenshot and phase timings.
 * Direct callers get the exact pixel hash. Deferred and referenced results keep the encoded-PNG short circuit.
 */
export async function renderStory(browser, url, id, { viewport = DEFAULT_VIEWPORT, timeoutMs = DEFAULT_TIMEOUT_MS, now = DEFAULT_NOW, extended = false } = {}, dependencies = {}) {
  const timingsMs = { contextCreation: 0, pageLoad: 0, playWait: 0, fonts: 0, screenshot: 0, decode: 0, hash: 0 };
  const decode = dependencies.decodePng ?? decodePng;
  const hashPixels = dependencies.pixelHash ?? pixelHash;
  const hashPng = dependencies.pngHash ?? pngHash;
  const reference = dependencies.reference;
  // A fresh context per render, so storage or cache one render leaves behind never reaches the next.
  const context = await measurePhase(timingsMs, "contextCreation", () => browser.newContext({ viewport, ...PINNED_CONTEXT }));
  try {
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date(now));
    await page.addInitScript(PLAY_EVENT_RECORDER);
    const iframe = `${url.replace(/\/+$/, "")}/iframe.html?id=${encodeURIComponent(id)}&viewMode=story`;
    const loadPage = () => page.goto(iframe, { waitUntil: "load", timeout: timeoutMs });
    await measurePhase(timingsMs, "pageLoad", async () => {
      try { await loadPage(); }
      catch (error) {
        if (error?.name !== "TimeoutError") throw error;
        process.stderr.write(`frozen-render: ${id} page load timed out after ${timeoutMs} ms; retrying once\n`);
        await loadPage();
      }
    });
    let finished = true;
    try {
      // The iframe renders only this story, so an event Storybook sent without a story ID is its own.
      await measurePhase(timingsMs, "playWait", () => page.waitForFunction(([storyIdArg, types]) => (window.__vibePlayEvents ?? [])
        .some((event) => (event.storyId ?? storyIdArg) === storyIdArg && types.includes(event.type)), [id, FINISH_EVENTS], { timeout: timeoutMs }));
    } catch {
      finished = false;
    }
    const events = (await page.evaluate(() => window.__vibePlayEvents ?? [])).map((event) => ({ ...event, storyId: event.storyId ?? id }));
    await measurePhase(timingsMs, "fonts", () => page.evaluate(() => document.fonts.ready.then(() => undefined)));
    const verdict = finished ? playVerdicts(events, [id])[0]
      : { storyId: id, verdict: "FAIL", reason: `the play did not finish within ${timeoutMs} ms` };
    const cause = events.find((event) => event.storyId === id && FINISH_EVENTS.includes(event.type) && event.type !== "storyFinished");
    const failure = cause ? { type: cause.type, message: cause.message ?? null } : null;
    const screenshot = await measurePhase(timingsMs, "screenshot", () => captureSettledFrozenScreenshot(page, timeoutMs, { extended }))
      .catch((error) => attachFrozenPlay(error, { verdict: verdict.verdict, reason: verdict.reason, failure, events, timingsMs }));
    const hash = async (action) => {
      const before = timingsMs.hash;
      const result = await measurePhase(timingsMs, "hash", action);
      timingsMs.hash += before;
      return result;
    };
    // Hash encoded bytes before decoding. A byte-identical screenshot has the reference's exact pixels.
    const rawPngHash = await hash(() => hashPng(screenshot));
    let decodedPixelHash;
    const decodePixels = async () => {
      if (decodedPixelHash !== undefined) return decodedPixelHash;
      const decoded = await measurePhase(timingsMs, "decode", () => decode(screenshot));
      decodedPixelHash = await hash(() => hashPixels(decoded));
      return decodedPixelHash;
    };
    let pixels;
    if (!dependencies.deferPixels) {
      pixels = reference?.rawPngHash === rawPngHash ? reference.pixels : await decodePixels();
    }
    return { verdict: verdict.verdict, reason: verdict.reason, failure,
      pixels, rawPngHash, decodePixels, screenshot, events, timingsMs };
  } finally {
    await context.close();
  }
}

/**
 * Resolves the pixel identities needed by `classifyStory`. One raw-PNG group needs no decode; multiple groups decode
 * one representative each so differently encoded screenshots still compare by their exact decoded pixels.
 */
async function resolvePixelHashes(renders, { exact = false } = {}) {
  const groups = Map.groupBy(renders, (render) => render.rawPngHash);
  if (groups.size === 1 && !exact) {
    for (const render of renders) {
      render.pixels = render.rawPngHash;
      render.pixelsDecoded = false;
    }
    return;
  }
  for (const group of groups.values()) {
    const pixels = group.find((render) => render.pixelsDecoded)?.pixels ?? await group[0].decodePixels();
    for (const render of group) {
      render.pixels = pixels;
      render.pixelsDecoded = true;
    }
  }
}

/** Compare stories in parallel, then isolate blocking candidates after every worker drains. Results keep ID order. */
export async function frozenRenders({ ids, fileCount, baseUrl, headUrl, browser, browsers = [browser], out, viewport, timeoutMs, now, command, base, head, inputs, repairedIds = new Map(), refused = [], baseCache = null, baseBroken = new Map(), renderMain }, renderDependencies = {}) {
  const options = { viewport, timeoutMs, now };
  const storyVerdict = (worker, id) => frozenStory(worker, id,
    { baseUrl, headUrl, out, options, repairedIds, renderDependencies, baseCache, base, parallelPrimary: browsers.length > 1 }).catch(frozenPixelBlock);
  const stories = new Array(ids.length);
  const assignedBrowsers = new Array(ids.length);
  let next = 0;
  let failed = false;
  // Every worker finishes its current story before a failure is reported, so no render outlives the browsers.
  const settled = await Promise.allSettled(browsers.map(async (worker) => {
    while (!failed && next < ids.length) {
      const index = next++;
      assignedBrowsers[index] = worker;
      try {
        stories[index] = await storyVerdict(worker, ids[index]);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }));
  const rejected = settled.find((result) => result.status === "rejected");
  if (rejected) throw rejected.reason;
  if (browsers.length > 1) {
    await confirmParallelFrozenBlocks(stories, out, (id, output, index) =>
      frozenStory(assignedBrowsers[index], id, { baseUrl, headUrl, out: output, options, repairedIds, renderDependencies, pairOnly: true }),
    { base, head, inputs, now: now ?? DEFAULT_NOW, viewport: viewport ?? DEFAULT_VIEWPORT });
  }
  stories.push(...refused.map((story) => ({ ...story, outcome: FrozenOutcome.Blocking })));
  await reportCleanBasePlays(stories, renderMain);
  for (const [id, reason] of baseBroken) {
    const story = stories.find((entry) => entry.storyId === id);
    if (!story?.baseBrokenCandidate) throw new Error(`${id} does not have a confirmed base-only failure with unchanged pixels`);
    story.outcome = FrozenOutcome.BaseBroken;
    story.baseBrokenReason = reason;
  }
  return summarize(stories, { fileCount, out, command, base, head, inputs });
}

/** One story's renders and outcome, as `frozenRenders` records it. */
async function frozenStory(browser, id, { baseUrl, headUrl, out, options, repairedIds, renderDependencies, baseCache, base, pairOnly = false, parallelPrimary = false }) {
  const renders = {};
  const render = async (side, url, settings = options) => {
    renders[side] = await renderStory(browser, url, id, settings, { ...renderDependencies, deferPixels: true })
      .catch((error) => recordFrozenPixelBlock(error, { id, side, renders, save: (frame) => saveScreenshot(out, side, id, frame),
        evidence: () => frozenStoryEvidence(out, id, renders) }));
    saveScreenshot(out, side, id, renders[side]);
  };
  const baseRenders = () => Object.entries(renders).filter(([side]) => side.startsWith(Side.Base)).map(([, rendered]) => rendered);
  const cached = baseCache?.get(id);
  if (cached) {
    renders[Side.Base] = cachedBaseRender(cached, renderDependencies);
    saveScreenshot(out, Side.Base, id, renders[Side.Base]);
  } else {
    await render(Side.Base, baseUrl);
    baseCache?.set(id, renders[Side.Base]);
  }
  await render(Side.Head, headUrl);
  await resolvePixelHashes(Object.values(renders), { exact: pairOnly });
  let { diff, ...result } = classifyStory(baseRenders(), renders[Side.Head]);
  if (!pairOnly && result.outcome === FrozenOutcome.Blocking) {
    await render(Side.BaseAgain, baseUrl);
    await resolvePixelHashes(Object.values(renders));
    if (renders[Side.Base].cached && !sameRender(renders[Side.Base], renders[Side.BaseAgain])) {
      // A cached base a fresh one does not reproduce is stale, never evidence the base varies: judge on fresh renders.
      renders[Side.Base] = renders[Side.BaseAgain];
      delete renders[Side.BaseAgain];
      saveScreenshot(out, Side.Base, id, renders[Side.Base]);
      baseCache.set(id, renders[Side.Base]);
      ({ diff, ...result } = classifyStory(baseRenders(), renders[Side.Head]));
      if (!pairOnly && result.outcome === FrozenOutcome.Blocking) {
        await render(Side.BaseAgain, baseUrl);
        await resolvePixelHashes(Object.values(renders));
      }
    }
    ({ diff, ...result } = classifyStory(baseRenders(), renders[Side.Head]));
  }
  if (!pairOnly && result.outcome === FrozenOutcome.Blocking) {
    // A base that matched itself twice can still vary: a blocking verdict stands only after more base renders agree.
    for (let n = 1; n <= CONFIRM_RENDERS; n++) await render(`${Side.BaseConfirm}-${n}`, baseUrl);
    await resolvePixelHashes(Object.values(renders));
    ({ diff, ...result } = classifyStory(baseRenders(), renders[Side.Head]));
    result.confirmRenders = CONFIRM_RENDERS;
    if (result.outcome !== FrozenOutcome.Blocking) {
      result.reason = `${result.reason} (found by ${CONFIRM_RENDERS} more base renders after a blocking first comparison)`;
    }
  }
  const first = renders[Side.Head];
  if (!pairOnly && result.outcome === FrozenOutcome.Blocking &&
      repeatedFailureState(baseRenders(), [first]).basePassed &&
      baseRenders().some((baseRender) => playOutcome(baseRender) === playOutcome(first))) {
    const initialBlock = { ...result, diff };
    for (let n = baseRenders().length; n <= FLAKY_PLAY_RENDER_LIMIT; n++) {
      await render(`${Side.BaseConfirm}-flaky-${n}`, baseUrl);
      await resolvePixelHashes(Object.values(renders));
      ({ diff, ...result } = classifyStory(baseRenders(), first));
      if (result.outcome === FrozenOutcome.UnstableOnBase) break;
    }
    result.confirmRenders = baseRenders().length - 2;
    if (parallelPrimary && result.outcome === FrozenOutcome.UnstableOnBase) {
      // A reproduced failure settles the play, but post-drain passing pairs can still expose a pixel change.
      const { confirmRenders } = result;
      ({ diff, ...result } = { ...initialBlock, confirmRenders, baseRetryMatched: true });
    } else if (result.outcome === FrozenOutcome.Blocking) {
      // An independent head sample lets the operator compare the observed failure rates.
      for (let n = 2; n <= FLAKY_PLAY_RENDER_LIMIT; n++) await render(`${Side.HeadConfirm}-flaky-${n}`, headUrl);
      await resolvePixelHashes(Object.values(renders));
      result.flakyPlayRenderLimit = FLAKY_PLAY_RENDER_LIMIT;
      result.headConfirmRenders = FLAKY_PLAY_RENDER_LIMIT - 1;
    }
  }
  const confirmedBases = baseRenders();
  const basePlays = new Set(confirmedBases.map(playOutcome));
  const firstPlay = playOutcome(first);
  const changedPlay = !basePlays.has(firstPlay);
  // Keep parallel pixel differences provisional for the assigned worker's post-drain pairs.
  const confirmPixels = !parallelPrimary && first.verdict === "PASS" && basePlays.size === 1 && !changedPlay;
  if (!pairOnly && !result.flakyPlayRenderLimit && result.outcome === FrozenOutcome.Blocking && (confirmPixels || changedPlay)) {
    for (let n = 1; n <= CONFIRM_RENDERS; n++) await render(`${Side.HeadConfirm}-${n}`, headUrl);
    await resolvePixelHashes(Object.values(renders));
    const confirms = Object.entries(renders).filter(([side]) => side.startsWith(Side.HeadConfirm)).map(([, rendered]) => rendered);
    result.headConfirmRenders = CONFIRM_RENDERS;
    if (confirmPixels) {
      // Clear a single transient head frame only when both follow-up renders match the stable base.
      if (confirms.every((confirm) => sameRender(confirm, renders[Side.Base]))) {
        diff = undefined;
        result = { ...result, outcome: FrozenOutcome.Identical, reason: "both branch confirmation renders match the stable base" };
      }
    } else {
      const reproduced = confirms.some((confirm) => playOutcome(confirm) === firstPlay);
      const settled = confirms.find((confirm) => basePlays.has(playOutcome(confirm)));
      const proof = repeatedFailureState(confirmedBases, [first, ...confirms]);
      if (!reproduced && settled && !proof.basePassed && !proof.novelHead) {
        const { headConfirmRenders, confirmRenders } = result;
        ({ diff, ...result } = classifyStory(confirmedBases, settled));
        Object.assign(result, { headConfirmRenders, ...(confirmRenders ? { confirmRenders } : {}) });
        result.reason = `${result.reason ? `${result.reason}; ` : ""}the branch's first play (${first.verdict}: ${describePlay(first)}) did not reproduce in ${CONFIRM_RENDERS} more branch renders`;
      }
    }
  }
  let baseRetry;
  let baseBrokenCandidate;
  if (!pairOnly && result.outcome === FrozenOutcome.Blocking && renders[Side.Head].verdict === "PASS" &&
      baseRenders().every((frame) => frame.verdict === "FAIL")) {
    const timeoutMs = (options.timeoutMs ?? DEFAULT_TIMEOUT_MS) * 2;
    const originalFailure = playOutcome(renders[Side.Base]);
    await render(Side.BaseExtended, baseUrl, { ...options, timeoutMs, extended: true });
    await resolvePixelHashes(Object.values(renders));
    const retried = renders[Side.BaseExtended];
    baseRetry = { commit: base, timeoutMs, verdict: retried.verdict, play: describePlay(retried),
      ...(repairedIds.has(id) ? { overlay: repairedIds.get(id) } : {}) };
    if (retried.verdict === "PASS") {
      const revised = classifyStory([retried], renders[Side.Head]);
      ({ diff, ...result } = { confirmRenders: result.confirmRenders, ...revised });
    } else {
      diff = [retried, renders[Side.Head]];
      const confirmingHead = Object.entries(renders).filter(([side]) => side.startsWith(Side.HeadConfirm));
      baseBrokenCandidate = !baseRetry.overlay && baseRenders().every((frame) => playOutcome(frame) === originalFailure && frame.pixels === renders[Side.Head].pixels) &&
        confirmingHead.length === CONFIRM_RENDERS && confirmingHead.every(([, frame]) => frame.verdict === "PASS" && frame.pixels === retried.pixels);
    }
  }
  // Post-drain pairs hash decoded pixels, so a parallel block keeps its own renders in that domain too.
  if (parallelPrimary && result.outcome === FrozenOutcome.Blocking) await resolvePixelHashes(Object.values(renders), { exact: true });
  const failedHead = parallelPrimary && result.outcome === FrozenOutcome.Blocking && renders[Side.Head].failure?.message;
  const parallelFailurePixels = failedHead ? renders[Side.Head].pixels : null;
  const evidence = diff || result.outcome === FrozenOutcome.Blocking ? frozenStoryEvidence(out, id, renders, diff) : {};
  const order = [Side.Base, Side.BaseAgain, Side.Head, ...Object.keys(renders).filter((side) =>
    side.startsWith(Side.BaseConfirm) || side.startsWith(Side.HeadConfirm) || side === Side.BaseExtended)];
  return { storyId: id, ...result, ...evidence, ...(baseRetry ? { baseRetry } : {}), ...(baseBrokenCandidate ? { baseBrokenCandidate } : {}),
    ...(parallelFailurePixels ? { parallelFailurePixels } : {}), ...(repairedIds.has(id) ? { headStoryFile: repairedIds.get(id) } : {}),
    renders: Object.fromEntries(order.filter((side) => renders[side]).map((side) => {
      const { screenshot, rawPngHash, decodePixels, pixelsDecoded, ...rest } = renders[side];
      return [side, rest];
    })) };
}

/** Whether two renders, their pixel hashes resolved, have the same play outcome and pixels. */
function sameRender(first, second) {
  return playOutcome(first) === playOutcome(second) && first.pixels === second.pixels;
}

/** A cached first base render in `renderStory`'s shape, marked `cached`, with no render time of its own. */
function cachedBaseRender(cached, dependencies) {
  const decode = dependencies.decodePng ?? decodePng;
  const hashPixels = dependencies.pixelHash ?? pixelHash;
  return { verdict: cached.verdict, reason: cached.reason, failure: cached.failure, events: cached.events, rawPngHash: cached.rawPngHash,
    screenshot: cached.screenshot, cached: true, decodePixels: async () => hashPixels(decode(cached.screenshot)),
    timingsMs: { contextCreation: 0, pageLoad: 0, playWait: 0, fonts: 0, screenshot: 0, decode: 0, hash: 0 } };
}

/**
 * What the CLI runs: every story in `storyFiles` (read at `base`), with the line counting story files and
 * their stories in parentheses. It pins HEAD before rendering and withholds the line if HEAD changes.
 */
export async function frozenStoryFiles({ repo, base, storyFiles, cacheDir = null, ...render }) {
  try {
    return await withStableSource(repo, async source => {
      const files = [...new Set(storyFiles)];
      const changes = storyFileChanges(repo, base, files);
      const idsOf = (change) => frozenStoryIds(repo, base, [change.file]);
      const compared = changes.filter((change) => change.change !== StoryFileChange.Changed);
      const repairedIds = new Map(compared.filter((change) => change.change === StoryFileChange.Repaired)
        .flatMap((change) => idsOf(change).map((id) => [id, change.file])));
      const refused = changes.filter((change) => change.change === StoryFileChange.Changed).flatMap((change) => idsOf(change).map((id) => ({
        storyId: id, reason: `${change.file} changed beyond a compile-only repair (${change.headText === null ? "it is gone" : "its title, tags or story names differ"}), so it is not compared`,
      })));
      const command = `frozen-render.mjs --base ${base} --story-file ${files.join(" --story-file ")}`;
      const head = source.head;
      const inputs = frozenInputs(repo, base, files);
      const baseCache = cacheDir ? baseCacheFor({ repo, base, cacheDir, compared, idsOf, render }) : null;
      const summary = await frozenRenders({ ...render, ids: compared.flatMap(idsOf), fileCount: files.length, command, base, head, inputs, repairedIds, refused, baseCache });
      // A source edit during rendering can make the comparison internally inconsistent.
      if (frozenInputs(repo, base, files) !== inputs) {
        const { changeLogLine, ...rest } = summary;
        const invalid = { ...rest, ok: false, inputs: null, lines: [...rest.lines, "the session's files changed during the run; run it again"] };
        writeFileSync(path.join(render.out, "results.json"), JSON.stringify(invalid) + "\n");
        return invalid;
      }
      return summary;
    });
  } catch (error) {
    if (!error.message.startsWith('SOURCE-MOVED')) throw error;
    return { ok: false, lines: [error.message], blocking: [], stories: [] };
  }
}

/**
 * The per-story base render cache for one run: each story ID keyed by its story file's base inputs
 * (`frozenBaseInputDigests`, with a compile-only repaired file's head text as its overlay) and by this run's
 * rendering machine and settings (`environmentDigest`).
 */
function baseCacheFor({ repo, base, cacheDir, compared, idsOf, render }) {
  const overlays = new Map(compared.filter((change) => change.change === StoryFileChange.Repaired).map((change) => [change.file, change.headText]));
  const digests = frozenBaseInputDigests(repo, base, compared.map((change) => change.file), overlays);
  const fileOf = new Map(compared.flatMap((change) => idsOf(change).map((id) => [id, change.file])));
  const environment = environmentDigest({ chromiumVersion: render.browser?.version?.() ?? "unknown", viewport: render.viewport ?? DEFAULT_VIEWPORT,
    now: render.now ?? DEFAULT_NOW, timeoutMs: render.timeoutMs ?? DEFAULT_TIMEOUT_MS });
  const store = baseRenderCache(cacheDir, environment);
  return { get: (id) => store.get(id, digests.get(fileOf.get(id))), set: (id, rendered) => store.set(id, digests.get(fileOf.get(id)), rendered) };
}

/**
 * What each story file's base render depends on, as one digest per file: the git blob of every file in its base
 * import closure and of every global render input at `base`, a render manifest by only its render-relevant content
 * (so a version-only bump or an unrelated lockfile edit on the base keeps the digest), and the head text prepare-base
 * overlays on a compile-only repaired story file.
 */
export function frozenBaseInputDigests(repo, base, storyFiles, overlays = new Map(), layout = renderLayout(repo)) {
  const { baseFiles, baseBlobs, baseText } = gitBaseReader(repo, base);
  const blobIds = new Map(readGitInventory(repo, ["ls-tree", "-r", "-z", base], { maxBuffer: SELECTION_MAX_BUFFER }).split("\0").filter(Boolean).map((line) => {
    const [meta, file] = line.split("\t");
    return [file, meta.split(" ")[2]];
  }));
  const manifests = layout.renderManifests ?? [];
  const token = (file) => {
    if (!manifests.includes(file)) return blobIds.get(file) ?? "absent";
    const relevant = renderRelevantManifest(file, baseText(file), manifests);
    return relevant === null ? blobIds.get(file) ?? "absent" : createHash("sha256").update(relevant).digest("hex");
  };
  const previewClosure = storybookPreviewImportClosure(baseFiles, baseFiles, baseText, baseText, layout);
  const isGlobal = frozenGlobalInputPredicate(previewClosure, layout);
  const localInput = frozenLocalInputPredicate(manifests, baseText);
  const globals = [...baseFiles].filter((file) => isGlobal(file) || localInput(file)).sort().map((file) => `${file}\0${token(file)}`).join("\n");
  const closure = createImportClosure(baseFiles, baseBlobs);
  return new Map(storyFiles.map((storyFile) => {
    const hash = createHash("sha256").update(globals);
    for (const file of [...closure([storyFile])].sort()) hash.update(`\n${file}\0${token(file)}`);
    if (overlays.has(storyFile)) hash.update(`\noverlay\0${createHash("sha256").update(overlays.get(storyFile)).digest("hex")}`);
    return [storyFile, hash.digest("hex")];
  }));
}

/**
 * What the named stories rendered: a digest of their base and branch import
 * closure. Comments and formatting are excluded because they cannot alter a
 * render. Unrelated commits therefore preserve this screen and state evidence.
 */
export function frozenInputs(repo, base, storyFiles = [], layout = renderLayout(repo)) {
  const run = (args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: GIT_MAX_BUFFER, stdio: ["ignore", "pipe", "pipe"] });
  // Base files come through one `git cat-file --batch` per request, not a `git show` per file.
  const { baseFiles, baseBlobs, baseText } = gitBaseReader(repo, base);
  const headFiles = new Set(readGitInventory(repo, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).split("\0").filter(Boolean));
  const changed = [...new Set([
    ...run(["diff", "--name-only", "--no-renames", "-z", base]).split("\0"),
    ...readGitInventory(repo, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0"),
  ].filter(Boolean))];
  const headTexts = new Map();
  const headText = (file) => {
    if (!headTexts.has(file)) {
      const absolute = path.join(repo, file);
      headTexts.set(file, existsSync(absolute) ? readFileSync(absolute, "utf8") : null);
    }
    return headTexts.get(file);
  };
  const previewClosure = storybookPreviewImportClosure(baseFiles, headFiles, baseText, headText, layout);
  const isGlobal = frozenGlobalInputPredicate(previewClosure, layout);
  const localInput = frozenLocalInputPredicate(layout.renderManifests ?? [], baseText, headText);
  const globalInput = (file) => localInput(file) ||
    isGlobal(file) && frozenGlobalInputAffectsRender(file, previewClosure, baseText(file), headText(file), undefined, layout);
  const roots = [...new Set([...(storyFiles.length ? storyFiles : changed), ...changed.filter(globalInput),
    ...[...baseFiles, ...headFiles].filter(localInput)])];
  const walk = (files, readMany) => createImportClosure(files, readMany, (file) => SOURCE_FILE.test(file) || globalInput(file))(roots);
  const readHead = (paths) => new Map(paths.map((file) => [file, headText(file)]));
  const closure = new Set([...walk(baseFiles, baseBlobs), ...walk(headFiles, readHead)]);
  const hash = createHash("sha256");
  for (const file of [...closure].sort()) {
    const absolute = path.join(repo, file);
    const bytes = existsSync(absolute) ? readFileSync(absolute) : null;
    const semantic = bytes && !localInput(file) ? semanticSourceText(file, bytes.toString("utf8")) : null;
    hash.update(`${file}\0${bytes === null ? "deleted" : createHash("sha256").update(semantic ?? bytes).digest("hex")}\n`);
  }
  return hash.digest("hex").slice(0, 16);
}

/**
 * The frozen story files whose rendered dependency closure the diff changed: all of them when a global render input
 * changed, otherwise each whose base or head import closure holds a changed file other than itself. The closures
 * follow value imports only: a type-only edge cannot change what a story renders. `changed` holds
 * `{ path, oldPath }` entries; `baseText` and `headText` read one file (null when absent); `baseBlobs` optionally reads
 * many base files at once.
 */
export function frozenAffectedStoryFiles({ changed, stories, baseFiles, headFiles, baseText, headText, baseBlobs, warn, layout = repositoryLayout() }) {
  if (stories.length === 0) return [];
  const paths = (entry) => [entry.path, entry.oldPath].filter(Boolean);
  const changedFiles = new Set(changed.flatMap(paths));
  const readAll = (read) => (files) => new Map(files.map((file) => [file, read(file)]));
  const valueOnly = { valueOnly: true };
  const baseClosure = createImportClosure(baseFiles, baseBlobs ?? readAll(baseText), undefined, valueOnly);
  const headClosure = createImportClosure(headFiles, readAll(headText), undefined, valueOnly);
  const previewClosure = storybookPreviewImportClosure(baseFiles, headFiles, baseText, headText, layout);
  const globalInput = frozenGlobalInputPredicate(previewClosure, layout);
  const localInput = frozenLocalInputPredicate(layout.renderManifests ?? [],
    (file) => baseFiles.has(file) ? baseText(file) : null, (file) => headFiles.has(file) ? headText(file) : null);
  if ([...changedFiles].some(localInput)) return [...stories];
  const globalChanged = changed.some((entry) => {
    // An unrelated path can be a large generated file. Only read changed blobs
    // for the global-input check when a path belongs to that scope.
    const candidates = paths(entry).filter(globalInput);
    if (!candidates.length) return false;
    const before = baseText(entry.oldPath ?? entry.path);
    const after = headText(entry.path);
    return candidates.some(candidate => frozenGlobalInputAffectsRender(candidate, previewClosure, before, after, warn, layout));
  });
  if (globalChanged) return [...stories];
  return stories.filter((story) => [...baseClosure([story]), ...headClosure([story])].some((file) => file !== story && changedFiles.has(file)));
}

/**
 * What the handoff `frozen-render` rule selects for the worktree `repo` against `base`, read from git: the base's
 * frozen story files (by the base's Storybook scheme) that `frozenAffectedStoryFiles` finds affected by the
 * working-tree diff, untracked files included, leaving out every path in `exclude` (the session's local fixes, as
 * the inventory leaves them out of the diff rules).
 */
export function selectFrozenStoryFiles(repo, base, exclude = new Set(), layout = renderLayout(repo)) {
  const { run, list, baseFiles, baseBlobs, baseText } = gitBaseReader(repo, base);
  const headFiles = new Set(readGitInventory(repo, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { maxBuffer: SELECTION_MAX_BUFFER }).split("\0").filter(Boolean));
  const changed = parseNameStatus(list(["diff", "--name-status", "-M", "-z", base]));
  changed.push(...readGitInventory(repo, ["ls-files", "-z", "--others", "--exclude-standard"], { maxBuffer: SELECTION_MAX_BUFFER }).split("\0").filter(Boolean).map((file) => ({ path: file, oldPath: null })));
  const session = changed.filter((entry) => !exclude.has(entry.path));
  const headText = (file) => {
    const absolute = path.join(repo, file);
    return existsSync(absolute) ? readFileSync(absolute, "utf8") : null;
  };
  const order = layout.storyGroupOrder;
  const scheme = storybookSchemeOf(order ? baseText(order) : null);
  let candidates = [];
  try {
    candidates = run(["grep", "-l", "-E", FROZEN_CANDIDATE, base, "--", "*.stories.tsx", "*.stories.ts"]).split("\n").filter(Boolean)
      .map((hit) => hit.slice(base.length + 1));
  } catch (error) {
    if (error.status !== 1) throw error;
  }
  const texts = baseBlobs(candidates);
  const stories = candidates.filter((story) => {
    const text = texts.get(story) ?? "";
    return !isUnversionedStory(text) && (scheme.frozenTitle(text) || scheme.frozenTag(text));
  });
  return frozenAffectedStoryFiles({ changed: session, stories, baseFiles, headFiles, baseText, headText, baseBlobs, layout });
}

/**
 * How each story file in the session worktree differs from its text at `base`: unchanged, repaired (a
 * compile-only repair that keeps every story ID) or changed in any other way, including gone.
 */
export function storyFileChanges(repo, base, storyFiles) {
  return storyFiles.map((file) => {
    const before = baseText(repo, base, file);
    const headPath = path.join(repo, file);
    const headText = existsSync(headPath) ? readFileSync(headPath, "utf8") : null;
    if (headText === before) {
      return { file, change: StoryFileChange.Unchanged, headText };
    }
    return { file, change: headText !== null && keepsStoryIdentity(before, headText) ? StoryFileChange.Repaired : StoryFileChange.Changed, headText };
  });
}

/**
 * Makes `dir` a detached worktree of `repo` at `base` for the base Storybook, with each compile-only repaired story
 * file in `storyFiles` replaced by the session's text, so both Storybooks run the head's story file.
 */
export function prepareBase({ repo, base, storyFiles, dir }) {
  if (existsSync(dir)) {
    throw new Error(`${dir} already exists; prepare-base makes a new worktree`);
  }
  const changes = storyFileChanges(repo, base, [...new Set(storyFiles)]);
  execFileSync("git", ["-C", repo, "worktree", "add", "--detach", dir, base], { stdio: ["ignore", "pipe", "pipe"] });
  noteCreatedWorktree({ worktree: dir, repo, kind: CreationKind.Scratch });
  const repaired = changes.filter((change) => change.change === StoryFileChange.Repaired);
  for (const change of repaired) {
    writeFileSync(path.join(dir, change.file), change.headText);
  }
  return { dir, base, headStoryFiles: repaired.map((change) => change.file),
    notCompared: changes.filter((change) => change.change === StoryFileChange.Changed).map((change) => change.file) };
}

/** One line per story, as the CLI prints it. */
export function storyLine(story) {
  const repaired = story.headStoryFile ? `; head story file on both sides (compile-only repair of ${story.headStoryFile})` : "";
  const retry = story.baseRetry ? `; ${story.baseRetry.overlay ? "overlaid" : "base"} Storybook play ${story.baseRetry.verdict} with ${story.baseRetry.timeoutMs} ms` : "";
  const main = story.baseRetry?.main ? `; clean main Storybook play ${story.baseRetry.main.verdict} with ${story.baseRetry.timeoutMs} ms` : "";
  return `${story.outcome} ${story.storyId}${story.reason ? `: ${story.reason}` : ""}${repaired}${retry}${main}${story.crop ? `; diff ${story.crop}` : ""}`;
}

/** Playwright's chromium from the session repo, so the plugin ships no browser dependency. */
export function loadChromium(repo) {
  const require = createRequire(path.join(path.resolve(repo), "package.json"));
  for (const name of ["playwright", "@playwright/test"]) {
    try {
      return require(name).chromium;
    } catch {
      // Try the next package name.
    }
  }
  throw new Error(`Playwright is not installed in ${repo}; run the repo's bootstrap first`);
}

function baseText(repo, base, file) {
  return execFileSync("git", ["-C", repo, "show", `${base}:${file}`], { encoding: "utf8", maxBuffer: GIT_MAX_BUFFER, stdio: ["ignore", "pipe", "pipe"] });
}

function summarize(stories, { fileCount, out, command, base, head, inputs }) {
  const pick = (outcome) => stories.filter((story) => story.outcome === outcome);
  const entry = ({ storyId: id, reason, crop, evidence, baseRetry, baseBrokenCandidate, baseBrokenReason }) =>
    ({ storyId: id, reason, ...(crop ? { crop } : {}), ...(evidence ? { evidence } : {}), ...(baseRetry ? { baseRetry } : {}),
      ...(baseBrokenCandidate ? { baseBrokenCandidate } : {}), ...(baseBrokenReason ? { baseBrokenReason } : {}) });
  const identical = pick(FrozenOutcome.Identical).length;
  const unstableOnBase = pick(FrozenOutcome.UnstableOnBase).map(entry);
  const sameFailure = pick(FrozenOutcome.SameFailure).map(entry);
  const baseBroken = pick(FrozenOutcome.BaseBroken).map(entry);
  const blocking = pick(FrozenOutcome.Blocking).map(entry);
  const results = path.join(out, "results.json");
  const named = (list) => (list.length ? ` (${list.map((story) => story.storyId).join(", ")})` : "");
  const counts = `${identical} identical, ${unstableOnBase.length} unstable on base${named(unstableOnBase)}, ${sameFailure.length} same failure${named(sameFailure)}, ${blocking.length} blocking${baseBroken.length ? `, ${baseBroken.length} base-broken${named(baseBroken)}` : ""}`;
  const ok = blocking.length === 0 && stories.length > 0;
  const headFiles = [...new Set(stories.map((story) => story.headStoryFile).filter(Boolean))];
  const repaired = headFiles.length ? `; head story file on both sides for ${headFiles.length} compile-only repaired story files (${headFiles.join(", ")})` : "";
  const states = stories.map((story) => story.storyId).join(",");
  const repetitionReport = stories.flatMap(repeatedFailureLines);
  const summary = {
    ok, storyFiles: fileCount, stories: stories.length, identical, unstableOnBase, sameFailure, blocking,
    ...(base ? { base } : {}), ...(head ? { head } : {}),
    ...(baseBroken.length ? { baseBroken } : {}), ...(inputs ? { inputs } : {}),
    ...(repetitionReport.length ? { repetitionReport } : {}),
    lines: [...stories.map(storyLine), ...repetitionReport, `summary: ${stories.length} stories in ${fileCount} story files: ${counts}${repaired}; results ${results}`],
    ...(ok ? { changeLogLine: `Frozen render unchanged: all ${fileCount} story files (${stories.length} stories): ${command}: ${counts}${repaired}; states ${states}${inputs ? `; inputs ${inputs}` : ""}; ${results}` } : {}),
  };
  mkdirSync(out, { recursive: true });
  writeFileSync(results, `${JSON.stringify({ ...summary, details: stories }, null, 2)}\n`);
  return summary;
}

function parseViewport(text) {
  if (text === undefined) {
    return DEFAULT_VIEWPORT;
  }
  const match = VIEWPORT.exec(text);
  if (!match) {
    throw new Error("--viewport must be <width>x<height>, such as 1280x800");
  }
  return { width: Number(match[1]), height: Number(match[2]) };
}

/** Browsers rendering at once: half the cores, at most MAX_DEFAULT_WORKERS, at least one. */
export function defaultWorkers(cores = availableParallelism()) {
  return Math.max(1, Math.min(MAX_DEFAULT_WORKERS, Math.floor(cores / 2)));
}

async function main(argv, signal) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    repo: { type: "string" }, base: { type: "string" }, "base-dir": { type: "string" },
    "story-file": { type: "string", multiple: true }, out: { type: "string" }, viewport: { type: "string" }, "timeout-ms": { type: "string" },
    now: { type: "string" }, dir: { type: "string" }, workers: { type: "string" }, "cache-dir": { type: "string" }, "no-cache": { type: "boolean" },
  } });
  if (positionals[0] === "prepare-base") {
    if (!values.repo || !values.base || !values["story-file"]?.length || !values.dir || positionals.length > 1) {
      throw new Error("Usage: frozen-render.mjs prepare-base --repo <worktree> --base <commit> --story-file <path> [--story-file ...] --dir <new worktree>");
    }
    const prepared = prepareBase({ repo: values.repo, base: values.base, storyFiles: values["story-file"], dir: path.resolve(values.dir) });
    return { ok: true, lines: [`prepared ${prepared.dir} at ${prepared.base}; head story file for ${prepared.headStoryFiles.length} compile-only repaired story files${prepared.headStoryFiles.length ? ` (${prepared.headStoryFiles.join(", ")})` : ""}${prepared.notCompared.length ? `; not compared, changed beyond a compile-only repair: ${prepared.notCompared.join(", ")}` : ""}`] };
  }
  if (positionals.length) {
    throw new Error(`unknown command ${positionals[0]}; the only command is prepare-base`);
  }
  if (!values.repo || !values.base || !values["base-dir"] || !values["story-file"]?.length || !values.out) {
    throw new Error("Usage: frozen-render.mjs --repo <worktree> --base <commit> --base-dir <prepared worktree> --story-file <path> [--story-file ...] --out <dir> [--viewport WxH] [--timeout-ms N] [--now <ISO time>] [--workers N] [--cache-dir <dir> | --no-cache]");
  }
  return runOwnedFrozenComparison({ repo: values.repo, baseDir: values["base-dir"], base: values.base,
    storyFiles: values["story-file"], out: path.resolve(values.out), signal, ...renderOptions(values) }, { launch: chromiumLauncher(values.repo) });
}

/** The parsed `--viewport`, `--timeout-ms`, `--now`, `--workers`, `--cache-dir` and `--no-cache` values, with their defaults. */
export function renderOptions(values) {
  const timeoutMs = values["timeout-ms"] === undefined ? DEFAULT_TIMEOUT_MS : Number(values["timeout-ms"]);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000) {
    throw new Error("--timeout-ms must be a whole number of at least 1000");
  }
  const now = values.now ?? DEFAULT_NOW;
  if (Number.isNaN(Date.parse(now))) {
    throw new Error("--now must be an ISO time, such as 2026-01-01T12:00:00.000Z");
  }
  const workers = values.workers === undefined ? defaultWorkers() : Number(values.workers);
  if (!Number.isInteger(workers) || workers < 1) {
    throw new Error("--workers must be a whole number of at least 1");
  }
  return { viewport: parseViewport(values.viewport), timeoutMs, now, workers, cacheDir: values["no-cache"] ? null : path.resolve(values["cache-dir"] ?? defaultCacheDir()) };
}

/** Launches the session repo's Chromium with the deterministic rasterizing flags. */
export function chromiumLauncher(repo) {
  const chromium = loadChromium(repo);
  return () => chromium.launch({ args: [...DETERMINISTIC_CHROMIUM_ARGS], handleSIGINT: false, handleSIGTERM: false });
}

if (isEntryPoint(import.meta.url)) {
  try {
    const summary = await withStopSignal((signal) => main(process.argv.slice(2), signal));
    process.stdout.write(`${[...summary.lines, ...(summary.changeLogLine ? [summary.changeLogLine] : [])].join("\n")}\n`);
    process.exitCode = summary.ok ? 0 : 1;
  } catch (error) {
    process.stdout.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = error instanceof StoppedBySignal ? error.exitCode : scriptExitCode(error, 2);
  }
}
