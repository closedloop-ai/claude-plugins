// Render the validated targeted-test artifact as the PR comment reviewers see.

import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { prEvidenceValidationProblems, unrunEvidence } from "./pr-facts.mjs";
import { leftByRuling, targetedTestsRuling } from "./targeted-tests-ruling.mjs";
import { laneReportLabel } from "./ci-job-shape.mjs";
import { commitLaneList } from "../../vibe/scripts/pre-pr-lanes.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const { withStableSource } = await vibeCore("lib/vibe/scripts/tested-head.mjs");

function tableCell(value) {
  return String(value).replace(/\|/g, "\\|").replace(/\r\n?|\n/g, "<br>");
}

/** Render a reviewable comment from valid pre-PR evidence. A lane or test with no passing run is named, never hidden or refused. */
export function renderEvidenceComment(evidence, worktree, options = {}) {
  return worktree ? withStableSource(worktree, current => ({ comment: renderValidatedComment(evidence, worktree, options, current.head) })).comment
    : renderValidatedComment(evidence, worktree, options, null);
}

function renderValidatedComment(evidence, worktree, options, publishedHead) {
  const commit = evidence?.targetedInventory?.commit;
  const { names: unrun, other: problems } = unrunEvidence(prEvidenceValidationProblems(evidence, commit, { ...options, worktree }));
  if (problems.length) throw new Error(`pre-PR evidence is incomplete:\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
  const capability = evidence.e2eCapability;
  const probe = capability.container;
  const lines = [
    "## Targeted pre-PR evidence",
    "",
    `Published HEAD: ${publishedHead ? `\`${publishedHead}\`` : "unverified (no worktree)"}`,
    `Tested inventory commit: \`${commit}\``,
    `Inventory: read-only worker using \`${laneReportLabel(evidence.targetedInventory.laneReport)}\``,
    `E2E tier: ${capability.selectedTier ?? "none"}`,
    `Capability probe: \`${probe.command}\` (Docker present ${probe.dockerPresent}, reachable ${probe.dockerReachable}, memory ${probe.memoryGiB}/${probe.minimumMemoryGiB} GiB, disk ${probe.diskGiB}/${probe.minimumDiskGiB} GiB)`,
    "",
    "| Kind | File and cases | Command | Result |",
    "| --- | --- | --- | --- |",
  ];
  for (const entry of evidence.targetedInventory.entries) {
    const run = (evidence.testRuns ?? []).find((candidate) => candidate.path === entry.path && candidate.command === entry.command && candidate.status === "passed");
    const result = run ? `passed at \`${run.commit}\`` : unrun.has(entry.path) ? "no passing run" : "not run locally, covered by CI";
    lines.push(`| ${entry.kind} | \`${entry.path}\`: ${entry.cases.join(", ")} | \`${entry.command}\` | ${result} |`);
  }
  if (evidence.targetedInventory.laneReport.matches.length) {
    lines.push("", `Matching post-merge lanes: ${evidence.targetedInventory.laneReport.matches.map((lane) => `${lane.name}: \`${lane.command}\``).join("; ")}.`);
  }
  if ((evidence.testIntegrityProofs ?? []).length) {
    lines.push("", "## Test integrity mutations", "", "| Class | Test | Intentional regression | Observed result |", "| --- | --- | --- | --- |");
    for (const proof of evidence.testIntegrityProofs) {
      const failure = proof.class === "absence"
        ? `${proof.mutationRun.assertionFailure} (exit ${proof.mutationRun.exitCode})`
        : proof.observedFailure;
      lines.push(`| ${tableCell(proof.class)} | \`${tableCell(proof.path)}\`: ${tableCell(proof.case)} | ${tableCell(proof.mutation)} | ${tableCell(failure)}; passed after restore with \`${tableCell(proof.command)}\` at \`${tableCell(proof.commit)}\` |`);
    }
  }
  if (unrun.size) lines.push("", `No passing run, and no ruling leaves them out: ${[...unrun].map((name) => `\`${name}\``).join(", ")}.`);
  const ruling = targetedTestsRuling(evidence, options).id;
  const ruled = [...(evidence.testRuns ?? []), ...(evidence.runs ?? [])].filter((run) => leftByRuling(run, ruling));
  if (ruled.length) {
    lines.push("", `Not run under targeted-tests ruling ${ruling} (${evidence.targetedTestsRuling.source}): ${ruled.map((run) => `\`${run.path ?? run.lane}\``).join(", ")}.`);
  }
  const leftProofs = ruled.filter(run => run.proof === "left-to-ci" && (capability.unavailableSpecs ?? []).includes(run.path));
  if (leftProofs.length) {
    lines.push("", `Desktop mutation proof left to CI under ${ruling}. ${leftProofs.map(run => `\`${tableCell(run.path)}\``).join(", ")}.`);
  }
  if ((capability.unavailableSpecs ?? []).length) lines.push("", `Left for CI: ${capability.unavailableSpecs.map((spec) => `\`${spec}\``).join(", ")} via ${(capability.ciCoverage ?? []).join(", ")}.`);
  if ((capability.notRunLocally ?? []).length) lines.push("", `Host-incompatible visual baselines left for CI: ${capability.notRunLocally.map((spec) => `\`${spec}\``).join(", ")}.`);
  if (worktree) lines.push("", commitLaneList(worktree, { matches: evidence.targetedInventory.laneReport.matches, runs: [...(evidence.runs ?? []), ...(evidence.testRuns ?? [])] }).trimEnd());
  return `${lines.join("\n")}\n`;
}

if (isEntryPoint(import.meta.url)) {
  const { values } = parseArgs({ options: { evidence: { type: "string" }, output: { type: "string" }, worktree: { type: "string" },
    ticket: { type: "string" }, rulings: { type: "string" } } });
  if (!values.evidence || !values.output) throw new Error("--evidence and --output are required (--ticket or --rulings when the evidence cites a targeted-tests ruling)");
  writeFileSync(values.output, renderEvidenceComment(JSON.parse(readFileSync(values.evidence, "utf8")), values.worktree, {
    ticketText: values.ticket ? readFileSync(values.ticket, "utf8") : undefined,
    rulingsText: values.rulings ? readFileSync(values.rulings, "utf8") : undefined,
  }));
}
