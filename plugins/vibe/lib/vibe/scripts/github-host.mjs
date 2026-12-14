import { execFileSync } from "node:child_process";
import { capturedJson } from "./captured-json.mjs";

const REVIEW_QUERY = "query($o:String!,$n:String!,$p:Int!){repository(owner:$o,name:$n){pullRequest(number:$p){reviewThreads(first:100){nodes{id isResolved comments(first:1){nodes{databaseId author{login} createdAt}} latest:comments(last:1){nodes{author{login}}}}}}}}";

/** Construct GitHub operations using the existing CLI and review GraphQL contract. */
export function githubHost({ worktree, repository, runGh }) {
  const run = runGh ?? ((args, { cwd }) => execFileSync("gh", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 }));
  const call = args => run(args, { cwd: worktree });
  const json = args => capturedJson(call(args));
  const [owner, name] = repository.split("/");
  const pullArgs = ["--repo", repository];
  return {
    openPullRequest({ title, bodyFile, source, destination, draft = false }) {
      return call(["pr", "create", ...pullArgs, ...(source ? ["--head", source] : []),
        ...(destination ? ["--base", destination] : []), "--title", title, "--body-file", bodyFile, ...(draft ? ["--draft"] : [])]).trim().split("\n").at(-1);
    },
    pullRequest(number, fields = "number,url,state,author,headRefName,headRefOid,baseRefName,mergeable,statusCheckRollup") {
      return json(["pr", "view", String(number), ...pullArgs, "--json", fields]);
    },
    reviewThreads(number) {
      const result = json(["api", "graphql", "-f", `query=${REVIEW_QUERY}`, "-F", `o=${owner}`, "-F", `n=${name}`, "-F", `p=${number}`]);
      const nodes = result?.data?.repository?.pullRequest?.reviewThreads?.nodes;
      if (!Array.isArray(nodes)) throw new Error("gh could not read the review threads");
      return nodes.map(node => {
        const first = node?.comments?.nodes?.[0];
        return { threadId: node?.id, commentId: first?.databaseId, resolved: node?.isResolved === true,
          opener: first?.author?.login ?? null, lastAuthor: node?.latest?.nodes?.[0]?.author?.login ?? first?.author?.login ?? null,
          createdAt: first?.createdAt ?? null };
      });
    },
    commentPullRequest(number, text) {
      call(["pr", "comment", String(number), ...pullArgs, "--body", text]);
    },
    replyToThread(number, commentId, text) {
      call(["api", `repos/${repository}/pulls/${number}/comments/${commentId}/replies`, "-f", `body=${text}`]);
    },
    resolveThread(_number, threadId) {
      call(["api", "graphql", "-f", "query=mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id}}}", "-f", `id=${threadId}`]);
    },
    identity() { return call(["api", "user", "-q", ".login"]).trim(); },
    ciStatus({ pullRequest, head }) {
      if (pullRequest) {
        try { return json(["pr", "checks", String(pullRequest), ...pullArgs, "--json", "name,state,link"]); }
        catch (error) {
          if (![1, 8].includes(error.status) || !error.stdout?.trim()) throw error;
          return capturedJson(error.stdout);
        }
      }
      return json(["api", `repos/${repository}/commits/${head}/check-runs`]).check_runs.map(check => ({
        name: check.name, state: (check.conclusion ?? check.status).toUpperCase(), url: check.html_url,
      }));
    },
    mergePullRequest(number, { enqueue = false, expectedHead, strategy } = {}) {
      if (strategy && !["merge", "squash", "rebase"].includes(strategy)) throw new Error("Invalid GitHub merge strategy");
      call(["pr", "merge", String(number), ...pullArgs, ...(strategy ? [`--${strategy}`] : []),
        ...(enqueue ? ["--auto"] : []), ...(expectedHead ? ["--match-head-commit", expectedHead] : [])]);
      if (enqueue) return { state: "ENQUEUED" };
      const result = json(["pr", "view", String(number), ...pullArgs, "--json", "state,headRefOid"]);
      if (expectedHead && result.headRefOid !== expectedHead) throw new Error("GitHub reported a different source head after the merge request");
      return { state: result.state === "MERGED" ? "MERGED" : "PENDING" };
    },
  };
}
