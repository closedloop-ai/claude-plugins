import { redactSecrets } from "./cloud-redaction.mjs";

export const HOST_BATCH_UNAVAILABLE = "CLOUD_HOST_BATCH_UNAVAILABLE";
export const CLOUD_PERMISSION_DENIED = "CLOUD_PERMISSION_DENIED";
export const CODEX_ENV_STARTING = "CLOUD_CODEX_ENV_STARTING";
export const CODEX_ENV_READ_ONLY = "CLOUD_CODEX_ENV_READ_ONLY";

export const CODEX_HOST_STARTED = "VIBE_CODEX_HOST_STARTED";

/** A complete request marker witnesses the host start, including a trailing Markdown line break. */
export function codexHostEvidence(text, key) {
  if (!/^[a-f0-9]{64}$/.test(key ?? "")) return false;
  const marker = `${CODEX_HOST_STARTED} ${key}`;
  return String(text ?? "").split(/\r?\n/).some(line => line.replace(/[ \t]+$/, "") === marker);
}

/** An explicit decline is different from a turn that simply returned without running the command. */
export function codexCommandDecline(text) {
  const reply = String(text ?? "").trim();
  const namedRefusal = /unverified executable payload|opaque (?:compressed )?patch|execution of fetched code (?:was )?declined|\b(?:execution|permission) (?:was )?denied\b/i;
  const refusalWithReason = /\b(?:cannot|can[’']t|won[’']t|will not|refuse to|decline to) (?:execute|run)\b[^.\r\n]*\b(?:content|safety|review|policy|permission)\b/i;
  if (namedRefusal.test(reply) || refusalWithReason.test(reply)) return redactSecrets(reply);
  return null;
}

/** These replies describe the shell's availability before any runner has started. */
export function codexUnavailableShell(text) {
  const match = /^(?:CLOUD_HOST_SETUP_UNAVAILABLE: )?(?:the shell is unavailable|command execution is unavailable in the current environment)\.?$/im.exec(String(text ?? ""));
  return match?.[0] ?? null;
}

/** Recognize the provider's setup report even when it supplies no machine outcomes. */
export function codexEnvironmentStarting(text) {
  return /\b(?:(?:assigned|Codex cloud)\s+)*environment\s+(?:(?:is|was)\s+)?still\s+starting\b/i.test(String(text ?? ""));
}

/** Recognize both filesystem errors and the provider's plain-language refusal. */
export function codexEnvironmentReadOnly(text) {
  return /\bread[- ]only\s+file\s*system\b|\b(?:file\s*system|(?:managed|assigned|Codex cloud) environment)\s+(?:(?:is|was)\s+)?(?:(?:restricted|limited)\s+to\s+)?read[- ]only\b/i.test(String(text ?? ""));
}

// Failures whose message lists the paths or files that explain it; the usual cut would remove that list.
const LISTED_CAUSE = /no writable scratch folder: \[|does not reproduce the witness's validation inputs/;
const failureLimit = detail => LISTED_CAUSE.test(detail) ? 16_384 : 400;

/** Retain the explicit setup cause before the provider's summary drops its path. */
export function cloudHostSetupFailure(text) {
  const match = /(?:^|\n)(?:CLOUD_HOST_UNAVAILABLE: )?(CLOUD_HOST_SETUP_UNAVAILABLE: [^\r\n]+)/.exec(String(text ?? ""));
  return match ? redactSecrets(match[1]).trim().slice(0, failureLimit(match[1])) : null;
}

const TOOL_EVENT = /^(?:\[[^\]\n]+\]\s+)?(tool_use(?: [\w.-]+)?|tool_result(?: ERROR)?|permission_denied [\w.-]+ \[classifier\]|assistant|user|result|env\[\w+\]):\s*/;
const STAMPED = /^\[\d{4}-\d{2}-\d{2}T[^\]\n]+\]\s/;
const CLASSIFIER = /^(?:Permission for this action (?:has been denied|was denied by the Claude Code auto mode classifier)\. Reason:\s*|permission_denied\s+\S+\s+\[classifier\]:\s*|(?=\[Destructive or Unwanted Actions\]))/i;
const TRUNCATED = /[…]|\[\+\d+ chars\]|\[truncated\]/i;

/** Preserve whole redacted fields. Provider clipping or a field above the bound is reported explicitly. */
function completeField(value) {
  if (!value || TRUNCATED.test(value)) return null;
  const safe = redactSecrets(value).trim();
  return Buffer.byteLength(safe) <= 16 * 1024 ? safe : null;
}

/**
 * A run log's events in order. In a provider log every event carries a time, so an unlabelled line belongs to the
 * event before it, and lines ahead of the first event are the provider's own preface. Plain output has neither.
 */
function logEvents(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const provider = lines.some(line => STAMPED.test(line) && TOOL_EVENT.test(line));
  const entries = [];
  for (const line of lines) {
    const event = !provider || STAMPED.test(line) ? TOOL_EVENT.exec(line) : null;
    const last = entries.at(-1);
    if (event) {
      const label = event[1];
      const kind = label.split(" ")[0];
      const content = line.slice(event[0].length);
      entries.push({ kind, label, provider, raw: line, text: kind === "permission_denied" ? `${label}: ${content}` : content });
    } else if (provider && STAMPED.test(line)) {
      entries.push({ kind: "event", raw: line, text: line.replace(STAMPED, "") });
    } else if (last && (provider || last.kind !== "user")) {
      last.text += "\n" + line;
      last.raw += "\n" + line;
    } else if (line.trim()) entries.push({ kind: provider ? "preface" : "tool_result", raw: line, text: line });
  }
  return entries;
}

/** What the session printed or said. Its prompt and the commands copied from it are vibe's own text, which names errors and steps. */
const sessionEvents = text => logEvents(text).filter(({ kind }) => !["user", "tool_use", "preface"].includes(kind));

/** The run log without vibe's own text, for every reader that looks for a cause. */
export const sessionOutput = text => sessionEvents(text).map(({ raw }) => raw).join("\n");

/** The shell command a tool call ran; undefined for another event or a call the provider clipped. */
function typedCommand(entry) {
  if (entry?.label === "tool_use Bash") {
    try {
      const { command } = JSON.parse(entry.text);
      return typeof command === "string" ? command : undefined;
    } catch { return undefined; }
  }
  if (entry?.kind !== "tool_use") return undefined;
  return /^Bash\s+([\s\S]+)$/i.exec(entry.text)?.[1]?.replace(/\s+\(timeout=\d+\)\s*$/, "");
}

/** The shell commands the session typed, in order. A call the provider clipped gives the part that is left. */
export function typedCommands(text) {
  return logEvents(text).flatMap((entry) => {
    const command = typedCommand(entry) ?? (entry.label === "tool_use Bash"
      ? /"command":\s*"((?:[^"\\]|\\.)*)/.exec(entry.text)?.[1].replaceAll("\\n", "\n").replace(/\\(["\\])/g, "$1") : undefined);
    return command ? [command] : [];
  });
}

/** Pair an explicit permission result with its immediately preceding tool call in the provider transcript. */
export function permissionDenial(text) {
  const entries = logEvents(text);
  for (const [index, entry] of entries.entries()) {
    if (!["tool_result", "permission_denied"].includes(entry.kind) || !CLASSIFIER.test(entry.text)) continue;
    const preceding = entries[index - 1];
    const input = preceding?.kind === "permission_denied" ? entries[index - 2] : preceding;
    const next = entries[index + 1];
    const detail = entry.kind === "permission_denied" && next?.kind === "tool_result" && CLASSIFIER.test(next.text)
      ? next.text : entry.text;
    return { command: completeField(typedCommand(input) ?? null), classifierMessage: completeField(detail) };
  }
  return null;
}

/** Every string in a run log, whatever its shape, so the worker's final message can be found. */
export function logText(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(logText).join("\n");
  if (value && typeof value === "object") return Object.values(value).map(logText).join("\n");
  return "";
}
const MEASURED_FAILURE = /(?:^|\s)((?:CLOUD_[A-Z0-9_]*(?:UNAVAILABLE|FAILED|REFUSED|TIMEOUT|ERROR|NOT_RUN)|VIBE_[A-Z0-9_]*(?:FAILED|REFUSED|ERROR))\b[^\n]*|(?:control-lane|exact-tree-check|cloud outcome writer):\s*[^\n]*)/;
// A nonzero exit or an error's own prefix. A test count such as "0 failed" is neither.
const STATED_ERROR = /\b(?:exit(?:ed)? (?:with (?:exit )?)?(?:code |status )?[1-9]\d*|(?:fatal|[A-Za-z]*Error):)/i;
const EXIT = new RegExp(STATED_ERROR.source +
  "|\\b(?:failed|refused|denied|timed out|command not found|no such file or directory|killed by signal)\\b", "i");
// The provider's own fields ahead of a session's final message.
const RESULT_HEADER = /^(?:success|error_\w+) is_error=(?:true|false)(?: \w+=[^\s:]+)*(?::| \u2014)?\s*/;
const STATUS_ONLY = /^(?:(?:status|state)\s*[:=]\s*)?\[?(?:failed|error|cancell?ed)\]?$/i;

/** Identify the emitted batch guard or a legacy tooling-check summary, ignoring commands that quote the guard. */
export function batchToolingFailure(text) {
  const output = String(text ?? "").split(/\r?\n/).filter(line => !/^(?:\[[^\]\n]+\]\s+)?tool_use\b/.test(line));
  const refusal = output.filter(line => line.includes(HOST_BATCH_UNAVAILABLE) ||
    /\btooling check\b[^\n]{0,60}\bexit(?:ed)?\s+(?:with\s+)?(?:code\s+)?78\b/i.test(line));
  if (!refusal.length) return null;
  const sha = refusal.flatMap(line => [
    ...line.matchAll(/\b(?:hostSha=|(?:host|tooling)(?: commit| sha)?\s*[:=]?\s+|cloud-validation-host\.mjs[` ]+at\s+[\w.-]+\s+)[` ]*([a-f0-9]{7,40})\b/gi),
  ])[0]?.[1];
  return { exitCode: 78, hostSha: sha ?? null };
}

/** The failure one event reports: one vibe named, else the first line that reads like one. */
function eventFailure({ label = "", text, provider }) {
  const refused = /(?:^tool_result ERROR|^env\[error\])$/.test(label);
  // The provider marks a failed call, so its other output needs more than a word such as "failed".
  const error = provider && !refused ? STATED_ERROR : EXIT;
  const lines = text.split("\n").filter(line => line.trim());
  const named = lines.map(line => MEASURED_FAILURE.exec(line)?.[1]).find(Boolean);
  const failed = lines.findIndex(line => !STATUS_ONLY.test(line.trim()) &&
    !/^CLOUD_HOST_(?:SETUP_DONE|LANE_TIME|LANES)\b/.test(line) && error.test(line));
  const failure = failed === -1 ? null : lines[failed].trim();
  const following = failure && /^exit(?:ed)?\b/i.test(failure) && lines[failed + 1];
  const detail = named ?? (following ? `${failure}: ${following.trim()}` : failure) ?? (refused ? lines[0] : null);
  return { detail, named: Boolean(named), refused };
}

/**
 * The session's last real error, or null: the last failure vibe named, else the last the provider marked, else the last
 * its output states. With none of these, the final message when it reports a failure.
 */
export function cloudFailureDetail(text) {
  const events = sessionEvents(text);
  const spoken = ({ kind }) => kind === "assistant" || kind === "result";
  const failures = events.filter(event => !spoken(event)).map(eventFailure).filter(({ detail }) => detail);
  const final = events.filter(spoken).at(-1)?.text.replace(RESULT_HEADER, "");
  const substantive = failures.filter(({ detail }) => !/the managed lanes runner never started[.!]?$/i.test(detail));
  const failure = substantive.findLast(({ named }) => named) ?? substantive.findLast(({ refused }) => refused)
    ?? substantive.at(-1) ?? failures.at(-1);
  const detail = failure?.detail ?? final?.split("\n").find(line => EXIT.test(line));
  return detail ? redactSecrets(detail).trim().slice(0, failureLimit(detail)) : null;
}
