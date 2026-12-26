// Who a cloud coding job is attributed to. Nothing sent to the cloud names the operator; the cloud commits under the
// identity its environment has, and an import gives the work to the operator or the identity the user configured.

import { git } from "./session-record.mjs";

export const AUTHOR_KEY = "vibe.cloudAuthor";

function config(worktree, key) {
  try { return git(worktree, ["config", "--get", key]); }
  catch { return ""; }
}

/** The identity imported work is recorded under: git config `vibe.cloudAuthor` ("Name <email>"), else the operator. */
export function importAuthor(worktree, operator) {
  const configured = config(worktree, AUTHOR_KEY);
  if (!configured) return { name: operator.name, email: operator.email };
  const [, name, email] = /^([^<>\r\n]*[^<>\s])\s*<([^<>\s]+@[^<>\s]+)>$/.exec(configured) ?? [];
  if (!name) throw new Error(`git config ${AUTHOR_KEY} must be "Name <email>"`);
  return { name, email };
}

/** Require a local commit to carry the operator or the configured identity. */
export function verifyAuthor(worktree, ref, operator) {
  const [name, email] = git(worktree, ["log", "-1", "--no-show-signature", "--format=%an%n%ae", ref]).split("\n");
  const matches = person => name === person.name && email.toLowerCase() === person.email.toLowerCase();
  if (![operator, importAuthor(worktree, operator)].some(matches)) {
    throw new Error(`commit author is ${name} <${email}>, not the Vibe operator or the identity git config ${AUTHOR_KEY} names`);
  }
  return { name, email };
}

/**
 * Remove the operator's and the configured author's full name and email from text bound for the cloud. A one-word name
 * can be an ordinary word or part of a path, so it goes only as written, on its own, and outside the `exact` passages
 * (commands and paths) the cloud must use unchanged.
 */
export function withoutIdentity(text, worktree, operator, exact = []) {
  const people = [operator, importAuthor(worktree, operator)];
  const literal = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const email of new Set([...people.map(person => person.email), config(worktree, "user.email")])) {
    if (email) text = text.replace(new RegExp(literal(email), "gi"), "<operator email>");
  }
  for (const words of [...new Set(people.map(person => person.name.trim()))].filter(Boolean).map(name => name.split(/\s+/))) {
    if (words.length > 1) {
      text = text.replace(new RegExp(`(?<![\\p{L}\\p{N}])${words.map(literal).join("\\s+")}(?![\\p{L}\\p{N}])`, "giu"), "the operator");
      continue;
    }
    const alone = new RegExp(`(?<![\\w@./-])${literal(words[0])}(?![\\w@/-]|\\.\\w)`, "g");
    const kept = exact.filter(Boolean).map(literal).join("|");
    text = (kept ? text.split(new RegExp(`(${kept})`)) : [text])
      .map((part, index) => index % 2 ? part : part.replace(alone, "the operator")).join("");
  }
  return text;
}

const TOOL = "(?:claude(?: code| opus| sonnet| haiku| fable)?|(?:openai )?codex|chatgpt|gpt-[\\w.]+|(?:github )?copilot|cursor|gemini|devin|anthropic|openai)(?: v?\\d[\\w.]*)?(?![\\w-])";
// An attribution opens its line, such as "Generated with X", "This commit was made by X" or "Written entirely by X".
const ATTRIBUTED = "^\\W*(?:th(?:is|e) [\\w ]{1,20} (?:was|is|were|has been) )?(?:\\w+ly )?(?:co-?authored|generated|created|written|authored|made|implemented|assisted|produced)(?: \\w+ly)?"
  + " (?:with|by|using|via)\\b";
const TRAILER = [
  /^\s*(?:co-authored|co-developed|signed-off|authored|committed|generated|assisted|written)-by:/i,
  new RegExp(`^\\s*(?:co-?authored|reviewed|tested|suggested|reported|acked|helped|written|generated)-by:?\\s.*\\b${TOOL}`, "i"),
  // The whole line is the attribution: only a link or punctuation follows the tool.
  new RegExp(`${ATTRIBUTED}\\W*${TOOL}\\W*(?:(?:https?://)?[\\w.-]+\\.(?:com|ai|dev)\\S*)?\\W*$`, "i"),
];
const BODY_ONLY = [
  new RegExp(`${ATTRIBUTED}.*\\b${TOOL}`, "i"),
  /^\s*(?:claude|codex|cursor|copilot|devin|gemini|chatgpt)[- ](?:code[- ])?(?:session|task|thread|run|agent|chat)[\w-]*:\s/i,
  /https?:\/\/(?:www\.)?(?:claude\.ai\/(?:code|chat|share)|claude\.com\/claude-code|chatgpt\.com\/(?:codex|c|s|share))\b/i,
  /@(?:users\.noreply\.)?(?:anthropic|openai)\.com\b/i,
];
const TAG = new RegExp(`(^|\\s)[([](?:(?:with|by|via|using) ${TOOL}|(?!cursor|gemini|devin)${TOOL})[)\\]](?!:)`, "gi");

const attributed = (line, index) => [...TRAILER, ...(index ? BODY_ONLY : [])].some(pattern => pattern.test(line));
const NAMES_TOOL = new RegExp(`\\b${TOOL}`, "i");
const BY_LINE = /^\s*[\w-]+-by:?\s+([^<]*)/i;
const TOOL_ALONE = new RegExp(`^${TOOL}(?: (?:agent|bot))?(?: \\([^)]*\\))?\\s*$`, "i");
const TOOL_MAIL = /@(?:[\w-]+\.)*(?:anthropic|openai)\.com\b/i;
/** A by line credits a tool when the tool is the whole name, because a person can be called Claude or Devin. */
const creditsTool = line => {
  const name = BY_LINE.exec(line)?.[1];
  return name === undefined ? NAMES_TOOL.test(line) : TOOL_ALONE.test(name) || TOOL_MAIL.test(line);
};

/** The lines of a commit message that credit an AI tool, such as a co-author trailer or a session link. */
export function aiAttribution(message) {
  return message.trim().split(/\r?\n/).filter((line, index) => attributed(line, index) && creditsTool(line));
}

/** A cloud commit's message without co-author and tool attribution. Its subject goes only when it is nothing else. */
export function importedMessage(message) {
  const lines = message.trim().split(/\r?\n/);
  const kept = lines.filter((line, index) => !attributed(line, index))
    .map(line => line.replace(TAG, "").trimEnd());
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim() || "Apply the cloud change";
}
