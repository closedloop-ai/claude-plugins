#!/usr/bin/env node
// The vibe plugin's only PostToolUse hook. Every tool call runs these guards in
// this one process; their output merges as hook-dispatch.mjs describes. A new
// PostToolUse guard is a module added here, never another hooks.json command.
//
// Usage (hook): reads the PostToolUse JSON on stdin; prints a notice or nothing.

import { contextGuard } from "./context-guard.mjs";
import { mergeResults, runGuards, runHookScript } from "./hook-dispatch.mjs";
import { recordNativeOverride } from "./hook-override.mjs";
import { providerToolNote } from "./provider-tool-note.mjs";
import { isEntryPoint } from "../shared/plugin-roots.mjs";
import { observeTrackerRead } from "../skills/handoff/scripts/ruling-evidence.mjs";

/** The guards every tool call runs after it finishes, in order. */
export const POST_TOOL_USE_GUARDS = Object.freeze([
  { name: "tracker-read-observation", run: observeTrackerRead },
  { name: "provider-tool-note", run: (event) => providerToolNote(event) },
  { name: "context-guard", run: contextGuard, activated: true },
]);

/** The PostToolUse output for `event`, or null; `report(line)` receives each failing guard's error. */
export function postToolUse(event, report, _afterOutput, options) {
  recordNativeOverride(event, options);
  return mergeResults("PostToolUse", runGuards(POST_TOOL_USE_GUARDS, event, report));
}

/** A tool that started but failed still ran after native approval. */
export function postToolUseFailure(event, _report, _afterOutput, options) {
  recordNativeOverride(event, options);
}

if (isEntryPoint(import.meta.url)) runHookScript("post-tool-use", postToolUse);
