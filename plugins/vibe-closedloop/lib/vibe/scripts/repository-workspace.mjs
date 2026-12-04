import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { requiredBitbucketPipelines } from "./bitbucket-ci.mjs";
import { checkoutOrigin, isBitbucketRemote, parseGitRemote } from "./code-host-remote.mjs";
import { hostCiDefinition } from "./bitbucket-ci.mjs";
import { githubRepository } from "./github-remote.mjs";
import { providerDataOr, sessionBinding } from "./provider.mjs";

const MANIFEST = "vibe-workspace.json";
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args],
  { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim();
const readObject = file => JSON.parse(readFileSync(file, "utf8"));

/** The explicit path wins, then the project's root file, then the bound provider's path. */
export function workspaceManifest(checkout, explicit, binding) {
  if (explicit) {
    const file = path.resolve(explicit);
    return { file, document: readObject(file) };
  }
  const local = path.join(checkout, MANIFEST);
  try { return { file: local, document: readObject(local) }; }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const repository = providerDataOr(binding ?? sessionBinding(checkout), "memory", "repository", null);
  if (repository?.workspace === undefined) return null;
  if (typeof repository.workspace !== "string" || !repository.workspace.trim()) {
    throw new Error("The bound provider's repository workspace must be a file path");
  }
  const file = path.resolve(checkout, repository.workspace);
  return { file, document: readObject(file) };
}

/** Validate a v1 workspace and return its members in dependency order. */
export function workspaceMembers({ file, document }) {
  if (document?.version !== 1 || !Array.isArray(document.repositories) || !document.repositories.length) {
    throw new Error("A version 1 workspace needs a nonempty repositories array");
  }
  const members = new Map();
  const roots = new Set();
  for (const entry of document.repositories) {
    const { id, checkout, base, dependsOn = [] } = entry ?? {};
    if (typeof id !== "string" || !ID.test(id) || members.has(id)
      || typeof checkout !== "string" || !checkout.trim()
      || typeof base !== "string" || !base.trim() || base.startsWith("-")
      || !Array.isArray(dependsOn) || dependsOn.some(dependency => typeof dependency !== "string" || !ID.test(dependency))
      || new Set(dependsOn).size !== dependsOn.length) {
      throw new Error("Workspace repositories need unique IDs, checkout paths, base refs and valid dependency IDs");
    }
    let root;
    try {
      root = realpathSync(path.resolve(path.dirname(file), checkout));
      if (root !== realpathSync(git(root, "rev-parse", "--show-toplevel"))) throw new Error("not a checkout root");
    } catch { throw new Error(`Workspace repository ${id} must name a local Git checkout root`); }
    if (roots.has(root)) throw new Error(`Workspace repository ${id} repeats a checkout`);
    roots.add(root);
    members.set(id, { id, checkout: root, base, dependsOn });
  }
  const ordered = new Map();
  const visiting = new Set();
  function visit(id) {
    if (ordered.has(id)) return;
    if (visiting.has(id)) throw new Error(`Workspace dependency cycle includes ${id}`);
    const member = members.get(id);
    if (!member) throw new Error(`Unknown workspace dependency ${id}`);
    visiting.add(id);
    member.dependsOn.forEach(visit);
    visiting.delete(id);
    ordered.set(id, member);
  }
  members.forEach(member => visit(member.id));
  return [...ordered.values()];
}

/** Select changed checkouts and the downstream check closure in dependency order. */
export function workspaceSelection(manifest, { readWorkflow = () => null } = {}) {
  const affected = new Set();
  return workspaceMembers(manifest).map(member => {
    const { checkout, base, id, dependsOn } = member;
    let head, branch, changed;
    try {
      head = git(checkout, "rev-parse", "--verify", "HEAD^{commit}");
      branch = git(checkout, "branch", "--show-current");
      const compared = git(checkout, "rev-parse", "--verify", "--end-of-options", `${base}^{commit}`);
      const fork = git(checkout, "merge-base", head, compared);
      changed = Boolean(git(checkout, "status", "--porcelain", "-z", "--untracked-files=normal")
        || git(checkout, "diff", "--name-only", "-z", fork, head, "--"));
    } catch { throw new Error(`Could not compare workspace repository ${id} to its base ref`); }
    if (changed || dependsOn.some(dependency => affected.has(dependency))) affected.add(id);
    const selected = affected.has(id);
    if (!selected) return { ...member, head, branch, changed, selected };
    const origin = checkoutOrigin(checkout);
    const bitbucket = isBitbucketRemote(origin) ? parseGitRemote(origin) : null;
    const kind = bitbucket?.kind ?? "github";
    const repository = bitbucket?.repository ?? githubRepository(origin);
    const checks = hostCiDefinition(kind, checkout, head, readWorkflow);
    if (kind === "bitbucket" && checks) checks.required = requiredBitbucketPipelines(checks, branch);
    return { ...member, head, branch, changed, selected, kind, repository, checks };
  });
}
