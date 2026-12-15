import { providerDataOr, sessionBinding } from "./provider.mjs";

/** Read exact ticket and artifact identities from the bound tracker. A missing or failed read provides no evidence. */
export function trackerArtifacts(worktree, { binding = sessionBinding(worktree), env = process.env, request = fetch } = {}) {
  const status = providerDataOr(binding, "tickets", "statusLookup", null);
  const endpoints = providerDataOr(binding, "tickets", "artifactLookups", null);
  const token = status && env[status.tokenEnv];

  async function read(template, parameters) {
    if (!token || typeof template !== "string" || !template.startsWith("https://")) return null;
    let url = template;
    for (const [key, value] of Object.entries(parameters)) url = url.replaceAll(`{${key}}`, encodeURIComponent(value));
    try {
      const response = await request(url, {
        headers: { Authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) return null;
      const data = await response.json();
      return status.envelope ? data[status.envelope] : data;
    } catch { return null; }
  }

  return {
    ticket: slug => read(status?.url, { slug }),
    blockers: slug => read(endpoints?.blocks, { slug }),
    linkedBranches: id => read(endpoints?.linkedBranches, { id }),
    branch: id => read(endpoints?.branch, { id }),
  };
}
