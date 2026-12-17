import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import path from "node:path";
import { git } from "../../vibe/scripts/session-record.mjs";
import { regularJson, writeAtomic } from "../../vibe/scripts/owned-state.mjs";
import { redactSecrets } from "../../vibe/scripts/cloud-redaction.mjs";

export const DEFERRED_REPLY = "Deferred to the next PR.";
const slug = /^[\w.-]+$/;

function ticketDirectory(worktree, ticket) {
  const common = git(worktree, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  // A hash also accepts local ticket references without letting them become filesystem paths.
  return path.join(common, "vibe-deferred-review", createHash("sha256").update(ticket).digest("hex"));
}

/** Keep a repo-local inbox that survives retirement of the original worktree. */
export function recordDeferredReview(worktree, ticket, pr, thread) {
  if (!slug.test(ticket ?? "") || !thread.url) return null;
  const summary = redactSecrets(String(thread.text ?? "")).replace(/[\s\x00-\x1f\x7f]+/g, " ").trim().slice(0, 280);
  const row = { ticket, pr, link: thread.url, path: thread.path ?? null, line: thread.line ?? null, summary: summary || "Review comment" };
  const key = createHash("sha256").update(pr + "\n" + thread.threadId).digest("hex");
  const file = path.join(ticketDirectory(worktree, ticket), key + ".json");
  try { writeAtomic(file, row, { exclusive: true }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  return row;
}

/** Claim each deferred comment once, across concurrent starts of the next worktree for the ticket. */
export function takeDeferredReview(worktree, ticket) {
  if (!slug.test(ticket ?? "")) return [];
  const directory = ticketDirectory(worktree, ticket);
  let names;
  try { names = readdirSync(directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name)); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  return names.flatMap(name => {
    const file = path.join(directory, name);
    const row = regularJson(file);
    if (row.ticket !== ticket) return [];
    try { writeAtomic(file + ".shown", { shown: true }, { exclusive: true, createParent: false }); }
    catch (error) { if (error.code === "EEXIST") return []; throw error; }
    return [row];
  });
}
