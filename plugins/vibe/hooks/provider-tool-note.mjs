// Shows a note beside a tool result when the provider built into this vibe supplies one for the call.
//
// A provider lists notes in `data.guards.toolNotes`. Each has a `name`, its `text`, a `repositories` pattern and
// `calls`. A call names either a `command` (the leading words) or a `tool` pattern. Its `arguments`, `response`,
// `unlessArguments` and `unlessResponse` patterns narrow it: arguments are one per line, `key=value` for a tool,
// and `response` may list patterns that must all match.
// The note is about one pull request, whose repository comes from the call or from links the provider returned,
// never from the working directory. An unknown repository gets no note. Each pull request gets a note once per session.

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { installedProviders } from "../lib/vibe/scripts/provider.mjs";
import { commandSegments } from "./command-segments.mjs";
import { hookStatePath } from "./hook-session-scope.mjs";

const OWNER = "[A-Za-z0-9][A-Za-z0-9-]*";
const NAME = "[A-Za-z0-9._-]+";
const FULL_NAME = new RegExp(`^${OWNER}/${NAME}$`);
const SUBJECT = "(?:pulls?|issues)";
const IN_CALL = new RegExp(`(?:^|\\n|=)(?:https://(?:api\\.)?github\\.com/)?/?(?:repos/)?(${OWNER}/${NAME})/${SUBJECT}(?:/(\\d+))?(?=[/?#\\n]|$)`);
const RETURNED_LINK = new RegExp(`^https://(?:api\\.)?github\\.com/(?:repos/)?(${OWNER}/${NAME})/${SUBJECT}/(\\d+)(?!\\d)`, "i");

/** Each command or tool of `event` as `{ words | tool, text, repository }`. Most calls stop at the first test here. */
function readCalls(event) {
  const tool = event?.tool_name;
  if (typeof tool !== "string") return [];
  if (tool.startsWith("mcp__")) {
    if (!/github/i.test(tool)) return [];
    const input = Object.entries(event.tool_input ?? {}).filter(([, value]) => ["string", "number"].includes(typeof value));
    return [{ tool, text: input.map(([key, value]) => `${key}=${value}`).join("\n") }];
  }
  const command = event.tool_input?.command;
  if (typeof command !== "string" || !/\bgh\b/.test(command)) return [];
  return commandSegments(command, { expandShellPayloads: true }).flatMap(({ words: segment, env }) => {
    const limited = /^g?timeout$/.test(path.basename(segment?.[0] ?? ""));
    const words = limited ? segment.slice(segment.findIndex(word => path.basename(word) === "gh")) : segment;
    if (!words?.length || path.basename(words[0]) !== "gh") return [];
    let repository = env?.GH_REPO;
    const rest = ["gh"];
    for (let index = 1; index < words.length; index += 1) {
      const attached = /^(?:--repo=|-R=?)(.+)$/.exec(words[index]);
      if (attached) repository = attached[1];
      else if (words[index] === "-R" || words[index] === "--repo") repository = words[index += 1];
      else rest.push(words[index]);
    }
    return [{ words: rest, text: rest.slice(1).join("\n"), repository }];
  });
}

function responseText(value) {
  if (typeof value === "string") {
    if (!value.startsWith("{")) return value;
    try { const { output } = JSON.parse(value); return typeof output === "string" ? output : value; } catch { return value; }
  }
  if (Array.isArray(value)) return value.map(responseText).join("\n");
  if (!value || typeof value !== "object") return "";
  for (const key of ["stdout", "text", "content"]) if (value[key] !== undefined) return responseText(value[key]);
  return JSON.stringify(value);
}

const matches = (pattern, text) => pattern === undefined || new RegExp(pattern, "i").test(text);
const excludes = (pattern, text) => pattern === undefined || !new RegExp(pattern, "i").test(text);

function triggers(rule, call, response) {
  const named = rule.command ? call.words && rule.command.every((word, index) => call.words[index] === word)
    : call.tool !== undefined && rule.tool !== undefined && matches(rule.tool, call.tool);
  return named && matches(rule.arguments, call.text) && excludes(rule.unlessArguments, call.text) &&
    [rule.response].flat().every(pattern => matches(pattern, response)) && excludes(rule.unlessResponse, response);
}

/** `owner/name` from a repository option, which may carry the host. Another host is not a match. */
function fullName(value) {
  const name = String(value ?? "").replace(/^(?:https:\/\/)?github\.com\//i, "").replace(/\.git$/, "");
  return FULL_NAME.test(name) ? name : null;
}

/** The repository and number a query names, inline or through its variables, or that a tool's inputs name. */
function namedByFields(text) {
  const fields = Object.fromEntries([...text.matchAll(/(?:^|\n)(?:-[fF]|--(?:raw-)?field=)?([A-Za-z_]\w*)=([^\n]*)/g)].map(([, key, value]) => [key, value]));
  const inline = (parent, key) => {
    const list = new RegExp(`\\b${parent}\\s*\\(([^)]*)\\)`).exec(text)?.[1];
    const value = list && new RegExp(`\\b${key}\\s*:\\s*(?:"([^"]*)"|\\$(\\w+)|(\\d+))`).exec(list);
    return value ? value[1] ?? value[3] ?? fields[value[2]] : undefined;
  };
  const first = (...keys) => keys.map(key => fields[key]).find(value => value !== undefined);
  const name = inline("repository", "name") ?? first("name", "repo", "repository", "repository_full_name", "repo_full_name");
  const owner = inline("repository", "owner") ?? fields.owner;
  return { repository: fullName(owner === undefined ? name : `${owner}/${name}`),
    number: inline("pullRequest", "number") ?? first("number", "pullNumber", "pull_number", "pr_number", "pr", "issue_number") };
}

/** The returned JSON: one document, or one per line. Other text could be a comment's own words, so it names nothing. */
function returnedValues(response) {
  try { return [JSON.parse(response)]; } catch { /* Not one document. */ }
  try { return response.split("\n").filter(line => line.trim()).map(line => JSON.parse(line)); } catch { return []; }
}

const returnedLinks = value => !value || typeof value !== "object" ? [] : Object.entries(value).flatMap(([key, entry]) =>
  typeof entry === "string" ? (/url$/i.test(key) && RETURNED_LINK.exec(entry) ? [RETURNED_LINK.exec(entry)] : []) : returnedLinks(entry));

/** Links of one repository only: a result that names several does not say which one was read. */
function namedByResponse(response) {
  const links = returnedValues(response).flatMap(returnedLinks);
  const only = values => new Set(values.map(value => value.toLowerCase())).size === 1 ? values[0] : null;
  return { repository: only(links.map(link => link[1])), number: only(links.map(link => link[2])) };
}

function pullRequest(call, response) {
  const link = IN_CALL.exec(call.text);
  const fields = namedByFields(call.text);
  let repository = link?.[1] ?? fullName(call.repository) ?? fields.repository;
  let number = [link?.[2], call.words?.find(word => /^#?\d+$/.test(word))?.replace("#", ""), fields.number].find(value => /^\d+$/.test(value ?? ""));
  if (!repository || !number) {
    const returned = namedByResponse(response);
    repository ??= returned.repository;
    number ??= returned.number;
  }
  return repository && { repository: repository.toLowerCase(), number };
}

/** Whether this is the session's first note for `key`. Parallel calls race on one exclusive file. */
function firstTime(sessionId, key, home) {
  const state = hookStatePath(sessionId, "provider-tool-note", home);
  if (!state) return false;
  const directory = state.replace(/\.json$/, "");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  try { writeFileSync(path.join(directory, createHash("sha256").update(key).digest("hex")), "", { flag: "wx", mode: 0o600 }); return true; }
  catch (error) { if (error.code === "EEXIST") return false; throw error; }
}

export function providerToolNote(event, { home = os.homedir(), providers = installedProviders } = {}) {
  const calls = readCalls(event);
  if (!calls.length) return null;
  const notes = providers().flatMap(({ contract }) => contract.data?.guards?.toolNotes ?? []);
  if (!notes.length) return null;
  const response = responseText(event.tool_response);
  if (["", "[]"].includes(response.trim())) return null;
  const shown = notes.filter(note => calls.some(call => {
    if (!note.calls.some(rule => triggers(rule, call, response))) return false;
    const subject = pullRequest(call, response);
    // A pull request the call does not number, such as a shell variable or a branch, counts by its exact call.
    return subject && matches(note.repositories, subject.repository) &&
      firstTime(event.session_id, `${note.name}\n${subject.repository}\n${subject.number ?? JSON.stringify(event.tool_input)}`, home);
  }));
  return shown.length ? { context: shown.map(note => note.text).join("\n\n") } : null;
}
