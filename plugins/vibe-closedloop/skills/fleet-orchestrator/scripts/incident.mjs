#!/usr/bin/env node
// A single private fleet-program ledger feeds the watcher and authorizes incident controls.
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { hotfixPreflight, liveDeployment, revertPreflight } from "./incident-preflight.mjs";

const { acquireLedgerLock } = await vibeCore("lib/fleet-orchestrator/scripts/helpers.mjs");
const { writeAtomic } = await vibeCore("lib/vibe/scripts/owned-state.mjs");
const { evidenceObject, readEvidence } = await vibeCore("lib/handoff/scripts/handoff-evidence.mjs");
const { recordedOperatorReply } = await vibeCore("lib/handoff/scripts/operator-reply.mjs");

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CONFIDENCE = new Set(["unconfirmed", "observed", "confirmed"]);
const id = value => {
  if (!SAFE_ID.test(value ?? "") || Object.hasOwn(Object.prototype, value)) throw new Error("incident IDs must be plain identifiers");
  return value;
};
function line(value, label) {
  if (typeof value !== "string" || !value.trim() || /[\x00-\x1f\x7f]/.test(value) || value.length > 1000) {
    throw new Error(`${label} needs one nonempty line`);
  }
  return value.trim();
}
const ledgerPath = program => path.join(program, "incidents.json");
const readLedger = program => existsSync(ledgerPath(program)) ? evidenceObject(readEvidence(ledgerPath(program))) : {};

function stopRequest({ worker, thread, turn, reason }, incident) {
  for (const token of [worker, thread, turn]) id(token);
  return `Authorize incident stop ${incident} ${worker} ${thread} ${turn}: ${line(reason, "stop reason")}`;
}

/** Authorize only the active thread and turn previously recorded for this incident. */
export async function requireWorkerStop({ program, incident, worker, thread, turn, reason, verifyReply = recordedOperatorReply, lock = acquireLedgerLock }) {
  const unlock = await lock(program, { file: "incidents.lock" });
  try {
    const ledger = readLedger(program);
    const row = ledger[id(incident)];
    const message = stopRequest({ worker, thread, turn, reason }, incident);
    const stop = row?.stops?.[message];
    if (!stop || row.closedAt) throw new Error("record this exact worker stop with incident.mjs request-stop before asking for authorization");
    if (stop.consumedAt) throw new Error("operator authorization for this worker turn was already used; request a fresh stop");
    const reply = verifyReply(program, message, Date.parse(stop.at));
    if (!reply) throw new Error(`recorded operator authorization required: "${message}"`);
    stop.consumedAt = new Date().toISOString();
    stop.authorized = reply;
    writeAtomic(ledgerPath(program), ledger);
    return reply;
  } finally {
    unlock();
  }
}

/** New material facts remain in the watcher snapshot until the lead acknowledges them. */
export function incidentAlerts(program) {
  return Object.entries(readLedger(program)).flatMap(([name, row]) =>
    Object.entries(row.observations).filter(([, note]) => note.material && !note.ack)
      .map(([key, note]) => `INCIDENT ${name} ${key} [${note.confidence}] ${note.text}`));
}

/** Reuse the database workload inventory as the production containment checklist. */
export function verifyContainment(workload, statement, entries) {
  const selected = workload?.statements?.filter(item => item.id === statement);
  const callers = selected?.length === 1 ? selected[0].callers : [];
  if (!Array.isArray(callers) || !callers.length || !Array.isArray(entries)) throw new Error("containment needs the culprit's complete workload manifest and caller dispositions");
  const hot = callers.filter(caller => caller.kind === "hot");
  if (new Set(hot.map(caller => caller.id)).size !== hot.length) throw new Error("containment caller IDs are ambiguous");
  for (const caller of hot) {
    const matches = entries.filter(item => item?.id === caller.id);
    const result = matches[0];
    if (matches.length !== 1 || !["covered", "excluded"].includes(result.action) || !result.evidence?.trim()) {
      throw new Error(`production caller ${caller.id} needs one containment action or exclusion with evidence`);
    }
  }
  for (const result of entries) if (!hot.some(caller => caller.id === result?.id)) throw new Error("containment entry does not match a production caller");
}

function pureGitEvidence(file) {
  return evidenceObject(readEvidence(path.resolve(file)));
}

/** Report a read-only check or record a verified preflight or observation in the program ledger. */
export async function incidentCommand(argv, { now = () => new Date(), verifyReply = recordedOperatorReply, lock = acquireLedgerLock } = {}) {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: {
    owner: { type: "string" }, ticket: { type: "string" }, key: { type: "string" }, by: { type: "string" },
    confidence: { type: "string" }, material: { type: "boolean" }, text: { type: "string" },
    worker: { type: "string" }, thread: { type: "string" }, turn: { type: "string" }, reason: { type: "string" },
    worktree: { type: "string" }, culprit: { type: "string" }, target: { type: "string" }, parent: { type: "string" },
    cut: { type: "string" }, tip: { type: "string" }, eligibility: { type: "string" },
    base: { type: "string" }, response: { type: "string" },
    workload: { type: "string" }, dispositions: { type: "string" }, statement: { type: "string" },
  } });
  if (positionals.length !== 3) throw new Error("usage: incident.mjs <program> <action> <incident-id> [options]");
  const [program, action, incident] = positionals;
  id(incident);
  const directory = realpathSync(program);
  if (action === "check-assignment" || action === "check-publication") {
    return incidentCheck(directory, incident, action, values, verifyReply);
  }
  const unlock = await lock(directory, { file: "incidents.lock" });
  try {
    const ledger = readLedger(directory);
    const row = ledger[incident];
    const at = now().toISOString();
    if (action === "open") {
      if (row) throw new Error("incident already exists");
      ledger[incident] = { owner: id(values.owner), ticket: id(values.ticket), openedAt: at, observations: {}, stops: {} };
    } else {
      if (!row) throw new Error("incident does not exist");
      if (row.closedAt && action !== "ack") throw new Error("incident is closed");
      if (action === "observe") {
        const key = id(values.key);
        const text = line(values.text, "observation");
        if (!CONFIDENCE.has(values.confidence)) throw new Error("observation requires unconfirmed, observed or confirmed confidence");
        const saved = row.observations[key];
        const material = Boolean(values.material);
        if (saved && saved.text === text && saved.confidence === values.confidence && saved.material === material) return { added: false };
        if (saved) throw new Error("use a new observation ID for materially new facts or confidence");
        row.observations[key] = { at, text, confidence: values.confidence, material };
      } else if (action === "ack") {
        const note = row.observations[id(values.key)];
        if (!note || values.by !== row.owner) throw new Error("only the named incident owner can acknowledge a recorded observation");
        note.ack ??= { at, by: row.owner };
      } else if (action === "request-stop") {
        const message = stopRequest(values, incident);
        const previous = row.stops[message];
        if (!previous || previous.consumedAt) {
          row.stops[message] = { at, ...(previous ? { prior: [...(previous.prior ?? []),
            { at: previous.at, consumedAt: previous.consumedAt, authorized: previous.authorized }] } : {}) };
        }
        writeAtomic(ledgerPath(directory), ledger);
        return { request: message };
      } else if (action === "revert") {
        row.revert = { ...revertPreflight(realpathSync(values.worktree), values.culprit, values.target, values.parent), at };
      } else if (action === "containment") {
        const workload = pureGitEvidence(values.workload).workload;
        const { entries } = pureGitEvidence(values.dispositions);
        const deployment = liveDeployment(realpathSync(values.worktree));
        if (workload?.head !== deployment.production) throw new Error("containment workload needs the exact deployed head");
        verifyContainment(workload, id(values.statement), entries);
        row.containment = { at, head: workload.head, statement: values.statement, entries };
      } else if (action === "hotfix") {
        const approvedException = ({ production, tip, eligibility }) => Boolean(eligibility && verifyReply(directory,
          `Authorize incident hotfix ${incident} ${production} ${tip}: ${line(eligibility, "hotfix exception")}`, Date.parse(row.openedAt)));
        row.hotfix = { ...hotfixPreflight(realpathSync(values.worktree), { ...values, approvedException }), at };
      } else if (action === "close") {
        row.closedAt = at;
      } else throw new Error("unknown incident action");
    }
    writeAtomic(ledgerPath(directory), ledger);
    return action === "observe" ? { added: true } : { incident, ...ledger[incident] };
  } finally {
    unlock();
  }
}

/** Report the program ledger's readiness for an explicit incident review without changing it. */
function incidentCheck(program, name, action, values, verifyReply) {
  const row = readLedger(program)[name];
  if (!row || row.closedAt) throw new Error("the check needs an open incident");
  let problems;
  if (action === "check-assignment") {
    if (values.response === "revert") {
      problems = row.revert?.feasible ? [] : ["record a feasible read-only revert preflight before assigning the revert"];
    } else if (["stop-gap", "hotfix"].includes(values.response)) {
      problems = row.containment ? [] : ["record verified containment before assigning the stop-gap or hotfix"];
    } else throw new Error("check-assignment needs --response revert|stop-gap|hotfix");
  } else {
    if (!values.worktree || !values.tip || !values.base) throw new Error("check-publication needs --worktree <path> --tip <sha> --base <branch>");
    problems = incidentPublicationProblems(program, name, row, values, verifyReply);
  }
  return { incident: name, status: problems.length ? "blocking-review-findings" : "clear",
    findings: problems.map(evidence => ({ blocking: true, evidence })) };
}

function incidentPublicationProblems(program, name, row, { worktree, tip, base }, verifyReply) {
  if (!row.hotfix || row.hotfix.tip !== tip || row.hotfix.branch !== base.replace(/^origin\//, "")) {
    return ["record a fresh hotfix preflight for this exact tip and PR base"];
  }
  try {
    const checked = hotfixPreflight(worktree, { cut: row.hotfix.cutPoint, tip, eligibility: row.hotfix.eligibility,
      approvedException: ({ production, tip, eligibility }) => Boolean(verifyReply(program,
        `Authorize incident hotfix ${name} ${production} ${tip}: ${eligibility}`, Date.parse(row.openedAt))),
      advise: () => {} });
    const problems = [...checked.warnings];
    if (row.containment?.head !== checked.production) problems.push("record containment for the currently deployed head");
    if (checked.branch !== row.hotfix.branch || checked.main !== row.hotfix.main || checked.green !== row.hotfix.green) {
      problems.push("renew hotfix preflight after the deployment refs changed");
    }
    return problems;
  } catch (error) {
    return [`the recorded hotfix preflight could not be verified: ${error.message}`];
  }
}

if (isEntryPoint(import.meta.url)) {
  try { process.stdout.write(JSON.stringify(await incidentCommand(process.argv.slice(2))) + "\n"); }
  catch (error) { process.stderr.write(error.message + "\n"); process.exitCode = 1; }
}
