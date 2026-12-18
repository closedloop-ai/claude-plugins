import { capturedJson } from "../../../plugins/vibe/lib/vibe/scripts/captured-json.mjs";
import { policyAdvisory } from "../../../plugins/vibe/lib/vibe/scripts/policy-advisory.mjs";
import { spawnSync } from "node:child_process";
import { z } from "zod";
import { MAX_CHECK_MS, MainSyncError, type MainSyncReceipt, type e2eLimitationSchema } from "./main-sync-contracts.js";
import { verifyReportExecution, verifyReportProducerInputs } from "./main-sync-report-inputs.js";
import { ReportExecutionOwner } from "./main-sync-report-execution.js";
import { mainSyncRecipe } from "./main-sync-recipe.js";

export type CheckCommand = { argv: string[]; bindings?: Record<string, string>; cwd?: string; timeoutMs?: number };
// Mirrors the lane command the recipe's discovery emits; `laneless` entries never leave its plan.
const laneSchema = z.object({ script: z.string().min(1), dir: z.string().optional(),
  suites: z.string().optional(), widenReason: z.string().optional(), env: z.record(z.string()).optional(),
  e2e: z.literal(true).optional(), surface: z.enum(["desktop", "web"]).optional() });
const harnessSchema = z.object({ run: z.string().min(1), dir: z.string().min(1) });
const discoverySchema = z.object({ commands: z.array(laneSchema).max(128),
  desktopHarness: harnessSchema.optional() });
// The lane discovery of the bound provider's repository, through its own lane modules. Provider-only
// machinery: it runs only when the bound provider's mainSync recipe asks for it, so it never runs in another repository.
const DISCOVERY_MODULES = ["scripts/lint/affected-test-lanes.ts", "scripts/lint/report-test-lanes.ts",
  "scripts/lint/desktop-e2e-lane.ts", "scripts/lint/workflow-shell-harness.ts"] as const;
// The changed-path set is derived in the child from the captured main and the recipe's bound HEAD, so the
// recorded argv stays one commit id, and a main import the session merged is not rediscovered path by path.
const DISCOVERY_SOURCE = String.raw`
import {execFileSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {loadOutOfGraphLanes, lanesCoveringPaths, referencedLanes} from './${DISCOVERY_MODULES[0]}';
import * as laneReport from './${DISCOVERY_MODULES[1]}';
import {desktopE2eLane} from './${DISCOVERY_MODULES[2]}';
import {loadWorkflowOrThrow} from './${DISCOVERY_MODULES[3]}';
const since = process.argv[1];
if (!/^[a-f0-9]{40}$/.test(since ?? '')) throw new Error('Lane discovery requires the captured main commit');
const {laneCiCommand} = laneReport;
if (typeof laneCiCommand !== 'function') {
  writeFileSync(1, JSON.stringify({missingLaneCiCommand: true}) + '\n');
  process.exit(0);
}
const paths = execFileSync('git', ['diff', '--name-only', since, 'HEAD'], {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  stdio: ['ignore', 'pipe', 'pipe']}).trim().split('\n').filter(Boolean);
const lanes = await loadOutOfGraphLanes();
const direct = lanesCoveringPaths(paths, lanes);
const claimed = new Set(direct.flatMap(match => match.paths));
const referenced = referencedLanes(paths.filter(path => !claimed.has(path)), lanes);
const commands = new Map([...direct, ...referenced].map(({lane}) => [lane.script, laneCiCommand(lane.script, paths)]));
const desktop = desktopE2eLane(paths);
let desktopHarness;
if (desktop) {
  commands.set('desktop-e2e', desktop.ci);
  const workflow = loadWorkflowOrThrow('.github/workflows/e2e-test.yml');
  const step = workflow.jobs?.['desktop-e2e']?.steps?.find(step => step.name === 'Run Electron e2e');
  if (!step?.run || step['working-directory'] !== 'apps/desktop') throw new Error('Canonical displayless harness is unavailable');
  desktopHarness = {run: step.run, dir: step['working-directory']};
}
// Discovery only needs the repository's CI commands for these lanes. Laneless entries have no command to run.
console.log(JSON.stringify({commands: [...commands.values()].filter(ci => !ci.laneless), ...(desktopHarness ? {desktopHarness} : {})}));
`;
const BROWSER_SCRIPT = /^(?:test:e2e(?::.*)?|test:web-smoke)$/;

/**
 * Reuses structured owning exports; the report's prose and blind --exec are never launch instructions. No selected
 * lane runs locally (operator ruling, 2026-10-19: CI runs the broad suites); each required browser or Desktop e2e
 * lane comes back as a limitation that only CI evidence clears.
 */
export function discoverRequiredE2eLanes(root: string, receipt: MainSyncReceipt) {
  if (process.env.PWDEBUG) throw new MainSyncError("Headless/displayless validation cannot run with ambient PWDEBUG; no test lane was spawned");
  // The provider repository's lane discovery, under its recipe's runner; none without that recipe.
  const { runner, laneDiscovery, desktopLane } = mainSyncRecipe(root);
  if (!runner || laneDiscovery !== true) return [];
  const discovery = { argv: [...runner, DISCOVERY_SOURCE, receipt.mainSha] };
  verifyReportProducerInputs(root, root, ReportExecutionOwner.Discovery, DISCOVERY_MODULES);
  verifyReportExecution(root, root, ReportExecutionOwner.Discovery, discovery.argv);
  // The owner runs one git grep per changed path; diffing from the captured main keeps that to the session's own changes.
  const run = spawnSync(discovery.argv[0]!, discovery.argv.slice(1), { cwd: root, encoding: "utf8",
    timeout: MAX_CHECK_MS, maxBuffer: 16 * 1024 * 1024 });
  if (run.error || run.status !== 0) throw new MainSyncError("Structured owning test-lane discovery failed; no test lane was spawned");
  const output = capturedJson(run.stdout);
  if (z.object({ missingLaneCiCommand: z.literal(true) }).safeParse(output).success) {
    throw new MainSyncError(`Structured owning test-lane discovery requires the laneCiCommand export from ${DISCOVERY_MODULES[1]}`);
  }
  // Validate known fields before reporting producer additions. Only parsed values reach the recipe.
  const selected = discoverySchema.parse(output);
  // Parsing established the input shape, but the original keys remain available here for the advisory.
  const input = output as z.input<typeof discoverySchema>;
  const extras = [unknownFields(input, discoverySchema.shape, "lane discovery"),
    unknownFields(input.desktopHarness, harnessSchema.shape, "Desktop harness"),
    ...selected.commands.map((lane, index) => {
      const label = [lane.dir, lane.script]
        .filter(part => typeof part === "string" && /^[\w@][\w./:@-]{0,99}$/.test(part)).join(" ");
      return unknownFields(input.commands[index], laneSchema.shape, label || `lane ${index + 1}`);
    })].filter(Boolean);
  if (extras.length) policyAdvisory({ code: "MAIN_SYNC_LANE_FIELDS_IGNORED", worktree: root,
    found: `Ignored unknown lane discovery fields (${extras.join("; ")})`,
    suggest: "Update the lane contract if a new field must affect validation" });
  const limitations: z.infer<typeof e2eLimitationSchema>[] = [];
  for (const lane of selected.commands) {
    const bindings: Record<string, string> = { ...lane.env, ...(lane.suites === undefined ? {} : { AFFECTED_SCRIPT_SUITES: lane.suites }) };
    if (bindings.PWDEBUG) throw new MainSyncError("Selected lane enables PWDEBUG; no test lane was spawned");
    if (desktopLane && lane.dir === desktopLane.dir && lane.script === desktopLane.script) {
      const harness = selected.desktopHarness;
      if (process.platform !== "linux" || !harness || !harness.run.includes("dbus-run-session")
        || !harness.run.includes("xvfb-run") || !displaylessPrerequisites(root)) {
        limitations.push({ argv: ["pnpm", "--dir", desktopLane.dir, lane.script], bindings,
          reason: `Required Desktop Electron lane has no supported displayless prerequisites on ${process.platform}; no lane spawned or PASS. No automatic Vibe-branch E2E path is established; CI dispatch requires explicit operator permission` });
        continue;
      }
      limitations.push({ argv: ["pnpm", "--dir", desktopLane.dir, lane.script], bindings,
        reason: "Selected Desktop verdict reads results.json then adjacent dd-quarantine.json from fixed retained locations; no verified current-run report isolation is available here. No lane spawned or PASS; use exact-SHA authorized external coverage" });
    } else if (BROWSER_SCRIPT.test(lane.script)) {
      limitations.push({ argv: ["pnpm", ...(lane.dir ? ["--dir", lane.dir] : []), lane.script], bindings,
        reason: `Required browser lane ${lane.script} has no verified supported headless launch here; no lane spawned or PASS` });
    }
  }
  return limitations;
}

/** Compare producer field names without including any of their values in the advisory. */
function unknownFields(value: object | undefined, shape: object, label: string) {
  const keys = Object.keys(value ?? {}).filter(key => !Object.hasOwn(shape, key));
  return keys.length ? `${label}: ${keys.map(key => JSON.stringify(key.slice(0, 64))).join(", ")}` : null;
}

function displaylessPrerequisites(root: string) {
  const result = spawnSync("sh", ["-c", "command -v dbus-run-session && command -v xvfb-run && command -v gnome-keyring-daemon"],
    { cwd: root, encoding: "utf8", timeout: 10000, maxBuffer: 1024 * 1024 });
  return !result.error && result.status === 0;
}

/** The post-merge coverage of the repository's Desktop Electron lane (its recipe's), or null with none. */
export function desktopE2ePostMergeCoverage(root: string) {
  return mainSyncRecipe(root).desktopLane?.postMergeCoverage ?? null;
}

/** A recorded limitation for the recipe's Desktop Electron lane, the one e2e lane a vibe machine never runs. */
export function isDesktopE2eLimitation(root: string, item: { argv: string[] }) {
  const lane = mainSyncRecipe(root).desktopLane;
  return Boolean(lane) && item.argv.length === 4 && item.argv[0] === "pnpm" && item.argv[1] === "--dir"
    && item.argv[2] === lane!.dir && item.argv[3] === lane!.script;
}
