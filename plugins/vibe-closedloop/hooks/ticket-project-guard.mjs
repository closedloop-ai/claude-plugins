import os from "node:os";
import { realpathSync } from "node:fs";
import { readSessionRecord } from "../lib/vibe/scripts/session-record.mjs";
import { installedProviders, providerDataOr, recordedBinding } from "../lib/vibe/scripts/provider.mjs";
import { projectWriteProblem, readTicketProjectEvidence, recordTicketProjectObservation } from "../skills/vibe/scripts/ticket-project.mjs";
import { conversationSkill, hookActivated } from "./hook-session-scope.mjs";
import { deny, eventCwd } from "./hook-dispatch.mjs";
import { inVibeSession } from "./foreground-guard.mjs";
import { readWorkerScope } from "../lib/vibe/scripts/worker-scope.mjs";
import { observeBoundTrackerRead, trackerToolPayload } from "../skills/handoff/scripts/ruling-evidence.mjs";

const ISSUE = /^(?:ISSUE|FEATURE)$/;

/** Resolve the exact tracker create tool even before a preflight candidate receives its persisted binding. */
export function ticketCreateTool(event, home, cwd = eventCwd(event)) {
  const binding = recordedBinding({ worktree: cwd, conversation: event.session_id ?? null, home });
  if (binding) return providerDataOr(binding, "tickets", "issueCreateTool", null);
  return installedProviders({ cwd })[0]?.contract.data?.tickets?.issueCreateTool ?? null;
}

function actionFor(event, home) {
  const tool = event?.tool_name;
  // A tracker tool is an MCP tool with its server's `__` prefix, so a call to a tool without one (Bash, Read, Edit) never
  // reads session or provider state; an MCP tool call still resolves the binding to find the tracker's prefix.
  if (typeof tool !== "string" || !tool.includes("__") || !event.session_id) return null;
  const cwd = eventCwd(event);
  if (!hookActivated(event.session_id, home) && !conversationSkill(event, home) && !inVibeSession(cwd)) return null;
  const create = ticketCreateTool(event, home, cwd);
  const prefix = typeof create === "string" ? create.slice(0, create.lastIndexOf("__") + 2) : null;
  if (!prefix || !tool.startsWith(prefix)) return null;
  const operation = tool.slice(prefix.length).replaceAll("_", "-");
  const binding = recordedBinding({ worktree: cwd, conversation: event.session_id, home });
  const tracker = binding ? providerDataOr(binding, "tickets", "projectTracker", null)
    : installedProviders({ cwd })[0]?.contract.data?.tickets?.projectTracker;
  return Object.keys(tracker?.operations ?? {}).find((key) => tracker.operations[key] === operation) ?? null;
}

/** Record only tracker-owned project/person/status observations for this active Vibe conversation. */
export function observeTicketProject(event, home = os.homedir()) {
  const action = actionFor(event, home);
  if (!["identity", "projects", "project", "ticket"].includes(action)) return null;
  const data = trackerToolPayload(event.tool_response);
  if (action === "ticket" && data) {
    const worker = readWorkerScope(event.session_id, home);
    const cwd = eventCwd(event);
    if (worker?.agent === "vibe-ticket-worker" && realpathSync(worker.worktree) === realpathSync(cwd)) {
      observeBoundTrackerRead(cwd, data.document ?? data, event.tool_input ?? {},
        { worker: worker.sessionId, file: event.transcript_path, tool: event.tool_name, call: event.tool_use_id }, home);
    }
  }
  if (data) recordTicketProjectObservation(event.session_id, action, event.tool_input ?? {},
    data.project ?? data.document ?? data.user ?? data, { home });
  return null;
}

/** Enforce tracker-confirmed projects for creates and moves, and the live work-start-only weekly In Progress move, across Vibe's tracker writes. */
export function ticketProjectGuard(event, home = os.homedir()) {
  const action = actionFor(event, home);
  const input = event.tool_input ?? {};
  const create = action === "create" && ISSUE.test(input.type ?? "");
  const moves = action === "update" && Object.hasOwn(input, "projectId");
  if (!create && !moves) return null;
  const observed = readTicketProjectEvidence(event.session_id, home);
  const cwd = eventCwd(event);
  const record = inVibeSession(cwd) ? readSessionRecord(cwd) : null;
  const actor = !record?.operator?.id || observed.actor?.id === record.operator.id ? observed.actor : null;
  const reason = projectWriteProblem({ ...observed, actor, home, action: create ? "create" : "move", input,
    ticket: observed.tickets?.[String(input.documentId ?? "").toUpperCase()] });
  return reason ? deny(`Ticket project refused: ${reason}`) : null;
}
