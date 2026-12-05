// PreToolUse guard for Agent: Claude vibe workers and reviewers use the
// capability-binding launcher. Native dispatch skips session and graph tools.

import { deny, eventCwd } from "./hook-dispatch.mjs";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { commandCalls } from "./command-calls.mjs";
import { conversationSkill } from "./hook-session-scope.mjs";
import { vibeSkillOf } from "../shared/plugin-roots.mjs";
import { vibeScriptPath, vibeSkill } from "../shared/vibe-install.mjs";
import { briefProviderProblem } from "../lib/vibe/scripts/provider-brief.mjs";
import { recordedBinding } from "../lib/vibe/scripts/provider.mjs";
import { chatProgramDir, defaultHome } from "../lib/fleet-orchestrator/scripts/fleet-home.mjs";
import { validChat } from "../lib/fleet-orchestrator/scripts/chat-binding.mjs";
import { operatorTicketRuling } from "../skills/handoff/scripts/rulings-check.mjs";

// Roles are agent names qualified by either vibe plugin.
const VIBE_WORKER = /^vibe-[a-z0-9-]+-worker$/;
// Seed refresh is a Codex-owned automation; the launcher refuses seed roles by design.
const SEED_REFRESH_WORKER = /^vibe-seed-[a-z]+-worker$/;
const CAPABILITY_BOUND_ADVISORS = new Set([
  "vibe-guardrails-reviewer",
  "vibe-adversarial-reviewer",
  "vibe-storybook-decomposer",
]);
const STARTUP_ROLES = new Set(["vibe-requirements-worker", "vibe-setup-worker"]);
const TAKEOVER_REVIEWERS = new Set(["vibe-adversarial-reviewer", "vibe-guardrails-reviewer"]);
const LAUNCHER = "skills/vibe/scripts/dist/claude-worker.mjs";
const PANE_NAME_MAX = 8;
const REVIEW_RECEIPTS = "skills/handoff/scripts/review-receipts.mjs";

const CODEX_GLOBAL_VALUES = new Set(["-c", "--config", "-m", "--model", "-p", "--profile", "-s", "--sandbox",
  "-a", "--ask-for-approval", "-C", "--cd", "--add-dir", "--enable", "--disable", "--local-provider", "-i", "--image",
  "--remote", "--remote-auth-token-env"]);
const CODEX_PROMPT_VALUES = new Set([...CODEX_GLOBAL_VALUES, "--base", "--commit", "--title", "--thread-source",
  "--cyber-access-program", "--output-schema", "--color", "-o", "--output-last-message"]);
const CODEX_PROMPT_SWITCHES = new Set(["--uncommitted", "--strict-config", "--oss", "--approve-for-me", "--worktree",
  "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust", "--skip-git-repo-check", "--trust",
  "--ephemeral", "--ignore-user-config", "--ignore-rules", "--json"]);

/** The executable subcommand, after global options; quoted prompts and ordinary state commands are data. */
function codexLaunchAt(words) {
  if (path.basename(words?.[0] ?? "") !== "codex") return -1;
  let i = 1;
  while (words[i]?.startsWith("-")) {
    if (words[i] === "--") { i++; break; }
    i += CODEX_GLOBAL_VALUES.has(words[i]) ? 2 : 1;
  }
  return ["exec", "e", "review"].includes(words[i]) ? i : -1;
}

/** Read the positional Codex brief. An option value, absent prompt, or unknown argument form grants no role. */
function codexBrief(args) {
  let prompt = null;
  let options = true;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === null) return "";
    if (options && arg === "--") { options = false; continue; }
    if (options && arg.startsWith("-") && arg !== "-") {
      const option = arg.split("=", 1)[0];
      if (CODEX_PROMPT_VALUES.has(option)) {
        if (arg === option) index += 1;
      } else if (!CODEX_PROMPT_SWITCHES.has(arg)) return "";
    } else {
      if (prompt !== null) return "";
      prompt = arg;
    }
  }
  return prompt ?? "";
}

/**
 * Fleet-only launch policy. Managed launchers start their child internally and never issue a raw parent tool call. A
 * native Agent brief declares `Worker role: read-only | operational | writer` and `Tickets: <ids>`; a brief with no
 * role is a writer. A writer that is neither a vibe start nor a helper needs a quoted operator ruling naming each of its
 * tickets in the program's rulings.md (operator ruling 2026-12-02).
 */
export function fleetLaunchGuard(event, home, env = process.env) {
  const input = event?.tool_input;
  const native = event.tool_name === "Agent";
  const prompt = String(input?.prompt ?? "");
  const lines = prompt.split("\n");
  const candidate = native
    ? !/^(?:\$vibe\b|\/(?:vibe|vibe-generic):vibe\b)/.test(prompt.trim())
      && !["Ticket writer:", "Helper branch and worktree:", "Exclusive file allowlist:", "Assignment:", "Test authority:", "Return:"]
        .every(field => lines.some(line => line.startsWith(field) && line.slice(field.length).trim()))
    : typeof input?.command === "string";
  if (!candidate || conversationSkill(event, home) !== "fleet-orchestrator") return null;
  if (native) {
    const problem = plainWriterProblem(lines, event, env);
    return problem ? deny(`${problem} ${FLEET_ROUTES}`) : null;
  }
  for (const { words = [], valueAt } of commandCalls(input.command, eventCwd(event), { trackArguments: true })) {
    const args = words.map((word, index) => valueAt(index, word));
    const launch = codexLaunchAt(args.map((arg, index) => arg ?? words[index]));
    if (launch < 0) continue;
    const problem = plainWriterProblem(codexBrief(args.slice(launch + 1)).split("\n"), event, env);
    if (problem) return deny(`${problem} ${FLEET_ROUTES}`);
  }
  return null;
}

const FLEET_ROUTES = "Fleet ticket analysis uses dist/claude-worker.mjs with vibe-requirements-worker in sessionless startup mode. "
  + "Use dist/codex-reviewer.mjs for review, dist/codex-reviewer.mjs run --role visual-qa-critic --agent-definition <repo-agent-file> for visual QA, or fleet.sh session turn for assigned worker work.";
const NON_WRITER_ROLES = new Set(["read-only", "operational"]);

/** Why a fleet chat may not launch this brief as a plain worker, or null: decided from its declared lines only. */
function plainWriterProblem(lines, event, env) {
  const declared = (field) => lines.find((line) => line.startsWith(field))?.slice(field.length).trim() ?? "";
  if (NON_WRITER_ROLES.has(declared("Worker role:").toLowerCase())) return null;
  const tickets = declared("Tickets:").split(/[\s,]+/).filter(Boolean);
  const declare = "Declare `Worker role: read-only` or `Worker role: operational` for a worker that writes no code.";
  if (tickets.length === 0) {
    return `A worker brief with no read-only or operational role is a writer, and a writer names its tickets on a \`Tickets: <ids>\` line. ${declare}`;
  }
  let rulings = "";
  try {
    const chat = validChat(event?.session_id);
    rulings = readFileSync(path.join(chatProgramDir(defaultHome(env, chat), chat, env).dir, "rulings.md"), "utf8");
  } catch { /* No program or no rulings file: no ticket has a ruling. */ }
  const missing = tickets.filter((ticket) => !operatorTicketRuling(rulings, ticket));
  if (missing.length === 0) return null;
  return `A plain worker that writes code for ${missing.join(", ")} outside vibe needs the operator's ruling naming that ticket in the program's rulings.md, `
    + `quoted with its source: \`- Ruling YYYY-MM-DD (operator message: <source>): "<the operator's words>" <decision naming the ticket>\`. ${declare}`;
}

/** The refusal for a direct internal vibe-worker launch, or null. */
export function agentLaunchProblem(input, cwd = process.cwd()) {
  const subagent = input?.subagent_type;
  const role = vibeSkillOf(subagent);
  if (CAPABILITY_BOUND_ADVISORS.has(role)) {
    const refusal = `do not launch ${subagent} through the native Agent tool: use the vibe capability-binding worker launcher so available graph tools reach the reviewer`;
    return TAKEOVER_REVIEWERS.has(role) ? `${refusal}. ${takeoverRoute(subagent, role, cwd)}` : refusal;
  }
  if (role === null || !VIBE_WORKER.test(role)) return null;
  if (SEED_REFRESH_WORKER.test(role)) {
    return `do not launch ${subagent} in Claude Code: vibe seed refresh runs in Codex (\`$vibe-seed-refresh\`), which dispatches its own seed workers; it has no Claude Code worker path`;
  }
  if (STARTUP_ROLES.has(role)) return startupRoute(subagent, role, cwd);
  return `do not launch ${subagent} through the native Agent tool: invoke \`${vibeSkill("vibe", cwd)}\` and use its capability-binding worker launcher so the writer gets its session record, environment setup, guardrails and adversarial review, PR preflight and SendMessage path`;
}

/** The PreToolUse result for a native vibe agent launch, or null. */
export function agentGuard(event, home, paneHost) {
  const problem = agentLaunchProblem(event?.tool_input, eventCwd(event))
    ?? paneLaunchProblem(event, { home, ...paneHost })
    ?? writerBindingProblem(event, home);
  return problem ? deny(problem) : null;
}

/**
 * A named agent can start as a pane teammate whose launch command is typed into a terminal. macOS cuts that line at
 * about 1,024 characters, and the Agent tool still reports success for a process that never started. Names of 15 and 16
 * characters went over the limit and names of 8 fit (2026-11-30, 2026-12-01).
 */
export function paneLaunchProblem(event, { home = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const name = event?.tool_input?.name;
  if (typeof name !== "string" || name.length <= PANE_NAME_MAX || platform !== "darwin" || !opensPanes(home, env)) return null;
  return `do not launch an agent named ${name}: its ${name.length} characters can push the pane's launch command past the terminal line limit, `
    + `where it is cut off and the agent never starts while the Agent tool reports success. Use a name of ${PANE_NAME_MAX} characters or fewer with a short prompt that points at a brief file, or leave name out`;
}

function opensPanes(home, env) {
  let mode;
  try { mode = JSON.parse(readFileSync(path.join(home ?? os.homedir(), ".claude", "settings.json"), "utf8")).teammateMode; }
  catch { /* No readable setting is the automatic mode. */ }
  return mode === "tmux" || (mode !== "in-process" && Boolean(env.TMUX || env.ITERM_SESSION_ID));
}

/**
 * A Claude writer started through the Agent tool (a fleet writer preamble that invokes the vibe skill) works under the
 * binding of the chat that starts it, as a Codex writer does; only a `Provider:` line naming another binding is refused.
 */
export function writerBindingProblem(event, home) {
  const prompt = event?.tool_input?.prompt;
  if (typeof prompt !== "string") return null;
  const binding = recordedBinding({ worktree: eventCwd(event), conversation: event?.session_id ?? null, ...(home ? { home } : {}) });
  const problem = briefProviderProblem(prompt, binding);
  return problem ? `${problem}; name the lead's binding on that line or drop the line` : null;
}

function launcherRequest(role, mode, sessionless, worktree) {
  return `{"worktree": "<${worktree}>", "agentName": "${role}", "mode": "${mode}", "requestId": "<id>", "input": "<brief>", "capabilities": [<every graph and tracker read you can see, as {name, service, operation, access: "read"}>], "sessionless": ${sessionless}}`;
}

function startupRoute(subagent, role, cwd) {
  return `do not launch ${subagent} through the native Agent tool, which gives it no graph or tracker tools. It needs no vibe session: run \`node ${vibeScriptPath(LAUNCHER, cwd)}\` and send this one JSON object on stdin: ${launcherRequest(role, "request", `{"kind": "startup"}`, "checkout root")}`;
}

function takeoverRoute(subagent, role, cwd) {
  return `A pull request takeover needs no vibe session: run \`node ${vibeScriptPath(LAUNCHER, cwd)}\` in the takeover worktree checked out at the PR head and send this one JSON object on stdin: ${launcherRequest(role, "pull-request", `{"kind": "takeover", "evidence": {"prUrl": "<PR URL>", "headSha": "<full head SHA>"}}`, "takeover worktree")}. Save its output and record it with \`node ${vibeScriptPath(REVIEW_RECEIPTS, cwd)} --worktree <takeover worktree> --role ${role} --result <output.json> --out <receipt.json> --pr-url <PR URL> --head <full head SHA>\``;
}
