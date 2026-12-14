import { execFileSync } from "node:child_process";

const HOSTS = new Map([["github.com", "github"], ["bitbucket.org", "bitbucket"]]);
const BITBUCKET_SSH_HOST = "ssh.bitbucket.org";
function repositoryPart(value) {
  return typeof value === "string" && /^[A-Za-z0-9_.-]+$/.test(value) && value !== "." && value !== "..";
}

function remoteUrl(remote) {
  const value = String(remote ?? "").trim();
  const [, user, host, repository] = /^([^@/\s]+@)?([\w.-]+):([^\s]+)$/.exec(value) ?? [];
  const input = host && (user || host.toLowerCase() === BITBUCKET_SSH_HOST)
    ? `ssh://${user ?? ""}${host}/${repository}` : value;
  return { input, url: new URL(input) };
}

function isBitbucketUrl(url) {
  const hostname = url.hostname.toLowerCase();
  return (url.protocol === "https:" && hostname === "bitbucket.org")
    || (url.protocol === "ssh:" && hostname === BITBUCKET_SSH_HOST);
}

/** Only Bitbucket Cloud opts into the new path. A local or unfamiliar origin leaves legacy routing intact. */
export function isBitbucketRemote(remote) {
  try { return isBitbucketUrl(remoteUrl(remote).url); }
  catch { return false; }
}

/** Read an unrewritten origin for host selection. Existing GitHub callers can keep their own Git lookup. */
export function checkoutOrigin(worktree) {
  try {
    return execFileSync("git", ["-C", worktree, "config", "--get", "remote.origin.url"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim();
  } catch { return null; }
}

/** Parse an HTTPS or SSH Git remote without returning any user information. */
export function parseGitRemote(remote) {
  let input;
  let url;
  try { ({ input, url } = remoteUrl(remote)); }
  catch { throw new Error("A supported Git origin remote is required (GitHub or Bitbucket Cloud)"); }
  const hostname = url.hostname.toLowerCase();
  const kind = isBitbucketUrl(url) ? "bitbucket" : hostname === "github.com" ? "github" : null;
  if (!kind) throw new Error(`Unsupported code host: ${url.hostname || "local Git remote"}`);
  const bitbucketSsh = kind === "bitbucket" && url.protocol === "ssh:";
  const rawPath = /^[a-z]+:\/\/[^/]+(\/[^?#]*)/i.exec(input)?.[1];
  const parts = rawPath?.replace(/^\//, "").replace(/\/$/, "").replace(/\.git$/, "").split("/");
  if (!["https:", "ssh:"].includes(url.protocol) || (url.port && !bitbucketSsh) || url.search || url.hash
    || parts?.length !== 2 || !parts.every(repositoryPart)) {
    throw new Error(`Invalid repository remote for ${url.hostname}`);
  }
  return { kind, hostname, repository: parts.join("/") };
}

/** Resolve the delivery host for a checkout using Git's configured origin. */
export function checkoutCodeHost(worktree) {
  const remote = checkoutOrigin(worktree);
  if (!remote) throw new Error("Configure a Git origin remote for this checkout");
  return parseGitRemote(remote);
}

/** Normalize the host, repository and positive PR number from a web URL. */
export function parsePullRequestUrl(value) {
  let url;
  try { url = new URL(value); }
  catch { throw new Error("A pull request URL is required"); }
  const kind = HOSTS.get(url.hostname.toLowerCase());
  if (!kind) throw new Error(`Unsupported code host: ${url.hostname || "local URL"}`);
  const [owner, repo, segment, id, ...rest] = url.pathname.replace(/^\//, "").replace(/\/$/, "").split("/");
  const number = Number(id);
  if (url.protocol !== "https:" || url.username || url.password || url.port || rest.length
    || !repositoryPart(owner) || !repositoryPart(repo) || !/^\d+$/.test(id ?? "")
    || !Number.isSafeInteger(number) || number < 1 || segment !== (kind === "github" ? "pull" : "pull-requests")) {
    throw new Error(`Invalid pull request URL for ${url.hostname}`);
  }
  return { kind, hostname: url.hostname.toLowerCase(), repository: `${owner}/${repo}`, number };
}
