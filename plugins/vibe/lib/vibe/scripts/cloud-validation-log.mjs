import { redactSecrets } from "./cloud-redaction.mjs";

export const HOST_BATCH_UNAVAILABLE = "CLOUD_HOST_BATCH_UNAVAILABLE";
export const CLOUD_PERMISSION_DENIED = "CLOUD_PERMISSION_DENIED";
export const CODEX_ENV_STARTING = "CLOUD_CODEX_ENV_STARTING";
export const CODEX_ENV_READ_ONLY = "CLOUD_CODEX_ENV_READ_ONLY";

/** Recognize the provider's setup report even when it supplies no machine outcomes. */
export function codexEnvironmentStarting(text) {
  return /\b(?:(?:assigned|Codex cloud)\s+)*environment\s+(?:(?:is|was)\s+)?still\s+starting\b/i.test(String(text ?? ""));
}

/** Recognize both filesystem errors and the provider's plain-language refusal. */
export function codexEnvironmentReadOnly(text) {
  return /\bread[- ]only\s+file\s*system\b|\bfile\s*system\s+(?:(?:is|was)\s+)?(?:(?:restricted|limited)\s+to\s+)?read[- ]only\b/i.test(String(text ?? ""));
}

/** Retain the explicit setup cause before the provider's summary drops its path. */
export function cloudHostSetupFailure(text) {
  const match = /(?:^|\n)(?:CLOUD_HOST_UNAVAILABLE: )?(CLOUD_HOST_SETUP_UNAVAILABLE: [^\r\n]+)/.exec(String(text ?? ""));
  return match ? redactSecrets(match[1]).trim().slice(0, match[1].includes("no writable scratch folder: [") ? 16_384 : 400) : null;
}

const TOOL_EVENT = /^(?:\[[^\]\n]+\]\s+)?(tool_use(?: [\w.-]+)?|tool_result(?: ERROR)?|permission_denied [\w.-]+ \[classifier\]|assistant|user|result|env\[error\]):\s*/;
const CLASSIFIER = /^(?:Permission for this action (?:has been denied|was denied by the Claude Code auto mode classifier)\. Reason:\s*|permission_denied\s+\S+\s+\[classifier\]:\s*|(?=\[Destructive or Unwanted Actions\]))/i;
const TRUNCATED = /[…]|\[\+\d+ chars\]|\[truncated\]/i;

/** Preserve whole redacted fields. Provider clipping or a field above the bound is reported explicitly. */
function completeField(value) {
  if (!value || TRUNCATED.test(value)) return null;
  const safe = redactSecrets(value).trim();
  return Buffer.byteLength(safe) <= 16 * 1024 ? safe : null;
}

/** Pair an explicit permission result with its immediately preceding tool call in the provider transcript. */
export function permissionDenial(text) {
  const entries = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const event = TOOL_EVENT.exec(line);
    if (event) {
      const label = event[1];
      const kind = label.split(" ")[0];
      const content = line.slice(event[0].length);
      entries.push({ kind, label, text: kind === "permission_denied" ? `${label}: ${content}` : content });
    }
    else if (entries.length) entries.at(-1).text += "\n" + line;
    else if (line.trim()) entries.push({ kind: "tool_result", text: line });
  }
  for (const [index, entry] of entries.entries()) {
    if (!["tool_result", "permission_denied"].includes(entry.kind) || !CLASSIFIER.test(entry.text)) continue;
    const preceding = entries[index - 1];
    const input = preceding?.kind === "permission_denied" ? entries[index - 2] : preceding;
    const next = entries[index + 1];
    const detail = entry.kind === "permission_denied" && next?.kind === "tool_result" && CLASSIFIER.test(next.text)
      ? next.text : entry.text;
    let command;
    if (input?.label === "tool_use Bash") {
      try { command = JSON.parse(input.text).command; }
      catch { /* The provider may have clipped the tool event. */ }
    } else if (input?.kind === "tool_use") {
      command = /^Bash\s+([\s\S]+)$/i.exec(input.text)?.[1]?.replace(/\s+\(timeout=\d+\)\s*$/, "");
    }
    return { command: completeField(typeof command === "string" ? command : null), classifierMessage: completeField(detail) };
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
const EVENT = /^(?:\[[^\]\n]+\]\s+)?(?:tool_result:|assistant:|result:|env\[error\]:)\s*/;
const MEASURED_FAILURE = /(?:^|\s)((?:CLOUD_[A-Z0-9_]*(?:UNAVAILABLE|FAILED|REFUSED|TIMEOUT|ERROR|NOT_RUN)|VIBE_[A-Z0-9_]*(?:FAILED|REFUSED|ERROR))\b[^\n]*|(?:control-lane|exact-tree-check):\s*[^\n]*)/;
const EXIT = /\b(?:exit(?:ed)? (?:with (?:exit )?)?(?:code |status )?[1-9]\d*|(?:failed|refused|denied|timed out|command not found|no such file or directory|killed by signal)\b|(?:fatal|[A-Za-z]*Error):)/i;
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

/** Recover the earliest actionable tool failure ahead of assistant summaries and result-event headers. */
export function cloudFailureDetail(text) {
  const lines = String(text ?? "").split(/\r?\n/).filter(Boolean);
  const output = lines.filter(line => !/^(?:\[[^\]\n]+\]\s+)?(?:tool_use\b|(?:assistant|result):)/.test(line));
  const measured = output.map(line => MEASURED_FAILURE.exec(line.replace(EVENT, ""))?.[1]).find(Boolean);
  const failedTool = output.findIndex(line => {
    const detail = line.replace(EVENT, "");
    return !STATUS_ONLY.test(detail.trim()) && !/^CLOUD_HOST_(?:SETUP_DONE|LANE_TIME|LANES)\b/.test(detail) && EXIT.test(detail);
  });
  const failure = failedTool === -1 ? null : output[failedTool].replace(EVENT, "").trim();
  const following = failure && /^exit(?:ed)?\b/i.test(failure) && output[failedTool + 1];
  const summary = lines.find(line => /(?:assistant:|result:)/.test(line) && EXIT.test(line.replace(EVENT, "")));
  const detail = measured ?? (following && !EVENT.test(following) ? `${failure}: ${following.trim()}` : failure) ?? summary?.replace(EVENT, "");
  return detail ? redactSecrets(detail).trim().slice(0, 400) : null;
}
