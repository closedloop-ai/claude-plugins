import { existsSync, mkdirSync, readdirSync, realpathSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { parseArgs } from "node:util";
import { readGitInventory } from "../../../lib/vibe/scripts/git-inventory.mjs";
import { git } from "../../../lib/vibe/scripts/session-record.mjs";
import { regularJson, writeAtomic } from "../../../lib/vibe/scripts/owned-state.mjs";
import { readFleetBoard } from "../../../lib/fleet-orchestrator/scripts/chat-binding.mjs";
import { requireLaunchRulings } from "../../../lib/fleet-orchestrator/scripts/rulings-lookup.mjs";
import { acquireLedgerLock, readHelperInput, resolveHelperBrief } from "../../../lib/fleet-orchestrator/scripts/helpers.mjs";
import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";
import { programShape } from "../../../lib/fleet-orchestrator/scripts/fleet-home.mjs";
import { managedReviewClient, readCodexTurnItems } from "../../../lib/handoff/scripts/codex-review-runtime.mjs";
import { initializeSession, startThread, startTurn } from "../../cl-sweep/scripts/native-app-server-orchestrator.mjs";
import { listModels } from "../../cl-sweep/scripts/model-catalog.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const pathsOverlap = (a, b) => a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
const changes = (cwd, base) => [
  ...execFileSync("git", ["-C", cwd, "diff", "--name-only", "--no-renames", "-z", base, "--"],
    { encoding: "utf8", timeout: 30_000, maxBuffer: 64 * 1024 * 1024 }).split("\0"),
  ...readGitInventory(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0"),
].filter(Boolean);

function fileList(files) {
  if (!Array.isArray(files) || !files.length || files.some(file => typeof file !== "string" ||
    !/^[\w.-]+(?:\/[\w.-]+)*$/.test(file) || file.split("/").some(part => [".", "..", ".git"].includes(part)))) {
    throw new Error("List exact, repository-relative file paths");
  }
  return [...new Set(files)].sort();
}

function branchIdentity(cwd) {
  const branch = git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const base = git(cwd, ["rev-parse", "HEAD"]);
  const common = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return { branch, base, common };
}

/** A workspace-write helper cannot dispatch the fleet's remote heavy slot. */
function helperValidation(input) {
  if (!input["requires-remote-heavy"] && !/\bremote\s+slot\s+heavy\b/.test(input.brief ?? "")) return undefined;
  return { target: "remote-heavy", status: "not-executed", reason: "Workspace-write helpers cannot dispatch the remote heavy slot" };
}

/** Reserve an exclusive helper branch and file set before opening any App Server connection. */
export async function launchDisjointHelper(input, start = startDisjointTurn) {
  const dir = realpathSync(input.dir);
  if (programShape(dir) !== "fleet" || !NAME.test(input.name) || !NAME.test(input.owner)) {
    throw new Error("Use a named disjoint helper and ticket writer in a fleet program");
  }
  const declared = fileList(input.writerPaths);
  const allow = fileList(input.allow);
  const worktree = realpathSync(input.worktree);
  const claims = path.join(dir, "disjoint-helpers");
  const directory = path.join(claims, input.name);
  const validation = helperValidation(input);
  const release = await acquireLedgerLock(dir);
  let claim;
  try {
    const board = readFleetBoard(path.join(dir, "board.json"));
    const row = board?.writers?.[input.owner];
    if (!row?.worktree || row.retiredAt || row.where === "remote") throw new Error("The named ticket writer needs an active local worktree");
    const writer = realpathSync(row.worktree);
    const own = branchIdentity(worktree);
    const other = branchIdentity(writer);
    if (worktree === writer || worktree.startsWith(writer + path.sep) || own.branch === other.branch || own.common !== other.common) {
      throw new Error("The helper needs a separate branch and worktree in the same repository");
    }
    if (git(worktree, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal"])) throw new Error("The helper worktree must start clean");
    const writerBase = git(writer, ["merge-base", own.base, other.base]);
    const reserved = [...declared, ...changes(writer, writerBase)];
    const registered = Object.values(board.writers).some(item => !item.retiredAt &&
      (item.branch === own.branch || item.worktree && existsSync(item.worktree) && realpathSync(item.worktree) === worktree));
    if (registered) throw new Error("A ticket writer already owns the helper branch or worktree");
    mkdirSync(claims, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(claims)) {
      const helper = regularJson(path.join(claims, name, "claim.json"));
      if (helper.common !== own.common || existsSync(path.join(claims, name, "result.json"))) continue;
      if (helper.worktree === worktree || helper.branch === own.branch) throw new Error("Another helper already owns this branch or worktree");
      reserved.push(...helper.allow);
    }
    const overlap = allow.find(file => reserved.some(ownerFile => pathsOverlap(file, ownerFile)));
    if (overlap) throw new Error(`Disjoint helper scope overlaps a concurrent owner at ${overlap}`);
    mkdirSync(directory, { mode: 0o700 });
    claim = { ...own, worktree, allow, writer, owner: input.owner, directory, name: input.name, ...(validation ? { validation } : {}) };
    writeAtomic(path.join(directory, "claim.json"), claim, { exclusive: true });
  } finally { release(); }
  if (validation) {
    policyAdvisory({ code: "HELPER_REMOTE_VALIDATION_NOT_EXECUTED", directory: dir,
      found: validation.reason, suggest: "Have the orchestrator run the requested check through the remote heavy slot" });
  }
  const turn = await start({ ...claim, model: input.model, effort: input.effort, brief: input.brief });
  writeAtomic(path.join(directory, "turn.json"), turn, { exclusive: true });
  return { ...turn, directory, ...(validation ? { validation } : {}) };
}

async function startDisjointTurn({ directory, worktree, allow, writer, branch, name, model, effort, brief, validation }) {
  const stateFile = path.join(directory, "session.json");
  const client = await managedReviewClient();
  try {
    const session = initializeSession({ stateFile, cwd: worktree, serviceName: name, approvalPolicy: "never",
      sandbox: "workspace-write", model, effort, modelCatalog: await listModels(client) });
    if (session.options.model !== model) throw new Error("The managed Codex App Server cannot run the requested helper model");
    const connection = { client, initializeClient: async () => {} };
    await startThread({ stateFile }, connection);
    return await startTurn({ stateFile, prompt: [
      `Work only in this helper worktree on branch ${branch}. The ticket writer owns ${writer}. Do not enter or change that worktree.`,
      `Only edit these exact files: ${allow.join(", ")}. Keep all ticket, plan, PR, Git remotes and integration changes with the ticket writer.`,
      "Query repo memory first and on every error. Use your own scratch files. Leave the resulting proof or diff for the writer.",
      ...(validation ? [`${validation.reason}. Report the requested remote check as not executed and leave its command for the orchestrator.`] : []),
      brief,
    ].join("\n\n") }, connection);
  } finally { client.close(); }
}

/** Publish a helper result only after the native turn and every changed file match its launch claim. */
export async function disjointHelperResult(dir, name, observe = readCodexTurnItems) {
  if (!NAME.test(name)) throw new Error("Use the recorded helper name");
  const directory = path.join(realpathSync(dir), "disjoint-helpers", name);
  const claim = regularJson(path.join(directory, "claim.json"));
  const turn = regularJson(path.join(directory, "turn.json"));
  const completed = await observe(turn.threadId, turn.turnId);
  if (realpathSync(completed.thread.cwd) !== claim.worktree || completed.turn.status !== "completed") {
    throw new Error("App Server has not confirmed completion in the helper's exact worktree");
  }
  const result = path.join(directory, "result.json");
  const current = branchIdentity(claim.worktree);
  if (current.branch !== claim.branch || current.common !== claim.common) throw new Error("Helper switched branches or repositories");
  git(claim.worktree, ["merge-base", "--is-ancestor", claim.base, current.base]);
  const changed = [...new Set(changes(claim.worktree, claim.base))].sort();
  const outside = changed.find(file => !claim.allow.includes(file));
  if (outside) throw new Error(`Helper changed a file outside its allowlist: ${outside}`);
  const finalMessage = completed.items?.findLast(item => item.type === "agentMessage" && item.phase === "final_answer")?.text ?? null;
  const evidence = { ...turn, branch: current.branch, head: current.base, changed, status: "completed", finalMessage,
    ...(claim.validation ? { validation: claim.validation } : {}) };
  writeAtomic(result, evidence);
  return evidence;
}

if (isEntryPoint(import.meta.url)) {
  try {
    const [dir, action, name, ...args] = process.argv.slice(2);
    const { values } = parseArgs({ args, options: { owner: { type: "string" }, worktree: { type: "string" },
      "writer-paths": { type: "string" }, allow: { type: "string", multiple: true }, brief: { type: "string" },
      model: { type: "string" }, effort: { type: "string" }, "requires-remote-heavy": { type: "boolean" } } });
    if (action === "result" && !args.length) console.log(JSON.stringify(await disjointHelperResult(dir, name)));
    else if (action === "last") {
      const evidence = await disjointHelperResult(dir, name);
      console.log(`--- turn ${evidence.turnId} ${evidence.status}\n${evidence.finalMessage ?? "No final message recorded"}`);
      if (evidence.validation) console.log(`${evidence.validation.status}: ${evidence.validation.reason}`);
    }
    else if (action === "turn" && values.model && values.brief && values.owner && values.worktree && values["writer-paths"]) {
      requireLaunchRulings({ orchDir: dir, action: "worker", launch: "disjoint helper", cwd: values.worktree, names: [name, values.owner] });
      const brief = readHelperInput(resolveHelperBrief(dir, values.brief)).text;
      const writerPaths = JSON.parse(readFileSync(values["writer-paths"], "utf8"));
      console.log(JSON.stringify(await launchDisjointHelper({ dir, name, ...values, writerPaths, brief })));
    } else throw new Error("Use helper turn <name> --owner --worktree --writer-paths --allow --brief --model [--effort], or helper result <name>");
  } catch (error) {
    process.stderr.write(`fleet helper: ${error.message}\n`);
    process.exitCode = 2;
  }
}
