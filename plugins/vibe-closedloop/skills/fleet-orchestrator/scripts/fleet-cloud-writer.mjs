import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readBoard } from "./board.mjs";
import { briefTickets, briefWords, worktreeOwnerCheckout, VIBE_PROMPT } from "./writer-launch.mjs";
import { fleetBriefField } from "./writer-placement.mjs";
import { LINK_REFERENCE, untrackedTicket } from "../../../lib/vibe/scripts/recorded-ticket.mjs";
import { cloudBranchPrefix, declaredFiles } from "../../../lib/vibe/scripts/cloud-branch.mjs";
import { readSessionRecord } from "../../../lib/vibe/scripts/session-record.mjs";
import { redactSecrets } from "../../../lib/vibe/scripts/cloud-redaction.mjs";
import { acquireLedgerLock } from "../../../lib/fleet-orchestrator/scripts/helpers.mjs";
import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";
import { writeAtomic } from "../../../lib/vibe/scripts/owned-state.mjs";
import { readConfig, resolveWorkDir } from "../../../lib/codex-fleet-monitor/scripts/work-dir.mjs";
import { requireLaunchRulings } from "../../../lib/fleet-orchestrator/scripts/rulings-lookup.mjs";
import { experimentBriefProblem, prepareExperimentBrief, recordExperimentDispatch } from "../../../lib/fleet-orchestrator/scripts/experiment-brief.mjs";
import { runCommit } from "../../../lib/fleet-orchestrator/scripts/run-ledger.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";
import { capturedJson, firstLine } from "../../../lib/vibe/scripts/captured-json.mjs";

function run(relative, args, { env = process.env } = {}) {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL(relative, import.meta.url)), ...args],
    { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 8 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Object.assign(new Error(`${path.basename(relative)} exited ${result.status}`), { stderr: result.stderr, stdout: result.stdout });
  if (result.stderr) process.stderr.write(result.stderr);
  return result.stdout;
}

function launchAdvisory(dir, name, error, options = {}) {
  const detail = cloudWriterFailureDetail(error);
  (options.advisory ?? policyAdvisory)({ code: "CLOUD_WRITER_DISPATCH", directory: dir, found: `${name}: ${detail}`,
    suggest: "correct the brief or cloud setup and retry the same command; the existing writer and recorded work are preserved" });
  return { ok: false, name, problem: detail };
}

/** Child CLIs return structured errors on stdout or plain diagnostics on stderr. */
export function cloudWriterFailureDetail(error) {
  for (const output of [error.stdout, error.stderr]) {
    try {
      const response = capturedJson(output);
      const message = response?.error ?? response?.problem;
      if (typeof message === "string" && message.trim()) return redactSecrets(message).trim();
    } catch { /* Other child CLIs emit a plain diagnostic. */ }
  }
  return redactSecrets(error.stderr?.trim().split("\n").at(-1) || firstLine(error.stdout) || error.message);
}

/** The work item a session with no tracker connected already recorded in `worktree`, or null. */
function sessionTicket(worktree) {
  try { return untrackedTicket(worktree, readSessionRecord(worktree)); }
  catch { return null; } // No session yet, or its provider is still connecting: the brief names the ticket.
}

/** Adapt a shared fleet launch brief to the canonical cloud writer and its private request. */
export async function fleetCloudWriter(dir, operation, name, provider, argv, options = {}) {
  const invoke = options.run ?? run;
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(name) || !["codex", "claude"].includes(provider)) {
    return launchAdvisory(dir, name, new Error("use a writer name and --runtime codex|claude"), options);
  }
  const requestFile = path.join(dir, "requests", `cloud-${name}.json`);
  let unlock;
  try {
    unlock = await acquireLedgerLock(dir, { file: `cloud-writer-${name}.lock` });
    const workDir = resolveWorkDir(dir);
    const config = readConfig(workDir);
    const env = { ...process.env, ...(config.CLOUD_CLAUDE_ENV ? { CLOUD_CLAUDE_ENV: config.CLOUD_CLAUDE_ENV } : {}) };
    const worker = "../../vibe/scripts/cloud-worker.mjs";
    if (operation === "last" || operation === "import") {
      const action = operation === "last" ? "poll" : "import";
      const { values } = parseArgs({ args: argv, options: { "keep-commits": { type: "boolean" } } });
      return capturedJson(invoke(worker, [action, "--request", requestFile, ...(values["keep-commits"] ? ["--keep-commits"] : [])], { env }));
    }
    if (operation !== "turn") return launchAdvisory(dir, name, new Error("cloud session supports turn, last and import"), options);
    const { values } = parseArgs({ args: argv, options: { "prompt-file": { type: "string" }, cwd: { type: "string" }, ticket: { type: "string" },
      model: { type: "string" }, experiment: { type: "string" }, effort: { type: "string" }, "priority-reason": { type: "string" },
      sandbox: { type: "string" }, "permission-mode": { type: "string" }, "allowed-tools": { type: "string" } } });
    const board = readBoard(dir);
    const row = board.writers[name] ?? {};
    if (!values["prompt-file"]) return launchAdvisory(dir, name, new Error("supply the writer's --prompt-file"), options);
    const brief = readFileSync(values["prompt-file"], "utf8");
    const tickets = briefTickets(brief);
    const briefSource = createHash("sha256").update(brief).update(JSON.stringify(values.experiment ?? null)).digest("hex");
    const cwd = values.cwd ?? row.worktree;
    const recorded = cwd && sessionTicket(path.resolve(cwd));
    const ticket = recorded && briefWords(brief).includes(recorded) ? recorded
      : tickets[0] ?? values.ticket ?? row.tickets?.[0] ?? recorded;
    if (!cwd || !ticket || !VIBE_PROMPT.test(brief)) {
      return launchAdvisory(dir, name, new Error("the cloud writer needs the same $vibe brief, ticket and worktree as a laptop writer"), options);
    }
    const localState = config.LOCAL_STATE_DIR || path.join(dir, "sessions");
    const localReceipt = path.join(localState, `${name}.json`);
    const localActive = existsSync(localReceipt) && !JSON.parse(readFileSync(localReceipt, "utf8")).ended;
    if (localActive || existsSync(path.join(dir, "sessions", `${name}.remote.json`))
      || existsSync(path.join(dir, "sessions", `${name}.remote.pending.json`))) {
      return launchAdvisory(dir, name, new Error("the writer already has a laptop session or pending launch; settle that session before moving it"), options);
    }
    const worktree = path.resolve(cwd);
    const metadata = fleetBriefField(brief, "Cloud request") ?? {};
    const saved = existsSync(requestFile) ? JSON.parse(readFileSync(requestFile, "utf8")) : null;
    if (!existsSync(worktree)) {
      const repo = worktreeOwnerCheckout(worktree);
      const slug = /^vibe-(.+)$/.exec(path.basename(worktree))?.[1];
      if (!repo || !slug) return launchAdvisory(dir, name, new Error("use a Vibe session worktree path in the intended checkout"), options);
      const operator = metadata.operator;
      invoke("../../vibe/scripts/vibe-sessions.mjs", ["new", "--worktree", worktree, "--repo", repo, "--slug", slug,
        "--summary", metadata.summary ?? `Cloud writer for ${ticket}`, "--ticket", ticket,
        ...(metadata.baseBranch ? ["--base", metadata.baseBranch] : []),
        ...(operator?.id && operator?.email ? ["--operator-id", operator.id, "--operator-email", operator.email,
          ...(operator.name ? ["--operator-name", operator.name] : [])] : [])], { env });
    }
    const nodeArgs = [dir, "writer", name, "--launch-brief", values["prompt-file"], "--where", "cloud",
      "--runtime", provider, "--worktree", worktree, "--tickets", ticket,
      ...(metadata.files ? ["--files", declaredFiles(metadata.files).join(",")] : [])];
    if (values["priority-reason"] !== undefined) nodeArgs.push("--priority-reason", values["priority-reason"]);
    // Keep the existing board admission and record the placement for this launch before contacting the host.
    if (!saved) invoke("./board.mjs", nodeArgs, { env });
    const { placements } = readBoard(dir);
    // The board can hold the key from the link that this session recorded.
    const placement = placements[ticket]?.evidence ?? (recorded ? placements[tickets[0]]?.evidence : undefined);
    const prepared = prepareExperimentBrief(brief, values.experiment, dir);
    const experiment = experimentBriefProblem(prepared.prompt, prepared.evidence);
    if (experiment) (options.advisory ?? policyAdvisory)({ code: "EXPERIMENT_BRIEF", directory: dir, found: experiment,
      suggest: "restore both search sources and retry the experiment; ordinary work can continue" });
    const text = redactSecrets(prepared.prompt.split(/\r?\n/).filter(line => !/^(?:Placement|Cloud request): /.test(line)).join("\n"));
    // The path pattern would cut a link that names the work item, so its text stays as it is.
    const sent = (LINK_REFERENCE.test(ticket) ? text.split(ticket) : [text])
      .map(part => part.replace(/(^|[\s"'=:(])(?:~?\/|[a-z]:[\\])[^\s"'\x60)]+/gi, "$1<local path>")).join(ticket);
    const request = { worktree, ticket, provider, branch: metadata.branch ?? cloudBranchPrefix(worktree) + name.toLowerCase().replace(/[^a-z0-9-]+/g, "-"),
      reservedVersion: metadata.reservedVersion, connectorAllowlist: metadata.connectorAllowlist ?? [], placement,
      ...(metadata.baseBranch ? { baseBranch: metadata.baseBranch } : {}), ...(metadata.files ? { files: declaredFiles(metadata.files) } : {}),
      ...(metadata.codexEnvironment ? { codexEnvironment: metadata.codexEnvironment } : {}),
      ...(metadata.claudeEnvironment ? { claudeEnvironment: metadata.claudeEnvironment } : {}),
      ...(values.model ? { model: values.model } : {}), fleetBrief: sent, fleetBriefSource: briefSource };
    if (saved) {
      if (saved.ticket !== ticket || saved.provider !== provider || saved.worktree !== worktree || saved.fleetBriefSource !== briefSource) {
        return launchAdvisory(dir, name, new Error("the saved cloud request belongs to a different brief, runtime or worktree"), options);
      }
    } else {
      if (metadata.specCard) {
        const card = path.join(dir, "requests", `cloud-${name}-card.json`);
        writeAtomic(card, metadata.specCard);
        invoke("../../vibe/scripts/spec-card.mjs", ["save", "--worktree", worktree, "--stage", "locked", card], { env });
      }
      request.evidenceSha256 = metadata.evidenceSha256;
      if (!request.evidenceSha256) {
        const input = path.join(dir, "requests", `cloud-${name}-evidence.json`);
        writeAtomic(input, metadata.evidence ?? {});
        const preparation = requestFile + ".prepare";
        writeAtomic(preparation, request);
        try {
          const result = capturedJson(invoke(worker, ["record-evidence", "--request", preparation, "--evidence-file", input], { env }));
          request.evidenceSha256 = result.evidenceSha256;
        } finally { rmSync(preparation, { force: true }); }
      }
      writeAtomic(requestFile, request);
    }
    if (!saved) {
      try { requireLaunchRulings({ orchDir: dir, action: "worker", names: [name, ticket], launch: "cloud writer", cwd: worktree }); }
      catch (error) { launchAdvisory(dir, name, error, options); }
      if (prepared.evidence) recordExperimentDispatch(dir, prepared,
        { command: "fleet.sh cloud session turn --experiment", role: "cloud", commit: runCommit(worktree) });
    }
    const result = capturedJson(invoke(worker, ["dispatch", "--start-only", "--request", requestFile], { env }));
    if (saved && board.priority) {
      const note = [dir, "priority-note", name, "--launch-brief", values["prompt-file"], "--tickets", ticket];
      if (values["priority-reason"] !== undefined) note.push("--priority-reason", values["priority-reason"]);
      try { invoke("./board.mjs", note, { env }); }
      catch (error) { launchAdvisory(dir, name, error, options); }
    }
    return result;
  } catch (error) {
    return launchAdvisory(dir, name, error, options);
  } finally {
    unlock?.();
  }
}

if (isEntryPoint(import.meta.url)) {
  const [dir, operation, name, provider, ...args] = process.argv.slice(2);
  console.log(JSON.stringify(await fleetCloudWriter(dir, operation, name, provider, args)));
}
