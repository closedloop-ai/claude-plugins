import { existsSync, readFileSync } from "node:fs";
import { prepareExperimentBrief, recordExperimentDispatch } from "../../../lib/fleet-orchestrator/scripts/experiment-brief.mjs";
import { recordRun, runCommit, runIdentity, slotResultNumbers } from "../../../lib/fleet-orchestrator/scripts/run-ledger.mjs";
import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";

const [action, program, role, ...args] = process.argv.slice(2);
try {
  if (action === "attached") {
    const [status, commit, stdout, stderr, command, reportFile] = args;
    const logs = { stdout: readFileSync(stdout, "utf8"), stderr: readFileSync(stderr, "utf8") };
    let reports = [];
    if (existsSync(reportFile)) {
      try { reports = JSON.parse(readFileSync(reportFile, "utf8")); }
      catch { reports = [{ error: "declared reports could not be copied" }]; }
    }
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
    const [id, commit, ticket, status, seconds, ended] = args;
    recordRun(program, { id: runIdentity("capture", id), kind: "test", role, commit,
      command: "fleet.sh slot --capture", numbers: `exit=${status}${seconds ? `, seconds=${seconds}` : ""}`,
      findings: status === "0" ? "capture completed" : "capture failed", report: ended ? JSON.parse(ended) : { ticket, status, seconds } });
  } else if (action === "experiment") {
    const [brief, flag, query, cwd, operation] = args;
    const keyword = flag.startsWith("--experiment=") ? flag.slice("--experiment=".length) : query;
    recordExperimentDispatch(program, prepareExperimentBrief(readFileSync(brief, "utf8"), keyword, program),
      { command: `fleet.sh remote session ${operation} --experiment`, role, commit: runCommit(cwd) });
  }
} catch (error) {
  policyAdvisory({ code: "RUN_EVIDENCE_UNAVAILABLE", directory: program,
    found: `could not collect ${action} run evidence (${error.code ?? "invalid evidence"})`,
    suggest: "check the run output and repeat its status command when available" });
}


function reportProblems(reports = []) {
  const errors = reports.filter(report => report.error);
  if (errors.length) policyAdvisory({ code: "SLOT_REPORTS_UNAVAILABLE", directory: program,
    found: `${errors.length} declared report(s) could not be copied`, suggest: "check the reports named in the saved run evidence" });
}
