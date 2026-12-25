// The work item a session records: the bound tracker's slug, or with no tracker connected any reference without
// spaces (`#42`, a link, another tracker's key). A session with no tracker has no live ticket, so code that needs the
// session's work item reads it here instead of treating the reference as a live tracker ticket.

import { isProviderBroken, providerDataOr, sessionBinding } from "./provider.mjs";

const GENERIC_REFERENCE = /^[A-Za-z0-9#][A-Za-z0-9#._:/?=&%+-]{0,299}$/;
/** A generic reference that is a link. */
export const LINK_REFERENCE = new RegExp(`^(?=https?://)${GENERIC_REFERENCE.source.slice(1)}`);

/** The pattern a recorded ticket matches under `binding`. */
export function recordedTicketPattern(binding) {
  const pattern = providerDataOr(binding, "tickets", "slugPattern", null);
  return typeof pattern === "string" ? new RegExp(pattern) : GENERIC_REFERENCE;
}

/** Whether a tracker is connected under `binding`. */
export function trackerConnected(binding) {
  return ["slugPattern", "keyPattern", "issueKey"].some((key) => providerDataOr(binding, "tickets", key, null) !== null);
}

/** A recorded ticket reference: the bound tracker's slug form, else any reference without spaces. */
export function recordedTicketOk(worktree, ticket) {
  return typeof ticket === "string" && recordedTicketPattern(sessionBinding(worktree)).test(ticket);
}

/**
 * The work item a session with no tracker connected recorded, or null. With a tracker its live ticket is the work item,
 * and a provider that cannot be read may name a tracker.
 */
export function untrackedTicket(worktree, record) {
  try {
    if (typeof record?.ticket !== "string" || trackerConnected(sessionBinding(worktree))) return null;
    return recordedTicketOk(worktree, record.ticket) ? record.ticket : null;
  } catch (error) {
    if (!isProviderBroken(error)) throw error;
    return null;
  }
}
