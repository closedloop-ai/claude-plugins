#!/usr/bin/env node
// Builds the prompt that sends QA findings to a writer, with their evidence
// where the writer can open it. A finding once went to a writer on another
// machine as prose while its QA record and screenshots stayed behind, and the
// writer stalled asking for the story and the evidence.
//
// Usage: finding-brief.mjs <orchDir> --findings <findings.json> --prompt <prompt .md> [--where local|remote]
//        finding-brief.mjs <orchDir> --findings <findings.json> --require-disposition [--worktree <session worktree>]
//        finding-brief.mjs <orchDir> --findings <findings.json> --session-section [--worktree <session worktree> [--base <PR base>]]
//          [--ticket <body> [--member <slug>=<body> ...]]
//
// --session-section renders a private Visual QA report. It runs before the handoff gate, so an overflow
// disposition verifies only against the session worktree's repository, PR base and decision table, and the ticket and
// member bodies given.
//
// findings.json: {"head": "<sha>", "findings": [{"id", "summary", "story" or "route",
//   "viewport", "selector" and/or "screenshots": [paths], "touchedSurface": true|false,
//   "disposition": "fixed: <sha>"|"ticket: <id>" when touched, unless the
//   critic set "blocking": false in findings it accepted in --worktree}]}
// Each finding needs a summary, a story id or route, a viewport, and a
// selector or at least one screenshot that exists; any other finding is
// refused (exit 1) and nothing is written. Screenshots are copied into
// <prompt>.evidence/, which `fleet.sh` ships beside the prompt, and the prompt
// names each one at the path the writer opens: under REMOTE_STATE_DIR's
// .fleet-orchestrator/ for `--where remote` (from <orchDir>/config.env),
// otherwise the local copy.

import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";
import { defaultBranchName } from "../../../lib/vibe/scripts/fetched-default.mjs";
import { git } from "../../../lib/vibe/scripts/session-record.mjs";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { readEvidence } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { bodyCriteriaIds } from "../../handoff/scripts/criteria-list.mjs";

const { readConfig, resolveWorkDir } = await vibeCore("lib/codex-fleet-monitor/scripts/work-dir.mjs");
const { failScript } = await vibeCore("lib/vibe/scripts/provider.mjs");
// The disposition rule lives with the visual QA gate that enforces it (lib/vibe/scripts/required-visual-qa.mjs).
const { dispositionProblems, visualQaSessionSection, readVisualQaFindings } = await vibeCore("lib/vibe/scripts/required-visual-qa.mjs");
const { acceptedCriticFindings } = await vibeCore("lib/vibe/scripts/visual-critic-evidence.mjs");
export { dispositionProblems };

/** Whether the visual critic accepted these exact findings; without that, their marks are only claims. */
function criticAccepted(worktree, head, file) {
  if (!worktree) return false;
  try { return acceptedCriticFindings(worktree, head)?.sha256 === readEvidence(file).fingerprint.sha256; }
  catch { return false; }
}

/** What is missing from each finding, or an empty list when every finding can be acted on. */
export function findingProblems(findings, exists = existsSync) {
  if (!Array.isArray(findings) || findings.length === 0) {
    return ["no findings"];
  }
  return findings.flatMap((finding, index) => {
    const name = finding?.id ?? `finding ${index + 1}`;
    const screenshots = Array.isArray(finding?.screenshots) ? finding.screenshots : [];
    return [
      ...(finding?.summary ? [] : [`${name}: no summary`]),
      ...(finding?.story || finding?.route ? [] : [`${name}: no story id or route`]),
      ...(finding?.viewport ? [] : [`${name}: no viewport`]),
      ...(finding?.selector || screenshots.length > 0 ? [] : [`${name}: no selector or screenshot`]),
      ...(typeof finding?.touchedSurface === "boolean" ? [] : [`${name}: touchedSurface must say true or false`]),
      ...screenshots.filter((file) => !exists(file)).map((file) => `${name}: screenshot ${file} does not exist here`),
    ];
  });
}

/** The prompt text, with each screenshot at `evidenceDir` as the writer sees it. */
export function briefText(head, findings, evidenceDir) {
  const lines = [`QA findings on head ${head ?? "unknown"}. Fix each one on the branch and report the fixing commit per finding.`, ""];
  for (const [index, finding] of findings.entries()) {
    lines.push(`${finding.id ?? `F${index + 1}`}: ${finding.summary}`);
    lines.push(`- ${finding.story ? `Story: ${finding.story}` : `Route: ${finding.route}`}`, `- Viewport: ${finding.viewport}`);
    if (finding.selector) lines.push(`- Selector: ${finding.selector}`);
    for (const file of finding.screenshots ?? []) lines.push(`- Screenshot: ${path.join(evidenceDir, evidenceName(finding, index, file))}`);
    lines.push("");
  }
  return lines.join("\n");
}

function evidenceName(finding, index, file) {
  return `${finding.id ?? `F${index + 1}`}-${path.basename(file)}`;
}

function remoteDir(orchDir) {
  const value = readConfig(resolveWorkDir(orchDir)).REMOTE_STATE_DIR;
  if (!value) {
    throw new Error("--where remote needs REMOTE_STATE_DIR in config.env");
  }
  return path.join(value, ".fleet-orchestrator");
}

async function main(argv) {
  const [orchDir, ...rest] = argv;
  const { values } = parseArgs({ args: rest, options: {
    findings: { type: "string" }, prompt: { type: "string" }, where: { type: "string" }, "require-disposition": { type: "boolean" }, "session-section": { type: "boolean" },
    worktree: { type: "string" }, base: { type: "string" }, ticket: { type: "string" }, member: { type: "string", multiple: true },
  } });
  if (!orchDir || !values.findings || (!values.prompt && !values["require-disposition"] && !values["session-section"])) {
    throw new Error("Usage: finding-brief.mjs <orchDir> --findings <findings.json> (--prompt <prompt .md> [--where local|remote] | --require-disposition [--worktree <session worktree>] | --session-section [--worktree <session worktree> [--base <PR base>]] [--ticket <body> [--member <slug>=<body> ...]])");
  }
  if (values["session-section"]) {
    const git = values.worktree ? (...args) => execFileSync("git", ["-C", values.worktree, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim() : null;
    // Loaded here: the gate check's import chain reaches this module, so a top-level load would never settle.
    const { resolvePrBase, sessionMembers } = values.worktree ? await vibeCore("lib/handoff/scripts/handoff-gate-check.mjs") : {};
    const session = values.worktree ? { base: resolvePrBase(values.worktree, values.base ?? defaultBranchName((...args) => git(values.worktree, args))).oid, decisionTableWorktree: values.worktree } : {};
    const { problems, record } = readVisualQaFindings(values.findings, undefined, git, undefined, { paths: [], renderSection: true, ...session,
      criteria: () => bodyCriteriaIds(values.ticket, values.member ?? [], values.worktree ? sessionMembers(values.worktree) : [], (file) => readFileSync(file, "utf8")) });
    if (problems.length) throw new Error(problems.join("\n"));
    process.stdout.write(`${visualQaSessionSection(record)}\n`);
    return 0;
  }
  const { head, findings } = JSON.parse(readFileSync(values.findings, "utf8"));
  if (values["require-disposition"]) {
    const problems = dispositionProblems(findings, undefined, { reviewed: criticAccepted(values.worktree, head, values.findings) });
    process.stdout.write(`${JSON.stringify({ ok: problems.length === 0, problems })}\n`);
    if (problems.length) policyAdvisory({ code: "FINDINGS_UNVERIFIED", directory: orchDir, found: problems.join('; '),
      suggest: "fill the missing disposition evidence in the findings brief" });
    return 0;
  }
  const problems = findingProblems(findings);
  if (problems.length > 0) {
    process.stdout.write(`${JSON.stringify({ ok: false, problems })}\n`);
    return 1;
  }
  const localEvidence = `${path.resolve(values.prompt)}.evidence`;
  const seen = values.where === "remote" ? path.join(remoteDir(orchDir), `${path.basename(values.prompt)}.evidence`) : localEvidence;
  mkdirSync(localEvidence, { recursive: true });
  for (const [index, finding] of findings.entries()) {
    for (const file of finding.screenshots ?? []) copyFileSync(file, path.join(localEvidence, evidenceName(finding, index, file)));
  }
  writeFileSync(values.prompt, briefText(head, findings, seen));
  process.stdout.write(`${JSON.stringify({ ok: true, prompt: values.prompt, evidence: localEvidence })}\n`);
  return 0;
}

if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => { process.exitCode = failScript(error, 2); });
}
