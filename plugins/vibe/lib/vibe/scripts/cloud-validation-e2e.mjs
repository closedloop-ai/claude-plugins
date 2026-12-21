import { caseSpans } from "../../handoff/scripts/proof-parsers.mjs";
import path from "node:path";
import { dockerStartCommand as startDocker, e2eSelection, isManagedWebLane, webContainerArgv } from "./cloud-validation-container.mjs";
import { literalArgv } from "./cloud-validation-host.mjs";
import { cloudRecipe, e2eWorkflow } from "./cloud-validation-recipes.mjs";
import { workflowSuiteSteps } from "./workflow-lane-definitions.mjs";
const SPEC = /^test\/e2e\/[A-Za-z0-9/_.-]+\.spec\.[cm]?[jt]sx?$/;
const E2E_TASK = /^(?:test:e2e|e2e:containerized|docker:ensure)(?::[\w-]+)*$/;

const unavailable = (detail) => `{ printf '%s\\n' 'CLOUD_E2E_UNAVAILABLE: ${detail}' >&2; exit 78; }`;
const DESKTOP_WORKFLOW = ".github/workflows/desktop-e2e-validation.yml";
const DESKTOP_SUITE = 'xvfb-run -a --server-args="-screen 0 1920x1080x24" pnpm test:e2e';
const quoted = (value) => "'" + String(value).replaceAll("'", "'\"'\"'") + "'";
const note = (line) => `printf '%s\\n' ${quoted(line)} >&2`;

export const dockerStartCommand = (recipe = cloudRecipe) => startDocker(recipe);

/**
 * The committed Desktop workflow's own pre-suite steps and suite wrapper, run for selected specs or the whole suite: every
 * `run` step before the suite step in its job (for example verifying the Electron binary and building Desktop), each in
 * its working directory with its literal env, then the suite step itself with its test command narrowed to the spec,
 * so a D-Bus session and an unlocked keyring the suite step sets up are kept. A step the cloud cannot run as committed
 * is named on stderr and skipped. Nothing here is hard-coded from one repository: it all comes from the exact commit.
 */
export function desktopSuiteCommand(workflow, directory, specs, selection = {}, caseTitle) {
  if (caseTitle !== undefined && (!specs || specs.includes(" "))) {
    throw new Error("Desktop mutation requires exactly one spec for the case filter");
  }
  let plan;
  try { plan = workflowSuiteSteps(workflow, DESKTOP_SUITE); }
  catch (error) { throw new Error(`CLOUD_E2E_UNAVAILABLE: the exact commit's Desktop workflow cannot be read as CI runs it: ${error.message}`); }
  const where = (dir) => path.posix.normalize(dir);
  if (where(plan.suite.directory) !== where(directory)) {
    throw new Error(`CLOUD_E2E_UNAVAILABLE: the Desktop workflow runs its suite in ${plan.suite.directory}, not ${directory}`);
  }
  if (plan.suite.skip && !/expressions or secrets/.test(plan.suite.skip)) throw new Error(`CLOUD_E2E_UNAVAILABLE: the Desktop suite step cannot run in the cloud: ${plan.suite.skip}`);
  const calls = plan.suite.run.match(/pnpm test:e2e\b[^\n'";&|)]*/g) ?? [];
  if (calls.length !== 1) throw new Error("CLOUD_E2E_UNAVAILABLE: the Desktop suite step does not run exactly one pnpm test:e2e");
  // The caller has already checked the repository-relative spec paths. Keep them in one displayless invocation.
  // Hex escapes keep all title characters literal inside the workflow's nested shell string.
  const grep = caseTitle === undefined ? "" : ' --retries=0 --workers=1 --no-deps --grep "(?:^|\\s)' +
    caseTitle.split("").map(char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0")).join("") + '$"';
  const suite = plan.suite.run.replace(/pnpm test:e2e\b[^\n'";&|)]*/, specs ? `pnpm test:e2e ${specs}${grep}` : "pnpm test:e2e");
  if (/\$\{\{/.test(suite)) throw new Error("CLOUD_E2E_UNAVAILABLE: the Desktop suite step needs GitHub expressions or secrets beyond its test arguments");
  const step = ({ name, run, directory: dir, env }) => {
    const exports = Object.entries(env).filter(([key]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)).map(([key, value]) => `${key}=${quoted(value)}`);
    return `${note(`CLOUD_E2E_STEP ${name}`)}; (cd ${quoted(where(dir))} && ${exports.length ? `env ${exports.join(" ")} ` : ""}bash -eo pipefail -c ${quoted(run)}) || exit $?`;
  };
  const parts = plan.before.map((entry) => entry.skip ? note(`CLOUD_E2E_SKIPPED_STEP ${entry.name}: ${entry.skip}`) : step(entry));
  return [...parts, step({ ...plan.suite, run: suite, env: { ...plan.suite.env, ...selection } })].join("; ");
}

export const LANE_INDEX = "__VIBE_LANE_INDEX__";

/** Resolve a repo-owned pnpm command. One invocation runs the whole spec selection on one Compose stack. */
export function pnpmContainerLane(command, readCommitted) {
  const argv = webContainerArgv(command, readCommitted, cloudRecipe);
  if (!argv || argv.find(word => word !== "env" && !/^[A-Z][A-Z0-9_]*=/.test(word)) !== "pnpm") return null;
  // validationLanes replaces LANE_INDEX with the lane's final position. When the brief's private stream directory $d
  // exists, the wrapper writes its two summary lines into $d/<index>.stdout itself, so the machine record does not
  // depend on the agent redirecting a lane the Bash tool moved to the background; the exit-file pointer goes to stderr.
  // The lane starts Docker first the way the admitting measurement does (dockerStartCommand), so the repository's own
  // entry point finds a daemon that already runs containers instead of starting one only on the default driver.
  return `(umask 077; ld=$(mktemp -d /tmp/vibe-lane.XXXXXXXX) || exit 1; out=; case "\${d:-}" in /tmp/vibe-lane-results-??????) [ -d "$d" ] && out="$d/${LANE_INDEX}.stdout";; esac; ` +
    `say() { if [ -n "$out" ]; then printf '%s\\n' "$1" >>"$out"; else printf '%s\\n' "$1"; fi; }; [ -z "$out" ] || : >"$out"; ` +
    `say "started log=$ld/output.log exit-file=$ld/exit"; [ -z "$out" ] || printf 'started exit-file=%s/exit summary=%s\\n' "$ld" "$out" >&2; ` +
    `rc=0; { (${dockerStartCommand()}) && ${argv.map(quoted).join(" ")}; } >"$ld/output.log" 2>&1 || rc=$?; printf '%s\\n' "$rc" >"$ld/exit"; say "exit=$rc log=$ld/output.log"; exit "$rc")`;
}

/** Name an E2E attempt even when its argv is outside the approved direct-lane shapes. */
export function looksLikeCloudE2E(command) {
  if (typeof command !== "string") return false;
  let words;
  try { words = literalArgv(command); } catch { return false; }
  while (/^[A-Z][A-Z0-9_]*=/.test(words[0] ?? "")) words.shift();
  const program = path.posix.basename(words.shift() ?? "");
  if (program === "run-containerized.sh" || E2E_TASK.test(program)) return true;
  if (["bash", "sh"].includes(program)) return path.posix.basename(words[0] ?? "") === "run-containerized.sh";
  if (program === "playwright") return words[0] === "test";
  if (!["pnpm", "pnpx", "npm", "npx", "yarn"].includes(program)) return false;
  // Workspace selectors precede the task; tool arguments begin after the task and cannot select a different runner.
  while (words[0]?.startsWith("-") || ["run", "exec", "dlx"].includes(words[0])) {
    const flag = words.shift();
    if (["-C", "--dir", "-F", "--filter", "--filter-prod", "--prefix", "--cwd", "--workspace"].includes(flag)) words.shift();
  }
  const task = path.posix.basename(words[0] ?? "");
  return E2E_TASK.test(task) || task === "run-containerized.sh" || (task === "playwright" && words[1] === "test");
}

/** Prefer the dedicated workflow and fall back to the Desktop job in the main E2E workflow. */
function committedDesktopSuite(readCommitted, directory, specs, selection, caseTitle) {
  const problems = [];
  for (const file of [DESKTOP_WORKFLOW, e2eWorkflow].filter(Boolean)) {
    let workflow;
    try { workflow = readCommitted(file).toString("utf8"); }
    catch { problems.push(`${file} is missing`); continue; }
    try { return desktopSuiteCommand(workflow, directory, specs, selection, caseTitle); }
    catch (error) { problems.push(`${file}: ${error.message.replace(/^CLOUD_E2E_UNAVAILABLE: /, "")}`); }
  }
  throw new Error(`CLOUD_E2E_UNAVAILABLE: no supported Desktop suite in the exact checkout (${problems.join("; ")}). Commit a Desktop job in ${e2eWorkflow ?? DESKTOP_WORKFLOW} with its setup steps and a run step in ${directory} using ${DESKTOP_SUITE} inside the repository's D-Bus and keyring wrapper, then submit that commit.`);
}

/**
 * Verify a documented E2E lane against exact committed files. Its generated command
 * probes the current cloud VM before any runner starts and never opens a display.
 */
export function resolveCloudE2ELane(command, readCommitted, mutation) {
  const committed = (file) => {
    try { return readCommitted(file); }
    catch { throw new Error(`CLOUD_E2E_UNAVAILABLE: required committed file ${file} is missing from the exact checkout`); }
  };
  if (isManagedWebLane({ command })) {
    const argv = webContainerArgv(command, readCommitted, cloudRecipe);
    if (argv) return `((${dockerStartCommand()}) && ${argv.map(quoted).join(" ")})`;
  }
  const directory = cloudRecipe.desktopRoot;
  if (!directory || typeof command !== "string") return null;
  const suite = `pnpm --dir ${directory} test:e2e`;
  const prefix = `${suite} `;
  const { command: entryPoint, env } = e2eSelection(command, readCommitted, { workflows: [
    DESKTOP_WORKFLOW, e2eWorkflow, ".github/workflows/desktop-e2e-shard-experiment.yml", ".github/workflows/desktop-e2e-smoke.yml",
  ], laneReport: "scripts/lint/desktop-e2e-lane.ts", prefix: "DESKTOP_E2E_", legacy: cloudRecipe.desktopSelectionEnv });
  if (entryPoint !== suite && !entryPoint.startsWith(prefix)) return null;
  const specs = entryPoint === suite ? [] : entryPoint.slice(prefix.length).split(" ").map(word => specArgument(word, directory));
  if (specs.some(spec => spec === undefined)) return null;
  if (mutation && (specs.length !== 1 || `${directory}/${specs[0]}` !== mutation.path ||
      !mutation.case || Object.keys(env).length)) {
    throw new Error("Desktop mutation proof needs its one committed spec and named case without suite selection overrides");
  }
  for (const spec of specs) committed(`${directory}/${spec}`);
  let selected = specs.join(" ");
  if (mutation) {
    const spans = caseSpans(mutation.path, committed(mutation.path).toString())?.filter(span => span.name === mutation.case);
    if (spans?.length !== 1 || spans[0].start === undefined) {
      throw new Error("Desktop mutation proof could not resolve one committed case location.");
    }
    selected = `${specs[0]}:${spans[0].start}`;
  }
  return `(test "$(uname -s)" = Linux && command -v Xvfb >/dev/null && command -v xvfb-run >/dev/null && command -v xauth >/dev/null || ${unavailable("Desktop E2E requires the repository-supported Linux Xvfb and xauth harness.")}; ${committedDesktopSuite(readCommitted, directory, selected, env, mutation?.case)})`;
}

/** The one spec a Desktop lane argument names, relative to the Desktop root, or undefined when it names none. */
function specArgument(argument, directory) {
  const spec = argument.startsWith(directory + "/") ? argument.slice(directory.length + 1) : argument;
  return SPEC.test(spec) && !spec.split("/").some((segment) => !segment || segment === "." || segment === "..") ? spec : undefined;
}
