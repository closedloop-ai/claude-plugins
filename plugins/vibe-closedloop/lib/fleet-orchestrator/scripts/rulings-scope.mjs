#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { readConfig, resolveWorkDir } from "../../codex-fleet-monitor/scripts/work-dir.mjs";
import { installedProviders } from "../../vibe/scripts/provider.mjs";
import { ticketStatusLookup } from "../../../skills/handoff/scripts/unit-review.mjs";
import { DEFAULT_RECEIPT_MINUTES, receiptMinutes, rulingNamesTarget, rulingSources, saveReceipt } from "./rulings-lookup.mjs";
import { parseRulingRecords, RULING_METADATA_MARKER, rulingSpeakers, selectUnreadRulings } from "./ruling-records.mjs";
import { recordedOperatorName } from "../../vibe/scripts/session-record.mjs";

const DOCUMENT_KEY = /^[A-Z][A-Z0-9]*-[1-9]\d*$/;
const METADATA = /^\s*<!--\s*scope:\s*([^;]+);\s*retire:\s*(\S+)\s*-->\s*$/;
const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/;
const slug = (value) => typeof value === "string" ? value.trim().toUpperCase() : "";

/** Apply scope metadata immediately after a ruling's opening line or heading. */
export function scopedRecord({ line, text, metadataLine = "" }, role, typed = false) {
  const fields = METADATA.exec(metadataLine);
  const scope = fields?.[1].trim() === "global" ? "global" : fields?.[1].split(",").map(slug);
  const retire = fields?.[2];
  const scoped = Array.isArray(scope) && scope.every((key) => typed ? ["issue", "requirements"].includes(role(key)) : DOCUMENT_KEY.test(key));
  const validRetirement = retire === "manual" || (retire === "all-scopes-terminal" && scoped && (!typed || scope.every((key) => role(key) === "issue")))
    || (ISO_TIME.test(retire ?? "") && Number.isFinite(Date.parse(retire)));
  if ((scope === "global" || scoped) && validRetirement) {
    return { line, text, scope: scoped ? [...new Set(scope)] : scope, retire };
  }
  return { line, text, scope: "global", retire: "manual", metadata: RULING_METADATA_MARKER.test(metadataLine) ? "invalid" : "legacy" };
}

/** Follow explicit producing relationships across the ticket, its plans and their PRDs. */
function ticketLineage(ticket, details, role) {
  const index = new Map();
  const children = new Map();
  const parents = new Map();
  const add = (map, from, to) => {
    if (!map.has(from)) map.set(from, new Set());
    map.get(from).add(to);
  };
  for (const row of details) {
    const key = slug(row?.document?.slug);
    if (!row?.found || !DOCUMENT_KEY.test(key)) continue;
    index.set(key, row);
    for (const link of row.artifact_links ?? []) {
      const target = slug(link.target_slug);
      if (link.target_kind !== "DOCUMENT" || link.link_type !== "PRODUCES" || !["in", "out"].includes(link.direction)) continue;
      const [parent, child] = link.direction === "in" ? [target, key] : [key, target];
      const parentType = role(parent), childType = role(child);
      if (!((parentType === "requirements" && (childType === "plan" || childType === "issue"))
        || (parentType === "plan" && childType === "issue"))) continue;
      add(children, parent, child);
      add(parents, child, parent);
    }
  }
  const exact = index.has(ticket) ? ticket : [...index].find(([, row]) => slug(row.document.legacy_slug) === ticket)?.[0] ?? ticket;
  const directParents = [...(parents.get(exact) ?? [])];
  const plans = directParents.filter((key) => role(key) === "plan");
  const prds = new Set([...(role(exact) === "requirements" ? [exact] : []), ...directParents.filter((key) => role(key) === "requirements"),
    ...plans.flatMap((key) => [...(parents.get(key) ?? [])])]);
  const branches = new Set([...prds].flatMap((key) => [...(children.get(key) ?? [])].filter((key) => role(key) === "plan")));
  const siblings = new Set([...prds, ...branches].flatMap((key) => [...(children.get(key) ?? [])])
    .filter((key) => role(key) === "issue" && key !== exact));
  return { exact, plans, prds, siblings, observed: index.has(exact), observations: [...new Set([exact, ...plans, ...branches, ...prds, ...siblings])]
    .map((key) => ({ slug: key, syncedAt: index.get(key)?.document.last_synced_at ?? null,
      observedStatus: index.get(key)?.document.status ?? null, truncated: index.get(key)?.truncated ?? null })) };
}

/** Manual and dated retirement need only a clock. A scope-terminal rule needs live issue observations. */
export function timeRetirement(retire, now) {
  if (retire === "all-scopes-terminal") return null;
  if (retire === "manual") return { reason: "manual", retired: false };
  const retired = now >= Date.parse(retire);
  return { retired, reason: retired ? "expired" : "expiry-in-future" };
}

function retirement(record, getLive, now, window, terminal) {
  const byTime = timeRetirement(record.retire, now);
  if (byTime) return byTime;
  const observations = record.scope.map((key) => {
    const entry = getLive(key);
    const seen = Date.parse(entry?.observedAt);
    const fresh = entry?.readDuringLookup || seen <= now && now - seen <= window;
    return { slug: key, status: entry?.status ?? null, observedAt: entry?.observedAt ?? null, fresh: Boolean(fresh) };
  });
  const retired = observations.every(({ fresh, status }) => fresh && terminal.has(status));
  return { retired, reason: retired ? "all-scopes-terminal" : observations.every(({ fresh, status }) => fresh && status)
    ? "scope-still-open" : "live-status-unresolved", observations };
}

/** Classify rulings using provider evidence. Only recent live issue reads allow terminal retirement. */
export function scopedRulings(sources, { ticket, evidence = {}, tracker, lookupStatus, history = false,
  operator, now = Date.now(), minutes = DEFAULT_RECEIPT_MINUTES } = {}) {
  const requested = slug(ticket);
  const role = (key) => DOCUMENT_KEY.test(key) && Object.entries(tracker?.prefixes ?? {})
    .find(([, prefixes]) => prefixes.includes(key.split("-")[0]))?.[0];
  const valid = DOCUMENT_KEY.test(requested) && (!tracker || ["issue", "requirements", "alias"].includes(role(requested)));
  const warnings = ticket !== undefined && !valid ? ["Unrecognized ticket key. Showing global rulings."] : [];
  const lineage = valid ? ticketLineage(requested, evidence?.lineage ?? [], role) : null;
  const terminal = new Set(tracker?.terminalStatuses ?? []);
  const live = new Map();
  for (const entry of evidence?.live ?? []) {
    const key = slug(entry?.slug);
    if (role(key) !== "issue" || !Number.isFinite(Date.parse(entry.observedAt))) continue;
    if (!live.has(key) || Date.parse(entry.observedAt) >= Date.parse(live.get(key).observedAt)) {
      live.set(key, { status: entry.status, observedAt: entry.observedAt });
    }
  }
  const checked = new Set();
  const getLive = (key) => {
    if (lookupStatus && !checked.has(key)) {
      checked.add(key);
      const { status } = lookupStatus(key) ?? {};
      if (typeof status === "string") live.set(key, { status, observedAt: new Date().toISOString(), readDuringLookup: true });
    }
    return live.get(key);
  };
  const groups = { global: [], applicable: [], related: [] };
  const retired = [];
  const unclassified = [];
  const speakers = rulingSpeakers(sources.map(({ text }) => text), operator);
  for (const { file, text } of sources) {
    if (text == null) continue;
    const { records, unread } = parseRulingRecords(text, { speakers });
    const names = lineage ? [...new Set([requested, lineage.exact])] : [];
    const candidates = selectUnreadRulings(file, unread, (entry) => rulingNamesTarget(entry, names));
    unclassified.push(...candidates.matches);
    if (candidates.warning) warnings.push(candidates.warning);
    for (const parsed of records) {
      const record = scopedRecord(parsed, role, Boolean(tracker));
      const { scope } = record;
      const reason = scope === "global" ? "global" : !lineage ? null :
        scope.includes(lineage.exact) ? "exact-ticket" : scope.some((key) => lineage.prds.has(key)) ? "inherited-prd"
          : scope.some((key) => lineage.siblings.has(key)) ? "related-sibling" : null;
      if (!reason) continue;
      const disposition = retirement(record, getLive, now, minutes * 60_000, terminal);
      if (disposition.retired && !history) {
        retired.push({ source: file, line: record.line, scope, reason, retirement: disposition });
        continue;
      }
      const group = reason === "global" ? "global" : reason === "related-sibling" ? "related" : "applicable";
      groups[group].push({ source: file, ...record, reason, retirement: disposition });
    }
  }
  return { groups, retired, unclassified, warnings, lineage: lineage && { requested, ticket: lineage.exact, observed: lineage.observed, plans: lineage.plans,
    prds: [...lineage.prds], siblings: [...lineage.siblings], observations: lineage.observations } };
}

function main(args) {
  const { values } = parseArgs({ args, options: { "orch-dir": { type: "string" }, ticket: { type: "string" },
    evidence: { type: "string" }, history: { type: "boolean" } } });
  if (!values["orch-dir"]) throw new Error("usage: rulings-scope.mjs --orch-dir <program> [--ticket <key>] [--evidence <json>] [--history]");
  const program = resolveWorkDir(values["orch-dir"]);
  const { dir, home } = program;
  const sources = rulingSources(dir, home);
  const [provider] = installedProviders();
  const tickets = provider?.contract.data?.tickets;
  const tracker = tickets?.rulingScopes;
  const statusSpec = tickets?.statusLookup;
  const lookupStatus = statusSpec?.tokenEnv && process.env[statusSpec.tokenEnv] ? ticketStatusLookup(statusSpec) : undefined;
  let evidence = {}, evidenceWarning;
  if (values.evidence) {
    try {
      const parsed = JSON.parse(readFileSync(values.evidence, "utf8"));
      if (!parsed || (parsed.lineage !== undefined && !Array.isArray(parsed.lineage))
        || (parsed.live !== undefined && !Array.isArray(parsed.live))) throw new Error("invalid evidence shape");
      evidence = parsed;
    } catch {
      evidenceWarning = "Could not read the tracker evidence. Status and lineage may be unresolved.";
    }
  }
  const createdAt = new Date().toISOString();
  const result = scopedRulings(sources, { ticket: values.ticket, evidence, tracker, lookupStatus, history: values.history, now: Date.parse(createdAt),
    operator: recordedOperatorName(process.cwd()), minutes: receiptMinutes(readConfig(program)) });
  if (evidenceWarning) result.warnings.push(evidenceWarning);
  const receipt = saveReceipt(dir, { version: 1, action: "scope", target: result.lineage?.requested ?? "global", createdAt, ...result });
  process.stdout.write(JSON.stringify(receipt, null, 2) + "\n");
}

if (isEntryPoint(import.meta.url)) {
  try { main(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
