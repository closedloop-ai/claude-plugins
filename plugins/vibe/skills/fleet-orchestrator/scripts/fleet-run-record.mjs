import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { prepareExperimentBrief, recordExperimentDispatch } from "../../../lib/fleet-orchestrator/scripts/experiment-brief.mjs";
import { recordRun, runCommit, runIdentity, slotResultNumbers, updateExperimentBudget } from "../../../lib/fleet-orchestrator/scripts/run-ledger.mjs";
import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";

const [action, program, role, ...args] = process.argv.slice(2);

// Budgeted measurements use this existing ledger entry point to admit a fleet command.
if (["experiment-budget", "experiment-run", "experiment-verdict", "experiment-replan"].includes(action)) {
  try {
    if (action === "experiment-run" && (args[0] !== "--" || !args[1])) throw new Error("experiment-run needs -- <fleet command>");
    await updateExperimentBudget(program, action, { slug: role, runs: Number(role), hours: Number(args[0]), reason: args[0] });
    if (action === "experiment-run") {
      const launched = spawnSync(args[1], args.slice(2), { stdio: "inherit" });
      if (launched.error) throw launched.error;
      process.exitCode = launched.status ?? 1;
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
try {
  if (action === "attached") {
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
