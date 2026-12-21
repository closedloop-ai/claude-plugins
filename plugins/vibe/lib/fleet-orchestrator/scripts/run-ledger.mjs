import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync } from "node:fs";
import path from "node:path";
import { writeAtomic } from "../../vibe/scripts/owned-state.mjs";
import { redactSecrets } from "../../vibe/scripts/secret-redaction.mjs";
import { policyAdvisory } from "../../vibe/scripts/policy-advisory.mjs";

// Keep the same filename older experiment dispatchers and program records already use.
export const RUN_LEDGER = "experiments.md";
export const RESEARCH_INDEX = "research.md";
const ID = /^[a-z0-9][a-z0-9-]{0,80}$/i;

/** Keep private host paths and secret-looking values out of the searchable summaries. */
function summary(value) {
  return redactSecrets(String(value ?? "unknown")).replace(/(^|[\s"'=:(])(?:~?\/|[a-z]:[\\])[^\s"'\x60)]+/gi, "$1<local path>")
    .replace(/[\r\n]+/g, " ").slice(0, 1600);
}

/** A checkout's commit, or unknown if the run used a non-repository directory. */
export function runCommit(cwd) {
  try {
    return execFileSync("git", ["-C", cwd, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000 }).trim();
  } catch { return null; }
}

/** Copy explicitly declared regular report files within the run's checkout. */
export function copyRunReports(cwd, files) {
  if (!files.length) return [];
  const root = realpathSync(cwd);
  return files.map(file => {
    try {
      const logical = path.resolve(root, file);
      const target = realpathSync(logical);
      const info = lstatSync(logical);
      if (path.isAbsolute(file) || !target.startsWith(root + path.sep) || !info.isFile() || info.size > 16 * 1024 * 1024) {
        return { file: summary(file), error: "report must be a regular file inside the run checkout and at most 16 MiB" };
      }
      return { file, content: readFileSync(target).toString("base64"), encoding: "base64" };
    } catch (error) { return { file: summary(file), error: error.code ?? "report could not be read" }; }
  });
}

/** Report the usual Node and Python test summaries when available, along with the exit result. */
export function slotResultNumbers(exitCode, output = "") {
  const counts = new Map();
  for (const [, key, count] of output.matchAll(/^(?:#|ℹ) (tests|pass|fail|skipped) (\d+)\r?$/gm)) counts.set(key, count);
  if (!counts.size) {
    for (const [, count, key] of output.matchAll(/\b(\d+) (passed|failed|skipped|errors?)\b/g)) counts.set(key, count);
  }
  return [`exit=${exitCode ?? "unknown"}`, ...Array.from(counts, ([key, count]) => `${key}=${count}`)].join(", ");
}

/** Record a run and its locally readable evidence. Polling the same run ID is idempotent. */
export function recordRun(dir, { id = randomUUID(), kind, date = new Date().toISOString(), commit, role, command, numbers, findings, report, replaceReport = false }) {
  if (!dir || !ID.test(id)) return null;
  const lock = path.join(dir, "evidence", `.${id}.lock`);
  const ledger = path.join(dir, RUN_LEDGER);
  const marker = `<!-- run:${id} -->`;
  let locked = false;
  try {
    mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
    try { mkdirSync(lock, { mode: 0o700 }); locked = true; }
    catch (error) { if (error.code === "EEXIST") return null; throw error; }
    const evidence = `evidence/${id}.json`;
    const row = `- ${[date, kind, commit, role, command, numbers, findings].map(summary).join(" | ")} | [evidence](${evidence}) ${marker}\n`;
    if (replaceReport || !existsSync(path.join(dir, evidence))) {
      writeAtomic(path.join(dir, evidence), report ?? { status: numbers, findings });
    }
    const previous = existsSync(ledger) ? readFileSync(ledger, "utf8") : "";
    if (!previous.includes(marker)) appendFileSync(ledger, `\n${row}`, { mode: 0o600 });
    if (kind === "research") {
      const index = path.join(dir, RESEARCH_INDEX);
      if (!(existsSync(index) && readFileSync(index, "utf8").includes(marker))) {
        appendFileSync(index, `\n- ${summary(date)} | ${summary(findings)} | [evidence](${evidence}) ${marker}\n`, { mode: 0o600 });
      }
    }
    return evidence;
  } catch (error) {
    policyAdvisory({ code: "RUN_LEDGER_UNAVAILABLE", directory: dir, found: `Could not record ${kind} evidence (${error.code ?? "write failed"})`,
      suggest: "restore access to the program ledger and evidence directory, then repeat the status or report command" });
    return null;
  } finally {
    if (locked) { try { rmdirSync(lock); } catch { /* Keep the original run result. */ } }
  }
}

/** Use stable identities for completion receipts that may be replayed. */
export function runIdentity(kind, value) {
  return kind + "-" + createHash("sha256").update(String(value)).digest("hex").slice(0, 24);
}

/** Find local references in handover and ledger text and surface each missing target once. */
export function missingRunFiles(dir, handover) {
  const missing = new Map();
  for (const [file, base] of [[handover, handover && path.dirname(handover)], [path.join(dir, RUN_LEDGER), dir]]) {
    if (!file) continue;
    let text;
    try { text = readFileSync(file, "utf8"); } catch { continue; }
    const references = [
      ...[...text.matchAll(/\]\((<[^>\r\n]+>|[^\s)#]+)(?:#[^)]*)?\)/g)].map(match => match[1].replace(/^<|>$/g, "")),
      ...[...text.matchAll(/^\s*(?:[-*]\s+)?READ\s+([^\r\n]+)$/gm)].map(match => match[1].trim().replace(/^\x60|\x60$/g, "")),
      ...(file === handover ? [
        ...[...text.matchAll(/\x60([^\x60\r\n]+\.(?:md|jsonl?|txt|ya?ml|csv|log))\x60/g)].map(match => match[1]),
        ...[...text.matchAll(/\b(?:read|open|load|see)\s+([\w./-]+\.(?:md|jsonl?|txt|ya?ml|csv|log))\b/gi)].map(match => match[1]),
      ] : []),
    ];
    for (const reference of references) {
      if (/^(?:[a-z][a-z0-9+.-]*:|#|<)/i.test(reference)) continue;
      let target;
      try { target = path.resolve(base, decodeURIComponent(reference.split("#", 1)[0])); }
      catch { continue; }
      try { if (lstatSync(target).isFile() || existsSync(target)) continue; } catch { /* Missing or inaccessible. */ }
      missing.set(target, `WARNING missing ${summary(reference)} (from ${path.basename(file)})`);
    }
  }
  return [...missing.values()];
}

/** Search the same ledger and research index shown on resume. */
export function programRunMatches(dir, query) {
  const keyword = query.toLowerCase();
  return [RUN_LEDGER, RESEARCH_INDEX].flatMap(file => {
    try {
      return readFileSync(path.join(dir, file), "utf8").split(/\r?\n/).flatMap((text, index) =>
        text.toLowerCase().includes(keyword) ? [{ source: file, line: index + 1, text }] : []);
    } catch { return []; }
  });
}
