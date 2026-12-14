import { join } from "node:path";
import { git } from "../../../plugins/vibe/lib/vibe/scripts/session-record.mjs";
import { MainSyncError } from "./main-sync-contracts.js";
import { commandSelection } from "./main-sync-budget.js";
import type { CheckCommand } from "./main-sync-lanes.js";
import { verifyReportExecution } from "./main-sync-report-inputs.js";
import { ReportExecutionOwner } from "./main-sync-report-execution.js";

// The per-command preamble every main-sync check runs under, on this host (executeChecks) and on a heavy host
// (main-sync-exact-tree.ts): one owner, so neither runner can drop a refusal the other applies.

export type CheckSelection = ReturnType<typeof commandSelection>;

/** Where a recipe command runs: its cwd is relative to the checkout root. */
export function checkCwd(root: string, command: CheckCommand) {
  return command.cwd ? join(root, command.cwd) : root;
}

/** Whether `root` changed anything since `mainSha`. */
export function changedSince(root: string, mainSha: string) {
  return Boolean(git(root, ["diff", "--name-only", mainSha, "HEAD"]));
}

/** Turbo-backed commands bind their actual task selection; a Turbo run selecting nothing for changed inputs is no coverage. */
export function checkSelection(root: string, command: CheckCommand, mainSha: string, timeoutMs: number,
  select = commandSelection, changed = changedSince): CheckSelection {
  if (command.argv[1] !== "turbo" && command.argv.join(" ") !== "pnpm typecheck:affected") return undefined;
  const selection = select(root, command, timeoutMs);
  // The affected wrapper's no-op is not coverage; the later deployment-pinned matrix still runs.
  if (command.argv[1] === "turbo" && !selection?.tasks.length && changed(root, mainSha)) {
    throw new MainSyncError("Pinned validation selected no tasks for changed inputs; no executed coverage was established");
  }
  return selection;
}

/** The environment a recipe command runs under: Turbo held to two tasks, no ambient suite narrowing, then its bindings. */
export function checkEnvironment(base: NodeJS.ProcessEnv, command: CheckCommand) {
  const env: NodeJS.ProcessEnv = { ...base, TURBO_CONCURRENCY: "2" };
  Reflect.deleteProperty(env, "AFFECTED_SCRIPT_SUITES");
  return Object.assign(env, command.bindings);
}

/** The command's report execution closure, checked against the committed tree before it runs. */
export function verifyCheckExecution(root: string, command: CheckCommand, selection: CheckSelection) {
  verifyReportExecution(root, root, ReportExecutionOwner.Check, command.argv, checkCwd(root, command), selection);
}
