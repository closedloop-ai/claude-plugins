import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { brotliCompressSync } from "node:zlib";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pluginInstall, pluginMarketplace } from "../../../shared/plugin-roots.mjs";
import { DIAGNOSTIC_LABEL, FAILURES_LABEL, LANE_FAILURES_LABEL, PUBLICATION_MARKER, inlineOutcomeLimit, outcomeArtifact, requireOutcomeCapacity } from "./cloud-outcome-artifact.mjs";
import { cloudHostCommands, cloudHostSteps, HOST_MODULE, hostToolUnavailable, supportsHostBatches, supportsInterruptedOutput, TOOL_REPO, validTool } from "./cloud-validation-environment.mjs";
import { cloudRecipe, e2eRecipe, toolingRoot } from "./cloud-validation-recipes.mjs";
import { e2eIdentityKeys } from "./cloud-e2e-identity.mjs";
import { hostLaneBatches } from "./cloud-host-lifecycle.mjs";
import { redactSecrets } from "./cloud-redaction.mjs";
import { isClaudeEvalCommand } from "./cloud-session-eval.mjs";
import { cloudToolModules, pinnedToolSetup } from "./cloud-tool-modules.mjs";
import { MUTATION_STREAM } from "./cloud-mutation-proof.mjs";
import { streamMarkers } from "./cloud-private-streams.mjs";

const SHA = /^[a-f0-9]{40}$/;
const installedSource = name => readFileSync(new URL(name, import.meta.url), "utf8");
// The resident probe runs as a separate executable and is staged only for Codex capability requests.
const hostModules = (request, lanes, read = installedSource) => cloudToolModules(
  request.provider === "codex" && lanes.some(lane => lane.capabilityProbe)
    ? [HOST_MODULE, "cloud-resident-probe.mjs"] : [HOST_MODULE], read);

export const REPORTER_MODULE = "cloud-outcome-writer.mjs";

/** Resolve reporter files only for validation. Some callers load this module without installing the reporter. */
export function reporterFiles() {
  return [...cloudToolModules([REPORTER_MODULE], installedSource).keys()];
}

/** The same typed outcome identity is used by the portable and checked-in reporter routes. */
export function outcomeSpec(request,lanes,key,managedHost) {
  const keys = managedHost ? [] : e2eIdentityKeys(e2eRecipe);
  const entries = lanes.flatMap((lane, index) => lane.cloudE2E && !lane.containerPnpm && keys.length ? [[index, keys]] : []);
  return {
    key,
    commit: request.commit,
    repository: request.repository,
    names: lanes.map((l) => l.name),
    combined: managedHost ? [] : lanes.flatMap((lane,index)=>lane.containerPnpm?[index]:[]),
    probe: lanes.findIndex((l) => l.capabilityProbe),
    frozen: lanes.flatMap((l, i) => (l.cloudFrozen ? [i] : [])),
    artifact:outcomeArtifact(request) ? request.resultArtifact : null,
    ...(request.provider === "codex" ? { provider: request.provider, tree: request.tree } : {}),
    ...(request.lanes?.some(lane => lane?.mutationProof !== undefined)
      ? { streamMarkers: streamMarkers([...(request.streamMarkers ?? []), MUTATION_STREAM]) }
      : request.streamMarkers?.length ? { streamMarkers: request.streamMarkers } : {}),
    ...(entries.length ? { identity: Object.fromEntries(entries) } : {}),
  };
}

/**
 * What the managed host runner needs to run the same shipped reporter itself after its lanes: only plain fields the
 * plan's commit and lanes do not already carry, since the cloud agent copies the plan by hand.
 */
export function hostReporter(request, lanes, key) {
  const { key: outcomeKey, repository, probe, frozen, artifact, streamMarkers } = outcomeSpec(request, lanes, key, true);
  return { files: reporterFiles(), key: outcomeKey, repository, probe, frozen, artifact, ...(streamMarkers ? { streamMarkers } : {}) };
}

/**
 * The tooling commit that holds the installed reporter: the request's pinned runtime tool, else the commit Claude Code
 * recorded when it installed this plugin's name and version (a Codex install of the same version has the same files).
 * Null when neither exists; the in-cloud hash check refuses a commit whose reporter bytes differ.
 */
function reporterCommit(request, home) {
  if (validTool(request.runtimeTool)) return request.runtimeTool.commit;
  return commitUnderTest(request) ?? recordedCommit(home);
}

function recordedCommit(home = os.homedir()) {
  let self;
  try { self = pluginInstall(import.meta.url); } catch { return null; }
  let registry;
  try { registry = JSON.parse(readFileSync(path.join(home, ".claude", "plugins", "installed_plugins.json"), "utf8")); } catch { return null; }
  const records = registry?.plugins?.[`${self.name}@${pluginMarketplace(self)}`];
  const record = Array.isArray(records) ? records.find((entry) => entry?.version === self.version && SHA.test(entry?.gitCommitSha ?? "")) : null;
  return record?.gitCommitSha ?? null;
}

/** Candidate fetches for portable plans. Callers can verify the exact bytes and choose the embedded copy on skew. */
export function portableToolSources(request, lanes, { home, legacyHost = false } = {}) {
  const files = [...hostModules(request, lanes).keys()];
  const commit = request.runtimeTool?.commit ?? commitUnderTest(request, files) ?? recordedCommit(home);
  const host = request.runtimeTool ?? (commit && { commit, ref: commit });
  const reporter = reporterCommit(legacyHost ? { ...request, runtimeTool: undefined } : request, home);
  return { host, reporter: { files: reporterFiles(), commit: reporter } };
}

const sourceHash = sources => createHash("sha256").update([...sources].join("")).digest("hex");

/** Bind the planned files and batch protocol to the same revision the portable runner will fetch. */
export function verifyPortableHost(request, lanes, candidate, inspect) {
  const requested = lanes.filter(lane => !lane.prerequisite).length;
  const pinned = request.runtimeTool !== undefined;
  if (pinned && !validTool(candidate)) hostToolUnavailable(candidate, "a full commit and a refs/heads/ or refs/tags/ ref are required");
  if (candidate) {
    try {
      const verified = inspect(candidate, read => {
        const source = name => read(`${toolingRoot}/lib/vibe/scripts/${name}`);
        const runner = source(HOST_MODULE);
        if (lanes.some(lane => lane.docker === true) && !/^export const HOST_DOCKER_BOOTSTRAP_PROTOCOL = 1;$/m.test(runner)) {
          throw new Error('the host cannot apply the validate lane "docker" field');
        }
        if (lanes.some(lane => lane.proofBase !== undefined) && !/^export const HOST_PROOF_BASE_PROTOCOL = 1;$/m.test(runner)) {
          throw new Error("the host cannot stage proof bases in the lane checkout");
        }
        if (lanes.some(lane => isClaudeEvalCommand(lane.command)) && !/^export const HOST_SESSION_EVAL_PROTOCOL = 1;$/m.test(runner)) {
          throw new Error("the host cannot run the Claude eval as the session's signed-in user");
        }
        const batch = supportsHostBatches(runner);
        // A split request verifies its own single-lane files before launching.
        if (pinned && requested > 1 && !batch) return { ...candidate, batch, ...commaSupport(runner) };
        const sources = hostModules(request, lanes, name => name === HOST_MODULE ? runner : source(name));
        if (!pinned && ![...sources].every(([name, bytes]) => bytes === installedSource(name))) return null;
        return { ...candidate, batch, ...commaSupport(runner), recoverInterrupted: supportsInterruptedOutput(runner), planFile: /^const HOST_PLAN_FILE = /m.test(runner), files: [...sources.keys()], sha256: sourceHash(sources.values()) };
      });
      if (verified) return verified;
    } catch (error) {
      if (pinned) hostToolUnavailable(candidate, `the portable host files could not be read (${redactSecrets(error.message).slice(0, 220)})`);
    }
  }
  const sources = hostModules(request, lanes);
  const runner = sources.get(HOST_MODULE);
  return { commit: null, batch: supportsHostBatches(runner), ...commaSupport(runner), recoverInterrupted: supportsInterruptedOutput(runner),
    files: [...sources.keys()], sha256: sourceHash(sources.values()) };
}

const commaSupport = runner => /^export const HOST_COMMA_ARGV_PROTOCOL = 1;$/m.test(runner) ? {} : { refusesCommas: true };

/** Validating the tooling repository itself: its commit under test serves when it holds exactly these reporter bytes. */
function commitUnderTest(request, files = reporterFiles()) {
  const commit = request.commit;
  if (`https://github.com/${request.repository}.git` !== TOOL_REPO || !SHA.test(commit ?? "") || typeof request.worktree !== "string") return null;
  const same = files.every((name) => {
    const shown = spawnSync("git", ["-C", request.worktree, "show", `${commit}:${toolingRoot}/lib/vibe/scripts/${name}`], { timeout: 30_000 });
    return shown.status === 0 && Buffer.compare(shown.stdout, readFileSync(new URL(name, import.meta.url))) === 0;
  });
  return same ? commit : null;
}

/**
 * The reporter comes from its tooling commit by a short fetch the agent copies exactly, checked against the installed
 * bytes. The inline payload (about 20 KB of base64) was one Sonnet could not copy, so a Desktop run whose five lanes
 * all exited 0 returned no result (session cse_01H58iagT4c64SNRaKLqBbgw).
 */
function fetchedReporter(spec, commit, ref = commit) {
  const root = toolingRoot + "/lib/vibe/scripts";
  const modules = reporterFiles();
  const sha = createHash("sha256").update(Buffer.concat(modules.map((name) => readFileSync(new URL(name, import.meta.url))))).digest("hex");
  const dir = ".git/vibe-outcomes-" + commit.slice(0, 16);
  const install = pinnedToolSetup({ dir, commit, ref, sha256: sha, remote: TOOL_REPO, root, files: modules });
  const packed = Buffer.from(JSON.stringify(spec)).toString("base64url");
  return { install, reporter: "node " + dir + "/cloud-outcome-writer.mjs " + packed + ' "$d"' };
}

function portableReporter(spec) {
  const { install, dir } = packedTools(reporterFiles(), "vibe-outcomes");
  const packed = Buffer.from(JSON.stringify(spec)).toString("base64url");
  return {install,reporter:"node "+dir+"/cloud-outcome-writer.mjs "+packed+' "$d"'};
}

function packedTools(files, prefix, root = ".git") {
  const sources = Object.fromEntries(
    files.map((name) => [name, readFileSync(new URL(name, import.meta.url), "utf8")]),
  );
  const encoded = brotliCompressSync(Buffer.from(JSON.stringify(sources))).toString("base64url");
  const sha = createHash("sha256").update(encoded).digest("hex"),
    dir = root + "/" + prefix + "-" + sha.slice(0, 16);
  const install =
    'const fs=require("node:fs"),h=require("node:crypto");const [dir,sha,data]=process.argv.slice(1);if(h.createHash("sha256").update(data).digest("hex")!==sha)process.exit(1);fs.mkdirSync(dir,{recursive:true,mode:448});for(const [name,body] of Object.entries(JSON.parse(require("node:zlib").brotliDecompressSync(Buffer.from(data,"base64url"))))){fs.writeFileSync(dir+"/"+name,body,{mode:384})}';
  return {install:"node -e '"+install+"' "+dir+" "+sha+" "+encoded,dir};
}

/** Emit one probe program for the assigned Codex checkout; later scratch stays in the clone's Git directory. */
export function codexCheckoutScratchCommand() {
  const probe = String(selectCodexCheckoutScratch).replace(/\n\s*/g, " ");
  const code = `try { process.stdout.write((${probe})(require)); } catch (error) { console.error(error.message); process.exitCode = 78; }`;
  return `scratch=$(node -e '${code.replaceAll("'", "'\"'\"'")}') || exit 78`;
}

/** Allocate only after a write/delete probe and a free-space check. This function also runs inline in Codex. */
export function selectCodexCheckoutScratch(load, cwd = process.cwd(), env = process.env) {
  const fs = load("node:fs");
  const path = load("node:path");
  const { execFileSync, spawnSync } = load("node:child_process");
  const git = (...args) => execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
  });
  const worktree = fs.realpathSync(cwd);
  const gitDir = fs.realpathSync(git("rev-parse", "--absolute-git-dir").trim());
  const prefix = "vibe-validation-checkout-";
  const excluded = path.join(worktree, "node_modules");
  const objectBytes = [...git("count-objects", "-v").matchAll(/^size(?:-pack)?: (\d+)$/gm)]
    .reduce((bytes, match) => bytes + BigInt(match[1]) * 1024n, 0n);
  const checkoutBytes = git("ls-tree", "-rlz", "HEAD").split("\0").reduce((bytes, line) => {
    const size = /^\d+ blob [a-f0-9]+\s+(\d+)\t/.exec(line)?.[1];
    return size ? bytes + BigInt(size) : bytes;
  }, 0n);
  const needed = objectBytes + checkoutBytes + 16n * 1024n * 1024n;
  const candidates = [
    [".git", gitDir], ["HOME", env.HOME], ["TMPDIR", env.TMPDIR],
    ["/tmp", "/tmp"], ["/var/tmp", "/var/tmp"], ["/dev/shm", "/dev/shm"],
    ["workspace parent", path.dirname(worktree)], ["ignored checkout folder", excluded],
  ];
  const under = (file, root) => file === root || file.startsWith(root + path.sep);
  const ignored = directory => {
    const candidate = path.relative(worktree, path.join(directory, prefix + "probe"));
    const result = spawnSync("git", ["-C", cwd, "check-ignore", "-q", "--", candidate], { encoding: "utf8" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr.trim() || "Git does not ignore the scratch path");
  };
  const failures = [];
  for (const [label, directory] of candidates) {
    let createdRoot = false;
    try {
      if (!directory) throw new Error("not set");
      if (!path.isAbsolute(directory)) throw new Error("path is not absolute");
      if (label === "ignored checkout folder" && !fs.existsSync(directory)) {
        ignored(directory);
        fs.mkdirSync(directory, { mode: 0o700 });
        createdRoot = true;
      }
      const root = fs.realpathSync(directory);
      if (label === "ignored checkout folder" && root !== excluded) throw new Error("ignored checkout folder resolves through a symlink");
      if (under(root, worktree) && !under(root, gitDir)) {
        if (!under(root, excluded)) throw new Error("path is inside the assigned checkout's test search tree");
        ignored(root);
      }
      const target = path.join(root, prefix);
      const probe = fs.mkdtempSync(target);
      const sample = path.join(probe, "write-probe");
      let problem;
      try {
        fs.writeFileSync(sample, "vibe", { flag: "wx", mode: 0o600 });
      } catch (error) { problem = error; }
      try {
        if (fs.existsSync(sample)) fs.unlinkSync(sample);
        fs.rmdirSync(probe);
      } catch (error) { problem ??= error; }
      if (problem) throw problem;
      const capacity = fs.statfsSync(root, { bigint: true });
      const available = capacity.bavail * capacity.bsize;
      if (available < needed) throw new Error(`ENOSPC: ${available} bytes available, ${needed} required`);
      return fs.mkdtempSync(target);
    } catch (error) {
      failures.push({ label, path: directory ?? null, error: error.message });
      if (createdRoot) {
        try { fs.rmdirSync(directory); } catch { /* Preserve the attempted path's exact error. */ }
      }
    }
  }
  throw new Error(`CLOUD_HOST_SETUP_UNAVAILABLE: no writable scratch folder: ${JSON.stringify(failures)}`);
}

/** Create subsequent scratch space only in the selected clone's private Git directory. */
export function codexScratchCommand(variable, prefix) {
  const template = `${prefix}-XXXXXX`;
  return `gitdir=$(git rev-parse --absolute-git-dir) && ${variable}=$(mktemp -d "$gitdir/${template}") || { printf 'CLOUD_HOST_SETUP_UNAVAILABLE: cannot create %s/${template}\\n' "$gitdir" >&2; exit 78; }`;
}

function portableHostPlan(request, lanes, install, legacyPath, { key, laneSeconds, host } = {}) {
  const batches = hostLaneBatches(lanes, laneSeconds);
  const recoverInterrupted = host?.recoverInterrupted ?? !host?.commit;
  const batched = batches.length > 1 || batches[0]?.length > 1 ||
    (batches.length > 0 && recoverInterrupted);
  const files = host?.files ?? [...hostModules(request, lanes).keys()];
  const commit = host?.commit;
  const root = toolingRoot + "/lib/vibe/scripts";
  const codex = request.provider === "codex";
  const scratch = codex ? ".git" : "/tmp";
  const dir = scratch + "/vibe-validation-host-" + (key ?? request.commit).slice(0, 16);
  const plan = { commit: request.commit, lanes: lanes.map(({ name, command, prerequisite, databaseSetup, ciRuntime, capabilityProbe, docker, proofBase }) =>
    ({ name, command, prerequisite, databaseSetup, proofBase, ...(docker === true ? { docker: true } : {}), ...(codex ? { ciRuntime, capabilityProbe } : {}) })),
    install: codex && lanes.every(lane => lane.capabilityProbe) ? null : install, legacyPath,
    ...(codex ? { provider: request.provider, tree: request.tree } : {}),
    ...(batched ? { batches, batchKey: key } : {}) };
  const tooling = commit
    ? { dir, install: pinnedToolSetup({ dir, commit, ref: host.ref, sha256: host.sha256, remote: TOOL_REPO, root, files }) }
    : packedTools(files, "vibe-validation-host", scratch);
  return { target: tooling.dir + "/" + files[0], plan, prepare: [tooling.install], options: { hostSha: commit, planFile: host?.planFile } };
}

/** Render the shared runner for existing staged validation routes. */
export function portableHostInstruction(request, lanes, install, legacyPath, options) {
  const { target, plan, prepare, options: rendering } = portableHostPlan(request, lanes, install, legacyPath, options);
  return cloudHostCommands(target, plan, prepare, rendering);
}

export const CODEX_HOST_STARTED = "VIBE_CODEX_HOST_STARTED";

/** Run the staged runner and reporter in one foreground shell. Only the reporter writes the final result. */
export function codexHostBrief(request, lanes, install, { key, laneSeconds, host }) {
  const { target, plan, prepare, options } = portableHostPlan(request, lanes, install, undefined, { key, laneSeconds, host });
  const { setup, lanes: phases } = cloudHostSteps(target, plan, options.planFile);
  const spec = outcomeSpec(request, lanes, key, false);
  const commit = reporterCommit(request);
  const reporter = commit ? fetchedReporter(spec, commit, request.runtimeTool?.ref) : portableReporter(spec);
  const origin = `https://github.com/${request.repository}.git`;
  const checkout = request.repository.split("/").at(-1);
  return [
    `Use the cloud shell to execute the command below once, in the foreground. This validation authorizes the GitHub fetches, dependency installation and writes to a private scratch checkout for testing ${request.repository}.`,
    "```bash",
    "set -eu",
    "export NODE_USE_ENV_PROXY=1",
    `trap 'status=$?; if [ "$status" -ne 0 ]; then printf "${CODEX_HOST_STARTED} ${key} (exit %s)\\n" "$status" >&2; fi' EXIT`,
    `if ! git rev-parse --show-toplevel >/dev/null 2>&1; then cd '/workspace/${checkout}'; fi`,
    codexCheckoutScratchCommand(),
    'git clone --quiet --no-hardlinks --no-checkout . "$scratch/checkout"',
    'cd "$scratch/checkout"',
    `git remote set-url origin '${origin}'`,
    `git fetch origin refs/heads/${request.branch}`,
    `git checkout --detach ${request.commit}`,
    `test "$(git rev-parse HEAD)" = ${request.commit}`,
    `test "$(git rev-parse HEAD^{tree})" = ${request.tree}`,
    ...prepare,
    reporter.install,
    ...setup,
    ...phases,
    `d=$(node -e 'const line=require("node:fs").readFileSync(process.argv[1],"utf8").split("\\n").find(row=>row.startsWith("CLOUD_HOST_LANES "));process.stdout.write(JSON.parse(line.slice("CLOUD_HOST_LANES ".length)).directory)' ${target}.out)`,
    reporter.reporter,
    "```",
    "Wait for the command to exit. Return only the report, including VIBE_OUTCOMES_SHA256, verbatim. On setup failure return the exact error and the host-start line.",
  ].join("\n");
}

/** Capability probe and Chromium preflight failures reach the run log as the last line. */
const copyFinalFailures = (label) => `When the reporter's output has a ${label} line after its first line, copy that line exactly as the last line of your final message, directly after the complete result line. It counts toward the 1,800 characters.`;

/** What to do when the Bash tool stops waiting for a long lane or command, for every brief that runs one. */
const keepWaiting = (noun) =>
  "The Bash tool stops waiting after 10 minutes and moves a longer command to the background itself: when it does that " +
  `to a ${noun}, keep waiting in this turn with a foreground \`until\` loop that checks whether the ${noun} has exited and ` +
  "ends within one Bash call, repeated until it has, then take the exit code from that task's completion notification; " +
  `never start the ${noun} again.`;

/**
 * A Desktop session whose command moved to the background ended its turn after saying it would report later, and
 * published nothing (cse_01H58iagUF3rSYWsg2fPG9zr).
 */
const DESKTOP_WAIT = "Never end your turn before the last command has exited and printed its result line. " + keepWaiting("command");

/** Install the shipped reporter into Git's private state, including application checkouts without Vibe source. */
export function outcomeInstruction(request, lanes, key, managedHost, compact = null, portable = false, verifiedCommit, desktop = false) {
  const artifact = outcomeArtifact(request) ? request.resultArtifact : null;
  requireOutcomeCapacity(lanes, artifact, [], inlineOutcomeLimit(request));
  const failures = request.provider === "codex" ? [
    "Copy every reporter output line, including VIBE_OUTCOMES_SHA256 and any diagnostic lines, verbatim into your final answer. If the reporter cannot return a record, give the exact failure instead.",
  ] : [
    `Copy the reporter's complete result line, including any ${DIAGNOSTIC_LABEL} or ${PUBLICATION_MARKER} suffix. This line is required in your final message and counts toward the 1,800 characters.`,
    "Copy any complete VIBE_TEST_FAILURES line after the result in your final message. It carries the failed test names, assertions and counts.",
  ];
  // The managed host's failed Chromium preflight reaches the lane result the same way (session cse_0197q288AogeAdHPSVDTnXAd had empty tails).
  if (request.provider !== "codex") {
    if (lanes.some((lane) => lane.capabilityProbe)) failures.push(copyFinalFailures(FAILURES_LABEL));
    else if ((managedHost || portable) && !compact) failures.push(copyFinalFailures(LANE_FAILURES_LABEL));
  }
  if (managedHost && !compact) return [
    'The machine record replaces the archival VIBE_VALIDATION_RESULT carrier. Keep the private lane JSON fields "tail" and "diagnosis" with bounded redacted output for failures. The reporter alone selects and redacts diagnostic excerpts for the outcome.',
    artifact
      ? `The managed runner runs the shipped reporter itself after its lanes. It pushes and verifies the authorized result branch. Read the verified result pointer or the ${PUBLICATION_MARKER} refusal or fallback from its output before you finish. Do not run a reporter yourself.`
      : "The managed runner runs the shipped reporter itself after its lanes, and its first output line is the bounded machine record. Do not run a reporter yourself; keep that line in the run log by reading the runner's output.",
    ...failures,
  ].join("\n\n");
  const spec = () => outcomeSpec(request,lanes,key,managedHost);
  const commit = compact ? null : verifiedCommit === undefined ? reporterCommit(request) : verifiedCommit;
  const reporter=compact ?? (commit ? fetchedReporter(spec(), commit) : portableReporter(spec()));
  if (desktop) {
    const plan = Buffer.from(JSON.stringify(lanes.map(({ name, command, cloudE2E, prerequisite, desktopMutation, desktopMutationSetup, desktopMutationBudget, desktopSeconds }) =>
      ({ name, command: cloudE2E ?? command, prerequisite, desktopMutation, desktopMutationSetup, desktopMutationBudget, desktopSeconds,
        ...(cloudE2E && !desktopMutation && cloudRecipe.desktopPlaywrightConfig ? { playwrightConfig: cloudRecipe.desktopPlaywrightConfig } : {}),
        ...(cloudE2E && cloudRecipe.desktopPlaywrightReport ? { playwrightReport: cloudRecipe.desktopPlaywrightReport } : {}) })))).toString("base64url");
    const run = reporter.reporter.replace(/ "\$d"$/, ` --desktop ${plan}`);
    const split = lanes.some(lane => lane.desktopMutationBudget?.length === 2);
    return [
      ...(split ? [
        "Install the verified reporter. Run the mutant and restored commands in separate Bash tool calls, each with a 600000 ms foreground timeout. Wait for the mutant call to finish before running the restored call. The second call publishes the verified combined result. " + DESKTOP_WAIT,
        reporter.install,
        run + " mutant",
        run + " restored",
      ] : [
        "Install the verified reporter, then run the second command once with a 600000 ms foreground timeout. It runs the committed displayless workflow, records exits and publishes before ending. " + DESKTOP_WAIT,
        reporter.install,
        run,
      ]),
      ...failures,
    ].join("\n\n");
  }
  // A workflow brief's runner writes every lane record itself (cloud-workflow-brief.mjs), so the agent is told to write none.
  const records = compact ? [
    "The machine record replaces the archival VIBE_VALIDATION_RESULT carrier. Only the shipped reporter may put redacted diagnostic excerpts in an outcome artifact.",
    "Keep the results directory d you created before the first lane. Do not show its contents.",
  ] : portable ? [
    "Use the private directory from CLOUD_HOST_LANES as d. The runner writes each record and its streams. Do not write, replace or show them.",
    'Preserve the runner’s "exitCode": null and "notRun" when it did not start a lane. The reporter selects and redacts any private "tail" and "diagnosis" fields.',
  ] : [
    'The machine record replaces the archival VIBE_VALIDATION_RESULT carrier. Keep the private lane JSON fields "tail" and "diagnosis" with bounded redacted output for failures. The reporter alone selects and redacts diagnostic excerpts for the outcome.',
    request.provider === "codex"
      ? `Keep both full streams private. Create the results directory with \`${codexScratchCommand("d", "vibe-lane-results")}\`.`
      : "Save both full streams outside the checkout. Use the directory printed by the managed host, or create the direct lane directory with mktemp -d /tmp/vibe-lane-results-XXXXXX. Set d to its absolute path. Do not show its contents.",
    "For each direct lane, redirect stdout and stderr into $d/<zero-based-index>.stdout and .stderr. Record the actual foreground exit in $d/<index>.json as JSON with the exact lane name and numeric exitCode (or null and notRun when it never executed). The managed host already writes these. A preflight that ran no lane can have empty channel files only alongside its recorded nonzero preflight or notRun outcome.",
  ];
  const reportPath = cloudRecipe.desktopPlaywrightReport;
  const desktopReports = lanes.flatMap((lane, index) => reportPath && lane.cloudE2E && !lane.containerPnpm && /\btest:e2e\b/.test(lane.command)
    ? [`If lane ${index} fails and creates ${reportPath}, copy that report immediately into "$d/${index}.playwright-0.json" using cp. Keep it private. The reporter publishes only bounded test names, first errors and counts.`] : []);
  return [
    ...records,
    ...desktopReports,
    ...(reporter.install ? ["Install the shipped machine reporter:", reporter.install] : []),
    "After all foreground commands settle, invoke the reporter exactly once as its own Bash tool call. It checks the actual Git provenance and streams the private files. It emits one bounded machine record or writes the expressly authorized outcomes JSON.",
    reporter.reporter,
    ...(artifact
      ? [
          `Run the reporter command above before writing a summary. This command builds, pushes and verifies the result-only child commit on the authorized fresh branch. Wait for its output, including when lanes fail. Copy its verified result pointer or its ${PUBLICATION_MARKER} refusal or fallback. If Bash denies the reporter call, report that denial verbatim.`,
        ]
      : []),
    ...failures,
  ].join("\n\n");
}

/**
 * How every lane runs: in the foreground, waited for, before the result. A worker that backgrounded its suites and
 * ended its turn left a run with no result line. The Bash tool itself moves a call past 10 minutes to the background
 * (session cse_0197q287ixBjhigT9MYgm8W7), and a worker that piped a lane into `tail` guessed its exit code
 * (cse_0197q289Y6sUhyfYvqqRHVAn). The condensed run log cuts an assistant message at 2,000 characters, which cut
 * off a result line that followed a long list of failing tests (cse_0197q287ixBjhigT9MYgm8W7).
 */
export const LANE_DISCIPLINE =
  "Run every lane in the foreground and wait for it to exit, however long it takes: never " +
  "background a command yourself, never hand a lane to a monitor or a later turn, and never end your turn before " +
  "every lane has an exit code or a recorded reason it has none. Capture full output in a private file outside the checkout and print a compact status under 400 characters; read that file for redacted report parts. Give each lane's Bash call the 600000 ms timeout. " +
  keepWaiting("lane") + " Never kill or restart a started lane or its runner. Report any killed or restarted lane as not-run, with the reason, even if another attempt exited successfully. Read each exit code from the command itself (`echo EXIT=$?` right after it, never after a pipe such as `| tail`) " +
  "and never infer one from the output. A lane that never finished, or whose exit code you could not read, is reported " +
  'with "exitCode": null and "notRun": the reason. Print the result line only after every lane has finished. In the private session evidence, ' +
  "list every failing test of each failed lane by name, as its runner printed it. Your " +
  "final message keeps the result line and any reporter-directed diagnostic lines under 1,800 characters: the run log keeps only the first 2,000 characters of a " +
  "message. Keep detailed lane evidence in its private files; do not shorten or drop tails to fit.";
