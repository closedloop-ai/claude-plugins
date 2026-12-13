// The bound tracker's ticket key, for the scripts that read or check a live tracker ticket. They run only in a
// session a tracker provider is bound to; without one a key matches nothing, so no text reads as a ticket.

import { vibeCore } from "../../../shared/vibe-core.mjs";
import path from "node:path";

const { providerDataOr, recordedBinding, sessionBinding } = await vibeCore("lib/vibe/scripts/provider.mjs");

const NO_KEY = "(?!)";
const PORTABLE_KEY = String.raw`(?:[A-Z]+-\d+|#\d+)`;

/** The unanchored ticket key source (`data.tickets.keyPattern`) of the session at `worktree`, or this conversation's. */
export function trackerKey(worktree = null) {
  return providerDataOr(sessionBinding(worktree), "tickets", "keyPattern", NO_KEY);
}

/** Read a work item's key shape without using an unbound reference as authority to call a tracker. */
export function workItemKey(worktree = null) {
  return providerDataOr(sessionBinding(worktree), "tickets", "keyPattern", PORTABLE_KEY);
}

async function fleetProgramKey(worktree, fleetDir) {
  const { programChats, worktreePrograms } = await vibeCore("lib/fleet-orchestrator/scripts/chat-binding.mjs");
  const programs = fleetDir ? [fleetDir] : worktree ? worktreePrograms(worktree) : [];
  if (programs.length !== 1) return null;
  const dir = path.resolve(programs[0]);
  const parent = path.dirname(dir);
  const [conversation] = path.basename(parent) === "programs" ? programChats(path.dirname(parent), path.basename(dir)) : [];
  return conversation ? providerDataOr(recordedBinding({ conversation }), "tickets", "keyPattern", null) : null;
}

/** Capture can run outside the lead chat, so prefer the session record and then the owning program. */
export async function captureWorkItem(worktree, fleetDir) {
  const binding = worktree ? recordedBinding({ worktree }) : null;
  const key = providerDataOr(binding, "tickets", "keyPattern", null)
    ?? await fleetProgramKey(worktree, fleetDir)
    ?? workItemKey(worktree);
  return new RegExp(`^(?:${key})$`);
}

/** The bound tracker's document key (`data.tickets.slugSource`, unanchored: its issues, requirements and plans). */
export function documentKey(worktree = null) {
  return providerDataOr(sessionBinding(worktree), "tickets", "slugSource", NO_KEY);
}

/** The bound tracker's issue key (`data.tickets.issueKey`, unanchored; issues only, not plans or requirements). */
export function issueKey(worktree = null) {
  return providerDataOr(sessionBinding(worktree), "tickets", "issueKey", NO_KEY);
}

/** The bound tracker's requirements document key (`data.tickets.requirementsKey`, unanchored). */
export function requirementsKey(worktree = null) {
  return providerDataOr(sessionBinding(worktree), "tickets", "requirementsKey", NO_KEY);
}

/** Whether a tracker is bound to the session at `worktree` (or this conversation). */
export function trackerBound(worktree = null) {
  return providerDataOr(sessionBinding(worktree), "tickets", "keyPattern", null) !== null;
}

/**
 * A work item reference, anchored: the bound tracker's key or an unbound tracker slug or GitHub issue number.
 */
export function workItem(worktree = null) {
  return new RegExp(`^(?:${workItemKey(worktree)})$`);
}
