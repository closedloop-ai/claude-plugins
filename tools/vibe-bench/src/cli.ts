import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compareResults } from "./comparison.ts";
import type { RegressionExplanation } from "./report.ts";
import type { Signal } from "./comparison.ts";
import { collectLocalProbe, runLocalClaude } from "./driver.ts";
import { buildReport } from "./report.ts";
import { requireLatestNightlyBenchmarkBaseline, runPhase2Baseline } from "./phase2-driver.ts";
import type { BaselineArtifact } from "./baseline.ts";
import type { ClaudeBenchmarkResult } from "./result-schema.ts";
import type { BenchmarkShape } from "./result-schema.ts";
import { evalCaseIds, requireCleanT2Snapshot, runLocalEvalComparison, runLocalEvals,
  runT2Evals } from "./eval-driver.ts";
import { CLOUD_NIGHTLY_SCHEDULE, cloudNightlyDate, combineCloudNightlyHalves, readCloudNightlyHalf,
  writeCloudNightlyResult } from "./eval-cloud-nightly.ts";
import { publishNightlyStore, stageNightlyStoreMigration } from "./eval-nightly-store.ts";
import { claudeNightlyRequest, cloudNightlyCommand, cloudNightlyHalfCommand,
  cloudNightlySuite } from "./eval-cloud-coordinator.ts";
import { requireDeveloperMachine } from "./eval-policy.ts";
import { evalCaseCatalog, evalChangedFiles } from "./eval-selection.ts";
import { classifyVibeWorkingTreeScope } from "./vibe-change-scope.ts";
import { comparePublicEvalResults, localRunForCompare,
  validatePublicEvalResult } from "./eval-public-result.ts";
import { queueCompletedNightlyResult, recoverPublicNightlyResults } from "./eval-publication-journal.ts";
import { SystemEvalPublishAdapter } from "./eval-publish.ts";

function readResults(path: string, shape: BenchmarkShape): ClaudeBenchmarkResult[] {
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  const results = Array.isArray(value) ? value as ClaudeBenchmarkResult[]
    : Array.isArray((value as Partial<BaselineArtifact>).runs)
      ? (value as BaselineArtifact).runs.map((run) => run.result)
      : null;
  if (!results) throw new Error("benchmark-results-array-or-batch-required");
  const selected = results.filter((result) => result.identity.shape === shape);
  if (selected.length < 3) throw new Error(`benchmark-shape-sample-missing:${shape}`);
  return selected;
}

/** Select only exact stateful cases for a fixed proof target or the current subject. */
export function upgradeResumeCaseIds(vibeDir: string, targetRef: string,
  requestedCase?: string, currentRef?: string): string[] {
  if (!/^[a-f0-9]{40}$/.test(targetRef)) throw new Error("eval-upgrade-resume-target-invalid");
  const allowed = new Set(["upgrade-resume-changed-definition",
    "upgrade-resume-unchanged-definition"]);
  if (requestedCase !== undefined && !allowed.has(requestedCase)) {
    throw new Error("eval-upgrade-resume-case-invalid");
  }
  const selected = evalCaseCatalog(vibeDir)
    .filter((item) => item.kind === "upgrade-resume" &&
      (targetRef === currentRef || item.transitions?.some((transition) =>
        transition.target.ref === targetRef)) &&
      (requestedCase === undefined || item.id === requestedCase)).map((item) => item.id);
  if (selected.length < 1 || (requestedCase !== undefined && selected[0] !== requestedCase)) {
    throw new Error("eval-upgrade-resume-case-invalid");
  }
  return selected;
}

/** Local-only CLI; a repository root argument lets tests exercise baseline selection in isolation. */
export async function main(args: string[], baselineRepo = fileURLToPath(new URL("../../../", import.meta.url))): Promise<string> {
  const [command, ...rest] = args;
  if (["run-local", "baseline", "eval-local", "eval-t2", "eval-upgrade-resume", "eval-cloud-run",
    "eval-cloud-half"].includes(command ?? "")) {
    requireDeveloperMachine();
  }
  if (command === "collect" && (rest.length >= 3 && rest.length <= 5)) {
    const output = collectLocalProbe(rest[0], rest[1], rest[2], rest[3], rest[4]);
    return `${output.jsonFile}\n${output.markdownFile}`;
  }
  if (command === "run-local" && (rest.length >= 4 && rest.length <= 6)) {
    const output = await runLocalClaude(rest[0], rest[1], rest[2], rest[3], rest[4], rest[5]);
    return `${output.jsonFile}\n${output.markdownFile}`;
  }
  if (command === "compare" && (rest.length === 1 ||
      (rest.length === 3 && rest[1] === "--baseline"))) {
    const root = join(baselineRepo, "evals/results/vibe");
    const requested = rest[2] ?? "latest";
    if (requested !== "latest" && !/^\d+\.\d+\.\d+$/.test(requested)) {
      throw new Error("eval-compare-baseline-invalid");
    }
    const file = requested === "latest" ? join(root, "latest.json") : (() => {
      const versionDir = join(root, requested);
      const dates = readdirSync(versionDir).filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name)).sort();
      if (!dates.length) throw new Error("eval-compare-baseline-missing");
      return join(versionDir, dates.at(-1)!);
    })();
    const baseline = validatePublicEvalResult(JSON.parse(readFileSync(file, "utf8")) as unknown);
    const local = localRunForCompare(JSON.parse(readFileSync(rest[0]!, "utf8")) as unknown, baseline);
    return comparePublicEvalResults(baseline, local);
  }
  if (command === "compare" && (rest.length === 6 || rest.length === 7)) {
    const [baselineFile, candidateFile, baseWordsRaw, candidateWordsRaw, outputDir,
      shapeRaw, explanationFile] = rest;
    if (shapeRaw !== "vibe" && shapeRaw !== "fleet-one-writer") {
      throw new Error("benchmark-shape-invalid");
    }
    const baselineWords = Number(baseWordsRaw);
    const candidateWords = Number(candidateWordsRaw);
    const baseline = readResults(baselineFile, shapeRaw);
    const candidate = readResults(candidateFile, shapeRaw);
    const comparison = compareResults(baseline, candidate,
      { baseline: baselineWords, candidate: candidateWords });
    const explanations = explanationFile
      ? JSON.parse(readFileSync(explanationFile, "utf8")) as Partial<Record<Signal, RegressionExplanation>> : {};
    const report = buildReport(candidate[candidate.length - 1], comparison, explanations);
    const jsonFile = join(outputDir, "phase1-comparison.json");
    const markdownFile = join(outputDir, "phase1-comparison.md");
    writeFileSync(jsonFile, `${JSON.stringify(comparison, null, 2)}\n`, { flag: "wx" });
    writeFileSync(markdownFile, report, { flag: "wx" });
    return `${jsonFile}\n${markdownFile}`;
  }
  if (command === "baseline" && rest.length === 8) {
    requireLatestNightlyBenchmarkBaseline(rest[2], rest[7]);
    const output = await runPhase2Baseline({
      symphonyCheckout: rest[0], claudePluginsRepo: rest[1], expectedPluginSha: rest[2],
      runRoot: rest[3], outputDir: rest[4], claudeExecutable: rest[5], ghExecutable: rest[6],
    });
    return `${output.jsonFile}\n${output.reportFile}`;
  }
  if (command === "eval-local" && rest.length >= 8) {
    const mode = rest[7];
    if (mode !== "full" && mode !== "deterministic") throw new Error("eval-mode-invalid");
    const tail = [...rest.slice(8)];
    let runtime: "claude" | "codex" | "both" = "both";
    let resultFile: string | null = null;
    let baselineRepo: string | undefined;
    let repeats: number | undefined;
    while (tail[0]?.startsWith("--")) {
      const option = tail.shift()!;
      if (option.startsWith("--runtime=")) {
        const value = option.slice("--runtime=".length);
        if (value !== "claude" && value !== "codex" && value !== "both") throw new Error("eval-runtime-invalid");
        runtime = value;
      } else if (option.startsWith("--result-file=")) {
        resultFile = option.slice("--result-file=".length);
        if (!/^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._/-]+\.json$/.test(resultFile)
          || /(?:^|\/)auth\.json$/i.test(resultFile)) throw new Error("eval-result-file-invalid");
      } else if (option.startsWith("--baseline-checkout=")) {
        baselineRepo = option.slice("--baseline-checkout=".length);
        if (!baselineRepo) throw new Error("eval-comparison-baseline-invalid");
      } else if (option.startsWith("--repeats=")) {
        repeats = Number(option.slice("--repeats=".length));
        if (!Number.isSafeInteger(repeats) || repeats < 1) throw new Error("eval-comparison-repeats-invalid");
      } else throw new Error("eval-option-invalid");
    }
    const runtimes = runtime === "both" ? ["claude", "codex"] as const : [runtime] as const;
    if (repeats !== undefined && !baselineRepo) throw new Error("eval-comparison-repeats-require-baseline");
    const options = { repo: rest[0], pluginSha: rest[1], runRoot: rest[2],
      outputDir: rest[3], claudeExecutable: rest[4], codexExecutable: rest[5],
      uvExecutable: rest[6], deterministicOnly: mode === "deterministic",
      runtimes: [...runtimes], selectedCases: tail };
    const output = baselineRepo
      ? { jsonFile: await runLocalEvalComparison(options, baselineRepo, repeats), reportFile: null }
      : await runLocalEvals(options);
    if (resultFile) {
      const destination = resolve(rest[0], resultFile);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, readFileSync(output.jsonFile), { flag: "wx" });
    }
    return [output.jsonFile, output.reportFile].filter(Boolean).join("\n");
  }
  if (command === "eval-scope" && rest.length === 2) {
    return JSON.stringify(classifyVibeWorkingTreeScope(rest[0], rest[1],
      evalChangedFiles(rest[0], rest[1])), null, 2);
  }
  if (command === "eval-cloud-schedule" && rest.length === 0) {
    return JSON.stringify(CLOUD_NIGHTLY_SCHEDULE);
  }
  if (command === "eval-cloud-claude-request" && rest.length >= 5) {
    const [worktree, branch, sha, resultBranch, ...cases] = rest;
    return JSON.stringify(claudeNightlyRequest(realpathSync(worktree), branch, sha, resultBranch, cases));
  }
  if (command === "eval-cloud-codex-command" && rest.length >= 3) {
    const [sha, artifact, ...cases] = rest;
    return cloudNightlyHalfCommand("codex", sha, artifact, cases);
  }
  if (command === "eval-cloud-half" && rest.length >= 4) {
    const [runtime, pluginSha, resultFile, ...selectedCases] = rest;
    if (runtime !== "claude" && runtime !== "codex") throw new Error("eval-runtime-invalid");
    if (!/^[a-f0-9]{40}$/.test(pluginSha) || !/^vibe-nightly-half-[a-z0-9-]+\.json$/.test(resultFile)) {
      throw new Error("eval-cloud-half-input-invalid");
    }
    const repo = realpathSync(process.cwd());
    const scratch = mkdtempSync(join(tmpdir(), "vibe-nightly-half-"));
    const { result } = await runLocalEvals({ repo, pluginSha, runRoot: join(scratch, "run"),
      outputDir: join(scratch, "result"), claudeExecutable: "claude", codexExecutable: "codex",
      uvExecutable: "uv", runtimes: [runtime], selectedCases: selectedCases.join(" ") === "--all"
        ? undefined : selectedCases });
    writeCloudNightlyResult(join(repo, resultFile), result);
    return `VIBE_CLOUD_NIGHTLY_HALF ${runtime} ${result.wallMs}ms ${resultFile}`;
  }
  if (command === "eval-cloud-stage-store" && rest.length === 2) {
    return JSON.stringify(stageNightlyStoreMigration(rest[0], rest[1]));
  }
  if (command === "eval-cloud-publish-store" && rest.length === 2) {
    return publishNightlyStore(rest[0], rest[1]);
  }
  if (command === "eval-cloud-combine" && rest.length === 7) {
    const [repo, pluginSha, createdAt, wallMs, claude, codex, store] = rest;
    const date = cloudNightlyDate(createdAt);
    requireCleanT2Snapshot(repo, pluginSha);
    const selectedCases = evalCaseIds(join(repo, "plugins/vibe"));
    const result = combineCloudNightlyHalves({ pluginSha, createdAt, wallMs: Number(wallMs),
      selectedCases, halves: { claude: readCloudNightlyHalf(claude), codex: readCloudNightlyHalf(codex) } });
    const file = join(store, `eval-cloud-${date}-${pluginSha.slice(0, 12)}.json`);
    return `${writeCloudNightlyResult(file, result)}\n${file}`;
  }
  if (command === "eval-cloud-run" && rest.length === 9) {
    const [repo, pluginSha, runRoot, outputDir, scheduledAt, claudeDispatch, codexDispatch,
      claudeExecutable, ghExecutable] = rest;
    const runSuite = cloudNightlySuite(scheduledAt, {
      claude: cloudNightlyCommand(claudeDispatch), codex: cloudNightlyCommand(codexDispatch),
    });
    const output = await runT2Evals({ repo, pluginSha, runRoot, outputDir, claudeExecutable,
      codexExecutable: "codex", uvExecutable: "uv", ghExecutable }, undefined, undefined, undefined, runSuite);
    return nightlyOutput(output);
  }
  if (command === "eval-publish" && rest.length === 7) {
    const [repo, runRootParent, outputDir, resultPath, runAt, uv, gh] = rest;
    if (resultPath !== "RECOVER") queueCompletedNightlyResult(outputDir, resultPath, runAt);
    const outcomes = await recoverPublicNightlyResults({ repo, runRootParent, outputDir },
      new SystemEvalPublishAdapter(gh, uv));
    return outcomes.length ? outcomes.join("\n") : "VIBE_NIGHTLY_PUBLISH_NONE";
  }
  if (command === "eval-t2" && rest.length === 8) {
    const output = await runT2Evals({ repo: rest[0], pluginSha: rest[1], runRoot: rest[2],
      outputDir: rest[3], claudeExecutable: rest[4], codexExecutable: rest[5],
      uvExecutable: rest[6], ghExecutable: rest[7] });
    return nightlyOutput(output);
  }
  if (command === "eval-upgrade-resume" && (rest.length >= 7 && rest.length <= 9)) {
    const vibeDir = join(rest[0], "plugins/vibe");
    const selectedCases = upgradeResumeCaseIds(vibeDir, rest[6], rest[8], rest[1]);
    const runtime = rest[7] ?? "both";
    if (!["claude", "codex", "both"].includes(runtime)) throw new Error("eval-upgrade-resume-runtime-invalid");
    const runtimes = runtime === "both" ? ["claude", "codex"] as const
      : runtime === "claude" ? ["claude"] as const : ["codex"] as const;
    const output = await runLocalEvals({ repo: rest[0], pluginSha: rest[1], runRoot: rest[2],
      outputDir: rest[3], claudeExecutable: rest[4], codexExecutable: rest[5],
      uvExecutable: "uv", snapshotMode: "worktree", selectedCases,
      statefulTargetRef: rest[6] === rest[1] ? undefined : rest[6], runtimes: [...runtimes] });
    return `${output.jsonFile}\n${output.reportFile}`;
  }
  throw new Error("usage: cli.ts collect <phase0-result> <plugin-dir> <claude> [otel-jsonl] [transcript-manifest] | run-local <symphony-checkout> <sandbox> <plugin-dir> <claude> [otel-jsonl] [transcript-manifest] | compare <local-eval-run> [--baseline latest|<version>] | compare <baseline-results-or-batch-json> <candidate-results-or-batch-json> <base-words> <candidate-words> <output-dir> <vibe-or-fleet-one-writer> [explanations-json] | baseline <symphony-checkout> <claude-plugins-repo> <pinned-plugin-sha> <empty-run-root> <output-dir> <claude> <gh> <nightly-results-store> | eval-scope <claude-plugins-repo> <base-ref> | eval-local <claude-plugins-repo> <full-branch-sha> <empty-run-root> <output-dir> <claude> <codex> <uv> <full-or-deterministic> [--runtime=claude|codex|both] [--result-file=<repo-relative.json>] [--baseline-checkout=<clean-checkout>] [--repeats=N] [case ...] | eval-t2 <clean-main-repo> <sha> <empty-run-root> <results-store> <claude> <codex> <uv> <gh> | eval-upgrade-resume <claude-plugins-checkout> <worktree-head-sha> <empty-run-root> <output-dir> <claude> <codex> <target-ref> [claude|codex|both] [upgrade-resume-changed-definition|upgrade-resume-unchanged-definition]" +
    " | eval-cloud-schedule | eval-cloud-stage-store <legacy-export> <results-checkout>" +
    " | eval-cloud-publish-store <results-checkout> <results-branch>" +
    " | eval-cloud-combine <clean-main-checkout> <sha> <scheduled-at-utc> <wall-ms> <claude-result> <codex-result> <results-checkout>" +
    " | eval-cloud-run <clean-main-checkout> <sha> <run-root> <results-checkout> <scheduled-at-utc> <claude-dispatch> <codex-dispatch> <claude> <gh>" +
    " | eval-cloud-half <claude|codex> <sha> <vibe-nightly-half-name.json> <case> [case ...]" +
    " | eval-cloud-claude-request <tooling-checkout> <branch> <sha> <result-branch> <case> [case ...]" +
    " | eval-cloud-codex-command <sha> <vibe-nightly-half-name.json> <case> [case ...]");
}

function nightlyOutput(output: Awaited<ReturnType<typeof runT2Evals>>): string {
  if (output.skipped) return `SKIPPED ${output.jsonFile}`;
  return output.lineageReset
    ? `NEW_LINEAGE ${output.lineageReason}\n${output.jsonFile}` : output.jsonFile;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(
    (output) => process.stdout.write(`${output}\n`),
    (error) => {
      const reason = process.argv[2] === "eval-publish"
        ? ((error instanceof Error && /^eval-publish-[a-z0-9-]+$/.test(error.message))
          ? error.message : "eval-publish-input-invalid") : String(error);
      process.stderr.write(`${reason}\n`);
      process.exitCode = 1;
    },
  );
}
