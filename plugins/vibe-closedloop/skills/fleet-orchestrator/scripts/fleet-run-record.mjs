import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { prepareExperimentBrief, recordExperimentDispatch } from "../../../lib/fleet-orchestrator/scripts/experiment-brief.mjs";
import { admitMeasurement, budgetFindings, recordMeasurementStart, recordReplan, recordRun, recordVerdict, releaseMeasurement, runCommit, runIdentity, setMeasurementBudget,
  slotResultNumbers } from "../../../lib/fleet-orchestrator/scripts/run-ledger.mjs";
import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";

const [action, program, role, ...args] = process.argv.slice(2);
const MEASUREMENT_ACTIONS = { budget: measurementBudget, verdict: measurementVerdict, replan: measurementReplan, findings: measurementFindings };
try {
  if (action === "measurement-reserve") {
    const measurement = JSON.parse(role);
    const { finding } = await admitMeasurement(program, { ...measurement, warnAndContinue: true });
    if (finding) console.error(finding);
  } else if (action === "measurement-attached") {
    const [status, stderr] = args;
    const prefix = `FLEET_MEASUREMENT_STARTED ${role} `;
    const started = readFileSync(stderr, "utf8").split(/\r?\n/).find(line => line.startsWith(prefix));
    if (started) await recordMeasurementStart(program, { executionId: role, now: Date.parse(started.slice(prefix.length)) });
    else if (["4", "78", "79"].includes(status)) await releaseMeasurement(program, { executionId: role });
    else console.error(`fleet: measurement start unverified for ${role}; reservation retained`);
  } else if (action === "measurement-detached") {
    const run = JSON.parse(role);
    const executionId = run.input?.context?.measurement?.executionId;
    if (executionId && run.payload?.executionId === executionId && run.payload.startedAt) {
      await recordMeasurementStart(program, { executionId, now: Date.parse(run.payload.startedAt) });
    } else if (executionId && run.beforePayload) await releaseMeasurement(program, { executionId });
  } else if (action === "attached") {
    const [status, commit, stdout, stderr, command, reportFile] = args;
    const logs = { stdout: readFileSync(stdout, "utf8"), stderr: readFileSync(stderr, "utf8") };
    const reports = readReports(reportFile, true);
    reportProblems(reports);
    recordRun(program, { kind: "test", role, commit, command,
      numbers: slotResultNumbers(status, logs.stdout + "\n" + logs.stderr),
      findings: status === "0" ? "completed" : "failed", report: { exitCode: Number(status), ...logs, reports } });
  } else if (action === "detached") {
    const [state, evidenceFile] = args;
    const run = JSON.parse(state);
    if (["finished", "failed", "orphaned"].includes(run.status)) {
      const evidence = evidenceFile ? JSON.parse(readFileSync(evidenceFile, "utf8")) : null;
      if (!evidence) policyAdvisory({ code: "SLOT_EVIDENCE_UNAVAILABLE", directory: program,
        found: `could not copy the full evidence for slot run ${run.id}`, suggest: "retry slot-status to retrieve the evidence" });
      reportProblems(evidence?.reports);
      recordRun(program, { id: runIdentity("slot", `${role}:${run.id}`), kind: "test", role, commit: run.input?.commit,
        command: run.input?.command ?? "fleet slot heavy", numbers: slotResultNumbers(run.exitCode, evidence?.log ?? run.logTail),
        findings: run.exitCode === 0 ? "completed" : run.status, report: evidence ? { ...run, ...evidence } : run,
        replaceReport: Boolean(evidence) });
    }
  } else if (action === "capture") {
    const [id, commit, ticket, status, seconds, ended, reportFile] = args;
    const reports = readReports(reportFile);
    reportProblems(reports);
    const capture = ended ? JSON.parse(ended) : { ticket, status, seconds };
    recordRun(program, { id: runIdentity("capture", id), kind: "test", role, commit,
      command: "fleet.sh slot --capture", numbers: `exit=${status}${seconds ? `, seconds=${seconds}` : ""}`,
      findings: status === "0" ? "capture completed" : "capture failed", report: reports.length ? { ...capture, reports } : capture });
  } else if (action === "experiment") {
    const [brief, flag, query, cwd, operation, inputs = program] = args;
    const keyword = flag.startsWith("--experiment=") ? flag.slice("--experiment=".length) : query;
    recordExperimentDispatch(program, prepareExperimentBrief(readFileSync(brief, "utf8"), keyword, inputs),
      { command: `fleet.sh remote session ${operation} --experiment`, role, commit: runCommit(cwd) });
  } else if (Object.hasOwn(MEASUREMENT_ACTIONS, action)) {
    await measurementAction();
  }
} catch (error) {
  policyAdvisory({ code: "RUN_EVIDENCE_UNAVAILABLE", directory: program,
    found: `could not collect ${action} run evidence (${error.code ?? "invalid evidence"})`,
    suggest: "check the run output and repeat its status command when available" });
}

function readReports(file, missingIsEmpty = false) {
  if (!file) return [];
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch (error) {
    if (missingIsEmpty && error.code === "ENOENT") return [];
    return [{ error: "declared reports could not be copied" }];
  }
}

function reportProblems(reports = []) {
  const errors = reports.filter(report => report.error);
  if (errors.length) policyAdvisory({ code: "SLOT_REPORTS_UNAVAILABLE", directory: program,
    found: `${errors.length} declared report(s) could not be copied`, suggest: "check the reports named in the saved run evidence" });
}

async function measurementAction() {
  try {
    const { values } = parseArgs({ args: process.argv.slice(4), strict: true, options: {
      runs: { type: "string" }, hours: { type: "string" }, ticket: { type: "string" }, attempt: { type: "string" },
      criterion: { type: "string" }, outcome: { type: "string" }, decision: { type: "string" }, tradeoff: { type: "string" } } });
    if (!program) throw new Error(`${action} needs the program directory`);
    const lines = await MEASUREMENT_ACTIONS[action](values);
    process.stdout.write(lines.map(line => `${line}\n`).join(""));
  } catch (error) {
    process.stderr.write(`fleet-run-record.mjs ${action}: ${error.message}\n`);
    process.exitCode = 2;
  }
}

async function measurementBudget({ runs, hours }) {
  const budget = await setMeasurementBudget(program, { runs: Number(runs), hours: Number(hours) });
  return [`measurement budget runs=${budget.runs} hours=${budget.hours}`];
}

async function measurementVerdict({ ticket, attempt, criterion, outcome }) {
  await recordVerdict(program, { ticket, attempt: Number(attempt), criterion, outcome });
  return [`verdict recorded ${ticket} attempt=${attempt}`];
}

async function measurementReplan({ ticket, attempt, decision, tradeoff }) {
  await recordReplan(program, { ticket, attempt: Number(attempt), decision, tradeoff });
  return [`re-plan recorded ${ticket} attempt=${attempt} decision=${decision}`];
}

function measurementFindings() {
  return budgetFindings(program);
}
