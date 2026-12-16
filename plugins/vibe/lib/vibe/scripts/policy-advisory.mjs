import { appendFileSync, closeSync, constants, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { redactSecrets } from "./secret-redaction.mjs";
import { absoluteGitDir } from "./session-record.mjs";

export const POLICY_ADVISORIES_FILE = "vibe-policy-advisories.jsonl";

function advisoryDirectory(worktree) {
  try { return absoluteGitDir(worktree); }
  catch { return path.join(homedir(), ".local", "state", "vibe"); }
}

function oneLine(value) {
  return redactSecrets(value).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim();
}

/** Record a policy finding in private worktree or program state and emit a stable stderr alert for the caller. */
export function policyAdvisory({ code, found, suggest, worktree = process.cwd(), directory }, {
  emit = (line) => process.stderr.write(line + "\n"), now = Date.now,
} = {}) {
  const event = { code, found: oneLine(found), suggest: oneLine(suggest), at: now() };
  emit(`Warning [${code}]: ${event.found}. Suggested route: ${event.suggest}`);
  let recorded = false;
  try {
    const dir = directory ?? advisoryDirectory(worktree);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = openSync(path.join(dir, POLICY_ADVISORIES_FILE),
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try { appendFileSync(file, JSON.stringify(event) + "\n"); } finally { closeSync(file); }
    recorded = true;
  } catch (error) {
    emit(`Warning [${code}]: could not save the policy advisory (${error?.code ?? "write failed"})`);
  }
  emit(`VIBE_POLICY_ADVISORY ${JSON.stringify({ ...event, recorded })}`);
  return event;
}
