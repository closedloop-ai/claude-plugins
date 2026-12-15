import { capturedJson } from "../../../plugins/vibe/lib/vibe/scripts/captured-json.mjs";
import { git } from "../../../plugins/vibe/lib/vibe/scripts/session-record.mjs";
import { spawnSync } from "node:child_process";
import { z } from "zod";
import { createHash } from "node:crypto";
import { verifyReportExecution } from "./main-sync-report-inputs.js";
import { ReportExecutionOwner } from "./main-sync-report-execution.js";
import { MainSyncError } from "./main-sync-contracts.js";
import type { CheckCommand } from "./main-sync-lanes.js";
import { readVerifiedCommittedInput } from "./main-sync-committed-source.js";

export const GENERAL_CHECK_MS = 15 * 60 * 1000;
const tasksSchema = z.object({ tasks: z.array(z.object({ taskId: z.string().min(1), package: z.string().min(1) }).passthrough()).max(50000) }).passthrough();
const affectedFilterSchema = z.string().regex(/^\.\.\.\[[a-f0-9]{40}\]$/);
const wrapperSchema = z.object({ scripts: z.record(z.string()) }).passthrough();
const AFFECTED_WRAPPER = "scripts/typecheck-affected.sh";
// These reviewed shell programs both select the same affected Turbo tasks. The later program also runs scripts tsc.
// Keep executable behavior pinned while accepting comment changes to the tested source blob.
const REVIEWED_AFFECTED_PROGRAMS = new Set([
  "1a1bb377e043f6cfc92c3e8f279c94ca7f3768063e34669dd3becf0f191eac72",
  "0edd59f1a7ceb7b6b90dc917c7a01e0c3bb431be397d37ee051371cd3796fdf5",
]);

function affectedProgram(source: string) {
  const lines: string[] = [];
  let hereDocument = false;
  let continued = false;
  for (const line of source.split("\n")) {
    // The reviewed programs are line-oriented and share only this here-document. Its data is never normalized.
    if (!hereDocument && !continued && /^\s*#/.test(line)) continue;
    lines.push(line);
    if (hereDocument && line === "COMMANDS") hereDocument = false;
    else if (line.endsWith("<<COMMANDS")) hereDocument = true;
    continued = line.endsWith("\\");
  }
  return lines.join("\n");
}

/** The selector may infer recovery authority only for a reviewed executable wrapper at the tested commit. */
export function verifyAffectedTypecheckOwner(root: string, headSha: string) {
  const manifest = readVerifiedCommittedInput(root, headSha, "package.json");
  const wrapper = readVerifiedCommittedInput(root, headSha, AFFECTED_WRAPPER);
  const pkg = wrapperSchema.parse(JSON.parse(manifest.toString("utf8")));
  const program = createHash("sha256").update(affectedProgram(wrapper.toString("utf8"))).digest("hex");
  if (pkg.scripts["typecheck:affected"] !== `sh ${AFFECTED_WRAPPER}` || !REVIEWED_AFFECTED_PROGRAMS.has(program)) {
    throw new MainSyncError("Affected typecheck wrapper owner changed; no selected producer authority", "NEEDS_CHANGE");
  }
}

/** The fixed affected owner and pinned direct Turbo have distinct real selectors. */
export function commandSelection(root: string, command: CheckCommand, timeoutMs = GENERAL_CHECK_MS) {
  let argv: string[];
  if (command.argv[0] === "pnpm" && command.argv[1] === "turbo") argv = [...command.argv.slice(1), "--dry=json"];
  else if (command.argv.join(" ") === "pnpm typecheck:affected") {
    verifyAffectedTypecheckOwner(root, git(root, ["rev-parse", "HEAD"]));
    argv = ["turbo", "typecheck", `--filter=${affectedFilter(root)}`, "--concurrency=1", "--dry=json"];
  } else return undefined;
  verifyReportExecution(root, root, ReportExecutionOwner.TurboSelection, ["pnpm", ...argv]);
  const run = spawnSync("pnpm", argv, { cwd: root, encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
  if (run.error || run.status !== 0) throw new MainSyncError("Could not bind the actual canonical Turbo task selection");
  return tasksSchema.parse(capturedJson(run.stdout));
}

function affectedFilter(root: string) {
  verifyReportExecution(root, root, ReportExecutionOwner.AffectedFilter, ["sh", "scripts/affected-filter.sh"]);
  const selected = spawnSync("sh", ["scripts/affected-filter.sh"], { cwd: root, encoding: "utf8", timeout: 10000, maxBuffer: 1024 * 1024 });
  if (selected.error || selected.status !== 0) throw new MainSyncError("Existing affected-filter owner failed; no selection was derived");
  return affectedFilterSchema.parse(selected.stdout.trim());
}

/** Every selected check runs under the fixed general budget unless the recipe already fixed its own. */
export function bindCheckBudgets(commands: CheckCommand[]) {
  return commands.map((command) => ({ ...command, timeoutMs: command.timeoutMs ?? GENERAL_CHECK_MS }));
}
