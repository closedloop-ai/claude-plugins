import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { parsePullRequestUrl } from "./code-host-remote.mjs";

const LOGIN = "Run bkt auth login https://bitbucket.org --kind cloud --web";
const API_ORIGIN = "https://api.bitbucket.org";
const numberArg = (number) => {
  if (!Number.isSafeInteger(Number(number)) || Number(number) < 1 || !/^\d+$/.test(String(number))) {
    throw new Error("Bitbucket requires a positive pull request or comment ID");
  }
  return String(number);
};

function resultState(state) {
  if (["SUCCESSFUL", "SUCCESS"].includes(state)) return "SUCCESS";
  if (["FAILED", "FAILURE", "ERROR", "EXPIRED"].includes(state)) return "FAILURE";
  if (["STOPPED", "CANCELLED"].includes(state)) return "CANCELLED";
  return "PENDING";
}

function cloudContext({ hosts, contexts, active_context: active }, workspace) {
  const keys = new Set((hosts ?? []).filter(host => host.kind === "cloud"
    && /^https:\/\/(?:api\.)?bitbucket\.org(?:\/2\.0)?\/?$/i.test(host.base_url)).map(host => host.key));
  if (!keys.size) throw new Error(`Bitbucket Cloud sign-in is required. ${LOGIN}`);
  const candidates = (contexts ?? []).filter(context => keys.has(context.host));
  const selected = candidates.find(context => context.name === active);
  const matches = candidates.filter(context => context.workspace === workspace);
  const resolved = selected?.workspace === workspace ? selected
    : matches.length === 1 ? matches[0]
    : selected ?? (candidates.length === 1 ? candidates[0] : null);
  if (!resolved?.name || resolved.name.startsWith("-")) {
    throw new Error("Select a Bitbucket Cloud context with bkt context use <name> or run bkt context create cloud --host api.bitbucket.org --set-active");
  }
  return resolved.name;
}

// Bitbucket wraps UUIDs in braces. The session record and author approval use the underlying ID.
function userId(user) {
  return user?.uuid?.replace(/^\{(.*)\}$/, "$1") ?? null;
}

function threadRows(comments) {
  const byId = new Map(comments.map(comment => [comment.id, comment]));
  const lastReplies = new Map();
  for (const comment of comments) {
    if (comment.deleted || !comment.parent?.id) continue;
    let root = comment;
    const seen = new Set();
    while (root?.parent?.id && !seen.has(root.id)) {
      seen.add(root.id);
      root = byId.get(root.parent.id);
    }
    if (!root || root.deleted || root.parent?.id) continue;
    const last = lastReplies.get(root.id);
    if (!last || (comment.created_on ?? "") > (last.created_on ?? "")
      || (comment.created_on === last.created_on && comment.id > last.id)) lastReplies.set(root.id, comment);
  }
  return comments.filter(comment => !comment.deleted && !comment.parent?.id).map(comment => ({
    threadId: String(comment.id), commentId: comment.id, resolved: Boolean(comment.resolution),
    opener: userId(comment.user), lastAuthor: userId((lastReplies.get(comment.id) ?? comment).user),
    createdAt: comment.created_on ?? null, body: comment.content?.raw ?? "", path: comment.inline?.path ?? null,
  }));
}

/** Construct Bitbucket Cloud operations. Credentials and HTTP requests stay inside bkt. */
export function bitbucketHost({ worktree, repository, deadline = Infinity }) {
  const [workspace, repo] = repository.split("/");
  const repoArgs = ["--workspace", workspace, "--repo", repo];
  const apiRepo = `/repositories/${workspace}/${repo}`;
  let context;

  function invoke(args, label, timeout = 35_000) {
    const remaining = Math.min(timeout, deadline - Date.now());
    if (remaining <= 0) throw new Error(`Timed out before bkt could ${label}`);
    const result = spawnSync("bkt", args, { cwd: worktree, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: remaining, maxBuffer: 8 * 1024 * 1024 });
    if (result.error?.code === "ENOENT") throw new Error("Bitbucket Cloud needs bkt on PATH. Install it with brew install bitbucket-cli");
    if (result.status === 0 && !result.error) return result.stdout;
    const diagnostic = result.stderr ?? "";
    if (/\b401\b|not (?:logged in|authenticated)|auth login|no active context|invalid (?:credentials|grant)|oauth.*(?:expired|refresh)/i.test(diagnostic)) {
      throw new Error(`Bitbucket Cloud sign-in is required. ${LOGIN}`);
    }
    const status = /\b(403|404|409|429|5\d\d)\b/.exec(diagnostic)?.[1];
    throw new Error(`bkt could not ${label}${status ? ` (HTTP ${status})` : ""}`);
  }

  function json(args, label) {
    const output = invoke([...args, "--json"], label);
    try { return JSON.parse(output); }
    catch { throw new Error(`bkt returned invalid JSON while attempting to ${label}`); }
  }
  function contextArgs() {
    context ??= cloudContext(json(["auth", "status"], "read sign-in status") ?? {}, workspace);
    return ["--context", context];
  }
  const prJson = (args, label) => json(["pr", ...args, ...repoArgs, ...contextArgs()], label);
  const api = (endpoint, label) => json(["api", endpoint, ...contextArgs()], label);
  const prPath = (number) => `${apiRepo}/pullrequests/${numberArg(number)}`;

  // Only follow pagination for the same endpoint, and pass a relative v2 path to bkt.
  function paged(endpoint, label, query = "") {
    const items = [];
    const seen = new Set();
    let next = endpoint + query;
    while (next) {
      if (seen.has(next) || seen.size >= 100) throw new Error(`bkt could not finish paging to ${label}`);
      seen.add(next);
      const page = api(next, label);
      if (!Array.isArray(page?.values)) throw new Error(`bkt returned invalid results while attempting to ${label}`);
      items.push(...page.values);
      if (!page.next) break;
      let url;
      try { url = new URL(page.next); }
      catch { throw new Error("Bitbucket returned an invalid pagination URL"); }
      if (url.origin !== API_ORIGIN || url.username || url.password || url.hash || url.pathname.replace(/\/$/, "") !== `/2.0${endpoint}`.replace(/\/$/, "")) {
        throw new Error("Bitbucket returned an unexpected pagination URL");
      }
      next = endpoint + url.search;
    }
    return items;
  }

  // Pull request payloads can use abbreviated hashes. Resolve them on the host for exact comparisons.
  const hashes = new Map();
  function fullHash(hash) {
    if (/^[a-f0-9]{40}$/.test(hash ?? "")) return hash;
    if (!/^[a-f0-9]{7,39}$/.test(hash ?? "")) throw new Error("Bitbucket returned an invalid commit hash");
    if (!hashes.has(hash)) {
      const full = api(`${apiRepo}/commit/${hash}`, "resolve a Bitbucket commit")?.hash;
      if (!/^[a-f0-9]{40}$/.test(full ?? "") || !full.startsWith(hash)) throw new Error("Bitbucket did not resolve the exact commit");
      hashes.set(hash, full);
    }
    return hashes.get(hash);
  }

  function branchHead(branch) {
    return fullHash(api(`${apiRepo}/refs/branches/${encodeURIComponent(branch)}`, "read the pushed branch")?.target?.hash);
  }
  function pullRequest(number) {
    const pr = prJson(["view", numberArg(number)], "read the pull request")?.pull_request;
    if (!pr || Number(pr.id) !== Number(number) || !pr.state || !pr.source?.commit?.hash) {
      throw new Error("bkt returned incomplete pull request details");
    }
    return {
      number: pr.id, url: pr.links?.html?.href ?? `https://bitbucket.org/${repository}/pull-requests/${pr.id}`,
      title: pr.title, state: pr.state === "DECLINED" || pr.state === "SUPERSEDED" ? "CLOSED" : pr.state,
      author: { login: userId(pr.author) }, headRefOid: fullHash(pr.source.commit.hash), headRefName: pr.source.branch?.name,
      baseRefOid: pr.destination?.commit?.hash ? fullHash(pr.destination.commit.hash) : null, baseRefName: pr.destination?.branch?.name, body: pr.description,
    };
  }

  function ciStatus({ head, branch, pullRequest: number, pipelinesOnly = false }) {
    if (number && !head) ({ headRefOid: head, headRefName: branch } = pullRequest(number));
    if (!/^[a-f0-9]{40}$/.test(head ?? "")) throw new Error("Bitbucket CI status requires a full commit SHA");
    const statuses = pipelinesOnly ? [] : paged(`${apiRepo}/commit/${head}/statuses`, "read commit statuses").map(status => ({
      name: status.key, state: resultState(status.state), url: status.url,
    }));
    // The high-level list command returns a recent window. PR evidence needs all runs for this commit.
    const query = new URLSearchParams({ "target.commit.hash": head });
    const runs = paged(`${apiRepo}/pipelines`, "read Pipelines runs", `?${query}`);
    const latest = new Map();
    for (const run of runs) {
      const target = run.target;
      const ref = target?.ref_name ?? target?.ref?.name ?? target?.source;
      if (!target?.commit?.hash || !head.startsWith(target.commit.hash) || (branch && ref !== branch)
        || (target.ref_type && target.ref_type.toLowerCase() !== "branch") || fullHash(target.commit.hash) !== head) continue;
      const type = target.selector?.type?.toLowerCase();
      if (!type || !Number.isSafeInteger(run.build_number)) continue;
      const pattern = target.selector?.pattern ?? "";
      const key = `${type}:${pattern}:${target.pullrequest?.id ?? ""}`;
      if (!latest.has(key) || latest.get(key).number < run.build_number) {
        latest.set(key, { name: pattern || type, state: resultState(run.state?.result?.name ?? run.state?.name),
          type, pattern, pullRequest: target.pullrequest?.id, number: run.build_number, url: run.links?.html?.href });
      }
    }
    return [...statuses, ...latest.values()];
  }

  return {
    verifySetup() {
      prJson(["list", "--limit", "1"], "verify access to the repository");
    },
    branchHead,
    openPullRequests() {
      const result = prJson(["list", "--state", "OPEN", "--limit", "0"], "list open pull requests");
      if (!Object.hasOwn(result ?? {}, "pull_requests") || (result.pull_requests != null && !Array.isArray(result.pull_requests))) {
        throw new Error("bkt returned invalid pull request data");
      }
      return (result.pull_requests ?? []).map(pr => ({ number: pr.id, title: pr.title, headRefName: pr.source?.branch?.name }));
    },
    findOpenPullRequest(source, expectedHead) {
      const escaped = JSON.stringify(source);
      const query = new URLSearchParams({ q: `state = "OPEN" AND source.branch.name = ${escaped}` });
      const matches = paged(`${apiRepo}/pullrequests`, "find the open pull request", `?${query}`).filter(pr =>
        pr.source?.repository?.full_name?.toLowerCase() === repository.toLowerCase()
        && pr.source?.branch?.name === source && pr.source?.commit?.hash && fullHash(pr.source.commit.hash) === expectedHead);
      if (matches.length > 1) throw new Error("Multiple Bitbucket pull requests use this source head");
      if (!matches.length) return null;
      const pr = pullRequest(matches[0].id);
      return pr.state === "OPEN" && pr.headRefName === source && pr.headRefOid === expectedHead ? pr : null;
    },
    openPullRequest({ title, bodyFile, source, destination, expectedHead, draft = false }) {
      if (!source || !destination || !title) throw new Error("Bitbucket PR creation requires a title, source and target branch");
      if (!/^[a-f0-9]{40}$/.test(expectedHead ?? "") || branchHead(source) !== expectedHead) {
        throw new Error("The pushed Bitbucket PR head differs from the verified local head");
      }
      const result = prJson(["create", "--title", title, "--description", readFileSync(bodyFile, "utf8"),
        "--source", source, "--target", destination, ...(draft ? ["--draft"] : [])], "create the pull request");
      const url = result?.url ?? `https://bitbucket.org/${repository}/pull-requests/${numberArg(result?.id)}`;
      const locator = parsePullRequestUrl(url);
      if (locator.kind !== "bitbucket" || locator.repository.toLowerCase() !== repository.toLowerCase()) {
        throw new Error("bkt returned a pull request URL for an unexpected repository");
      }
      return url;
    },
    pullRequest,
    editPullRequest(number, { title, bodyFile }) {
      invoke(["pr", "edit", numberArg(number), "--title", title, "--description", readFileSync(bodyFile, "utf8"),
        ...repoArgs, ...contextArgs()], "update the pull request");
    },
    commentPullRequest(number, text) {
      invoke(["pr", "comment", numberArg(number), "--text", text, ...repoArgs, ...contextArgs()], "comment on the pull request");
    },
    reviewThreads(number) {
      const result = prJson(["comments", numberArg(number), "--details"], "read pull request comments");
      if (!Object.hasOwn(result ?? {}, "comments") || (result.comments != null && !Array.isArray(result.comments))) {
        throw new Error("bkt returned invalid comment data");
      }
      return threadRows(result.comments ?? []);
    },
    replyToThread(number, commentId, text) {
      invoke(["pr", "comment", numberArg(number), "--parent", numberArg(commentId), "--text", text, ...repoArgs, ...contextArgs()], "reply to the comment");
    },
    resolveThread(number, threadId) {
      invoke(["pr", "comments", "resolve", numberArg(number), numberArg(threadId), ...repoArgs, ...contextArgs()], "resolve the comment thread");
    },
    user() {
      const user = api("/user", "read the signed-in user");
      if (!user?.uuid) throw new Error("bkt returned no signed-in Bitbucket user");
      return { id: userId(user), name: user.display_name };
    },
    identity() { return this.user().id; },
    mergeability(number) { return prJson(["mergeability", numberArg(number)], "read mergeability")?.mergeable; },
    changedFiles(number) {
      return paged(`${prPath(number)}/diffstat`, "read pull request files")
        .flatMap(file => [file.old?.path, file.new?.path].filter(Boolean));
    },
    ciStatus,
    mergePullRequest(number, { expectedHead, strategy, enqueue = false } = {}) {
      if (enqueue) throw new Error("Bitbucket Cloud uses a direct merge and has no bkt merge queue");
      if (strategy && !["merge_commit", "squash", "fast_forward"].includes(strategy)) throw new Error("Invalid Bitbucket Cloud merge strategy");
      const pr = pullRequest(number);
      if (!expectedHead || pr.headRefOid !== expectedHead) throw new Error("The Bitbucket pull request head changed or no expected head was supplied");
      if (pr.state !== "OPEN") throw new Error(`The Bitbucket pull request is ${pr.state}`);
      invoke(["pr", "merge", numberArg(number), "--close-source=false", ...repoArgs, ...contextArgs(),
        ...(strategy ? ["--strategy", strategy] : [])], "merge the pull request", 370_000);
      const merged = pullRequest(number);
      if (merged.headRefOid !== expectedHead) throw new Error("Bitbucket reported a different source head after the merge request");
      if (merged.state === "MERGED") return { state: "MERGED" };
      if (merged.state === "OPEN") return { state: "PENDING" };
      throw new Error(`Bitbucket PR #${number} is ${merged.state} after the merge request`);
    },
  };
}
