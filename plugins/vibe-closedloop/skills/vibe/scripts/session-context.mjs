// The session's max context size and autocompact size, read at startup from the harness's own settings so the
// setup check prints them into the transcript (operator rulings, 2026-12-02: print both at startup in vibe and
// fleet-orchestrator, and recommend a 400k autocompact window to a Claude Code session that has none).
// A value that cannot be read is null and prints as unknown, never as a guessed default. Changes nothing.
//
// Claude Code: every window a source sets is listed with its source, since which one applies (the variable, a
// settings file's top-level `autoCompactWindow`, or `modelSettings.<model>.autoCompactWindow`, which /autocompact
// writes) is not read here: CLAUDE_CODE_AUTO_COMPACT_WINDOW, then .claude/settings.local.json and .claude/settings.json
// in the working directory and ~/.claude/settings.json. With the model known and named in modelSettings, only its own
// entry counts; otherwise every modelSettings entry is listed.
// The 400k line shows only when every source was read and none sets a window. The max context is known only from a
// model name carrying its size ("[1m]").
// Codex: `model_context_window` and `model_auto_compact_token_limit` in CODEX_HOME's config.toml (default ~/.codex),
// from the active `profile` table first, then the top level. With no limit set there, Codex compacts at its own default,
// 90% of the model's window or its lower built-in limit, so the setup check says that instead of unknown.

import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const RECOMMENDED_WINDOW = 400_000;
/** The autocompact windows Claude Code accepts; it clamps a CLAUDE_CODE_AUTO_COMPACT_WINDOW value outside them. */
export const COMPACT_WINDOW_RANGE = Object.freeze([100_000, 1_000_000]);
const WINDOW_VARIABLE = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
// Claude Code's reading of the variable: tokens, or a k/M suffix.
const WINDOW_VALUE = /^\s*(\d+(?:\.\d+)?)\s*([kKmM]?)\s*$/;
const MODEL_SIZE = /\[(\d+)([km])\]\s*$/i;
const TOML_LINE = /^\s*([A-Za-z0-9_-]+)\s*=\s*(.+?)\s*$/;
const TOML_TABLE = /^\s*\[([^\]]+)\]\s*$/;
const unknown = Object.freeze({ tokens: null, source: null, entries: [], unreadable: [] });
const codexDefault = Object.freeze({ ...unknown, unset: "Codex's own default (at most 90% of the model's window)" });

/**
 * `{ runtime, maxContext, autoCompact }` for `runtime` ("claude" or "codex"); null for any other runtime. Each size is
 * `{ tokens, source, entries, unreadable }`: `tokens` only when every source agrees on one window, `entries` every
 * `{ value, source }` set, `unreadable` the sources that could not be read.
 */
export function sessionContext(runtime, { env = process.env, home = os.homedir(), cwd = process.cwd() } = {}) {
  if (runtime === "claude") return claudeContext(env, home, cwd);
  if (runtime === "codex") return codexContext(env, home);
  return null;
}

/** The setup check lines for `context`: its sizes, and for a Claude Code session with no usable window the 400k recommendation. */
export function contextLines(context) {
  if (!context) return [];
  const label = context.runtime === "claude" ? "Claude Code" : "Codex";
  const lines = [`- ${label} context: max ${sized(context.maxContext)}, autocompact ${sized(context.autoCompact)}`];
  const { entries, unreadable } = context.autoCompact;
  if (context.runtime === "claude" && unreadable.length === 0 && !entries.some((entry) => Number.isFinite(entry.value))) {
    lines.push(`- Claude Code context: to cut cost, compact at 400k: start Claude Code with ${WINDOW_VARIABLE}=${RECOMMENDED_WINDOW}, or add "autoCompactWindow": ${RECOMMENDED_WINDOW} to ~/.claude/settings.json. You can ignore this.`);
  }
  return lines;
}

function claudeContext(env, home, cwd) {
  const settings = [[".claude/settings.local.json", path.join(cwd, ".claude", "settings.local.json")],
    [".claude/settings.json", path.join(cwd, ".claude", "settings.json")], ["~/.claude/settings.json", path.join(home, ".claude", "settings.json")]]
    .map(([label, file]) => ({ label, value: readJson(file) }));
  const model = nonEmpty(env.ANTHROPIC_MODEL) ?? settings.map(({ value }) => nonEmpty(value?.model)).find(Boolean) ?? null;
  const size = model ? MODEL_SIZE.exec(model) : null;
  const maxContext = size ? sizeOf([{ value: Number(size[1]) * (size[2].toLowerCase() === "m" ? 1_000_000 : 1_000), source: `model ${model}` }]) : unknown;
  return { runtime: "claude", maxContext, autoCompact: claudeWindow(env, settings, model) };
}

function claudeWindow(env, settings, model) {
  const entries = [];
  const unreadable = [];
  const variable = env[WINDOW_VARIABLE];
  if (typeof variable === "string" && variable.trim() !== "") {
    entries.push({ value: autoCompactWindowTokens(variable) ?? variable.trim(), source: WINDOW_VARIABLE });
  }
  const canonical = model?.replace(MODEL_SIZE, "");
  const found = [];
  for (const { label, value } of settings) {
    if (value === undefined) continue;
    if (value === null) {
      unreadable.push(label);
      continue;
    }
    if (value.autoCompactWindow !== undefined) found.push({ value: settingWindow(value.autoCompactWindow), source: `autoCompactWindow in ${label}` });
    for (const [name, saved] of Object.entries(value.modelSettings ?? {})) {
      if (saved?.autoCompactWindow !== undefined) found.push({ name, value: settingWindow(saved.autoCompactWindow), source: `modelSettings.${name} in ${label}` });
    }
  }
  // A model named as an alias may not match the canonical key /autocompact saved, so with no match every entry shows.
  const matches = ({ name }) => name === model || name === canonical;
  const anyMatch = found.some((entry) => entry.name !== undefined && matches(entry));
  for (const entry of found) {
    if (entry.name === undefined || !anyMatch || matches(entry)) entries.push({ value: entry.value, source: entry.source });
  }
  return { ...sizeOf(entries), unreadable };
}

/** A settings window as Claude Code takes it: a whole number of tokens (at least 100000) or "auto"; anything else as written. */
function settingWindow(value) {
  return Number.isSafeInteger(value) && value >= COMPACT_WINDOW_RANGE[0] ? value : String(value);
}

/** The size `entries` report: `tokens` when they all name one finite window. */
function sizeOf(entries) {
  const windows = new Set(entries.map((entry) => entry.value));
  const [only] = windows;
  const agreed = windows.size === 1 && Number.isFinite(only) ? only : null;
  return { tokens: agreed, source: agreed === null ? null : entries.map((entry) => entry.source).join(", "), entries, unreadable: [] };
}

function codexContext(env, home) {
  const file = path.join(nonEmpty(env.CODEX_HOME) ?? path.join(home, ".codex"), "config.toml");
  let tables;
  try {
    tables = tomlTables(readFileSync(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return { runtime: "codex", maxContext: unknown, autoCompact: codexDefault };
    const unread = { ...unknown, unreadable: ["config.toml"] };
    return { runtime: "codex", maxContext: unread, autoCompact: unread };
  }
  const top = tables.get("") ?? {};
  const profile = typeof top.profile === "string" ? tables.get(`profiles.${top.profile}`) ?? {} : {};
  const read = (key, unset = unknown) => {
    const value = profile[key] ?? top[key];
    if (value === undefined) return unset;
    return Number.isSafeInteger(value) && value > 0 ? sizeOf([{ value, source: key }]) : unknown;
  };
  return { runtime: "codex", maxContext: read("model_context_window"), autoCompact: read("model_auto_compact_token_limit", codexDefault) };
}

/** The integer and quoted-string keys of each table in a TOML document; other values are skipped. */
function tomlTables(text) {
  const tables = new Map([["", {}]]);
  let current = tables.get("");
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+#.*$/, "");
    const table = TOML_TABLE.exec(line);
    if (table) {
      current = {};
      tables.set(table[1].trim(), current);
      continue;
    }
    const pair = TOML_LINE.exec(line);
    if (!pair || line.trimStart().startsWith("#")) continue;
    const [, key, value] = pair;
    if (/^\d[\d_]*$/.test(value)) current[key] = Number(value.replaceAll("_", ""));
    else if (/^"[^"]*"$/.test(value)) current[key] = value.slice(1, -1);
    else current[key] = NaN; // Set, but in a form this reader does not know.
  }
  return tables;
}

/** The window Claude Code compacts at for a CLAUDE_CODE_AUTO_COMPACT_WINDOW value, or null when unset or unusable. */
export function autoCompactWindowTokens(value) {
  if (typeof value !== "string" || value.trim() === "") return null;
  const match = WINDOW_VALUE.exec(value);
  if (!match) return null;
  const tokens = Number(match[1]) * { "": 1, k: 1_000, m: 1_000_000 }[match[2].toLowerCase()];
  return Number.isFinite(tokens) && tokens > 0 ? Math.min(Math.max(tokens, COMPACT_WINDOW_RANGE[0]), COMPACT_WINDOW_RANGE[1]) : null;
}

/** A settings file's object, undefined when it does not exist, or null when it exists but cannot be read. */
function readJson(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return error?.code === "ENOENT" ? undefined : null;
  }
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

const nonEmpty = (value) => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);
const tokensText = (value) => (Number.isFinite(value) ? `${Math.round(value / 1000)}k` : JSON.stringify(value));

/** One size as the setup check prints it: every value with its source, the harness's own default when none is set, or unknown (naming any source it could not read). */
function sized({ entries, unreadable, unset }) {
  if (unreadable.length) return `unknown (${unreadable.join(", ")} could not be read)`;
  if (entries.length === 0) return unset ?? "unknown";
  return entries.map((entry) => `${tokensText(entry.value)} (${entry.source})`).join(" or ");
}
