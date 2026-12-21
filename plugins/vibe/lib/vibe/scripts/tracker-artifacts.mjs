import { providerDataOr, sessionBinding } from "./provider.mjs";

/** Read exact ticket and artifact identities from the bound tracker. A missing or failed read provides no evidence. */
export function trackerArtifacts(worktree, { binding = sessionBinding(worktree), env = process.env, request = fetch } = {}) {
  const status = providerDataOr(binding, "tickets", "statusLookup", null);
  const endpoints = providerDataOr(binding, "tickets", "artifactLookups", null);
  const token = status && env[status.tokenEnv];

  async function read(template, parameters, { page = false } = {}) {
    if (!token || typeof template !== "string" || !template.startsWith("https://")) return null;
    let url = template;
    for (const [key, value] of Object.entries(parameters)) url = url.replaceAll(`{${key}}`, encodeURIComponent(value));
    try {
      const response = await request(url, {
        headers: { Authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) return null;
      const data = await response.json();
      if (page) {
        const body = data[status.envelope] ?? data;
        if (!Array.isArray(body)) {
          if (!template.includes("{cursor}") || !Array.isArray(body?.items)) return body;
          if (body.items.some(link => !link?.source?.type || !link?.target?.type)) return null;
          return { items: body.items, nextCursor: body.nextCursor ?? null };
        }
        const pagination = data.pagination ?? data.meta;
        return pagination ? { ...pagination, items: body } : body;
      }
      return status.envelope ? data[status.envelope] : data;
    } catch { return null; }
  }

  return {
    ticket: slug => read(status?.url, { slug }),
    blockers: slug => read(endpoints?.blocks, { slug }),
    // The caller checks every continuation and rejects partial or ambiguous snapshots.
    childrenPage: (id, offset) => read(endpoints?.childrenPage, { id, offset, cursor: offset }, { page: true }),
    blockersPage: (id, offset) => read(endpoints?.blockersPage, { id, offset, cursor: offset }, { page: true }),
    linkedBranches: id => read(endpoints?.linkedBranches, { id }),
    branch: id => read(endpoints?.branch, { id }),
  };
}
