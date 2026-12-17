// Reads a pull request's review threads through `gh api graphql`, for the
// fleet board (unresolved human threads on a slow writer) and the writer's
// shepherd reports every unresolved thread.

import { capturedJson } from "../../../lib/vibe/scripts/captured-json.mjs";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const QUERY = "query($o:String!,$n:String!,$p:Int!){repository(owner:$o,name:$n){pullRequest(number:$p){reviewThreads(first:100){nodes{isResolved comments(first:1){nodes{author{login} createdAt}} latest:comments(last:1){nodes{author{login}}}}}}}}";

/** Each thread as `{ resolved, opener, lastAuthor, createdAt }`, or null when gh cannot answer. */
export function readThreads(repo, pr, gh = "gh") {
  const [owner, name] = repo.split("/");
  try {
    const out = execFileSync(gh, ["api", "graphql", "-f", `query=${QUERY}`, "-F", `o=${owner}`, "-F", `n=${name}`, "-F", `p=${pr}`],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 });
    const nodes = capturedJson(out)?.data?.repository?.pullRequest?.reviewThreads?.nodes;
    if (!Array.isArray(nodes)) return null;
    return nodes.map((node) => ({
      resolved: node?.isResolved === true,
      opener: node?.comments?.nodes?.[0]?.author?.login ?? null,
      lastAuthor: node?.latest?.nodes?.[0]?.author?.login ?? node?.comments?.nodes?.[0]?.author?.login ?? null,
      createdAt: node?.comments?.nodes?.[0]?.createdAt ?? null,
    }));
  } catch {
    return null;
  }
}

const REVIEW = "submittedAt commit{oid}";
const COMMENT = "author{login __typename} createdAt publishedAt databaseId url body path line originalLine viewerDidAuthor originalCommit{oid} pullRequestReview{" + REVIEW + "}";
const DETAILS = "reviewThreads(first:50,after:$cursor){pageInfo{hasNextPage endCursor} nodes{id isResolved comments(first:1){nodes{" + COMMENT + "}} latest:comments(last:1){nodes{author{login __typename} body viewerDidAuthor}}}}";

/** Assign round numbers from the first review of each head, including resolved threads and reviews without comments. */
export function reviewRounds(threads, reviews) {
  const opened = threads.map(thread => thread.comments?.nodes?.[0]);
  const events = [...reviews.map(review => [review.commit?.oid, review.submittedAt]),
    ...opened.map(comment => [comment?.pullRequestReview?.commit?.oid ?? comment?.originalCommit?.oid,
      comment?.pullRequestReview?.submittedAt ?? comment?.publishedAt ?? comment?.createdAt])];
  const heads = new Map();
  for (const [head] of events.filter(([head, at]) => /^[a-f0-9]{40}$/.test(head ?? "") && Number.isFinite(Date.parse(at)))
    .sort((a, b) => Date.parse(a[1]) - Date.parse(b[1]))) {
    if (!heads.has(head)) heads.set(head, heads.size + 1);
  }
  return threads.flatMap((thread, index) => {
    const comment = opened[index];
    if (!comment) return [];
    const latest = thread.latest?.nodes?.[0];
    const author = comment.author?.login ?? null;
    const head = comment.pullRequestReview?.commit?.oid ?? comment.originalCommit?.oid ?? null;
    return [{ threadId: thread.id, commentId: comment.databaseId, resolved: thread.isResolved === true, author,
      path: comment.path, line: comment.originalLine ?? comment.line, url: comment.url, text: comment.body, head,
      round: heads.get(head) ?? null,
      ...(comment.author?.__typename === "Bot" ? { source: "bot" } : {}),
      awaitingReply: Boolean(latest?.author?.login && latest.author.login !== author && latest.author.__typename !== "Bot"),
      ...(latest?.viewerDidAuthor ? { ownReply: latest.body } : {}) }];
  });
}

/** Advise on the chosen disposition before the writer commits; publishing still verifies the fixing commit. */
export function suggestedReviewResult(thread, { alreadyFixed, targetedTestsPassed } = {}) {
  if (alreadyFixed === true && targetedTestsPassed === true) return "fixed";
  return thread.round > 1 ? "deferred" : null;
}

/** Shared history for handoff and takeover. Keep the basic watcher read lightweight. */
export function readReviewHistory(repo, pr, { gh = "gh", run = execFileSync } = {}) {
  const [owner, name] = repo.split("/");
  const read = (field, selection) => {
    const query = `query($o:String!,$n:String!,$p:Int!,$cursor:String){repository(owner:$o,name:$n){pullRequest(number:$p){${selection}}}}`;
    const nodes = [];
    const seen = new Set();
    let cursor;
    for (;;) {
      const args = ["api", "graphql", "-f", `query=${query}`, "-f", `o=${owner}`, "-f", `n=${name}`, "-F", `p=${pr}`];
      if (cursor) args.push("-f", `cursor=${cursor}`);
      const page = capturedJson(run(gh, args, { encoding: "utf8", timeout: 30_000 }))?.data?.repository?.pullRequest?.[field];
      if (!Array.isArray(page?.nodes) || !page.pageInfo) throw new Error("GitHub did not return the review history");
      nodes.push(...page.nodes);
      if (!page.pageInfo.hasNextPage) return nodes;
      cursor = page.pageInfo.endCursor;
      if (!cursor || seen.has(cursor)) throw new Error("GitHub did not return the next review page");
      seen.add(cursor);
    }
  };
  const threads = read("reviewThreads", DETAILS);
  const reviews = read("reviews", "reviews(first:100,after:$cursor){pageInfo{hasNextPage endCursor} nodes{" + REVIEW + "}}");
  return reviewRounds(threads, reviews);
}

if (isEntryPoint(import.meta.url)) {
  const { values } = parseArgs({ options: { repo: { type: "string" }, pr: { type: "string" }, evidence: { type: "string" } } });
  try {
    if (!values.repo || !values.pr) throw new Error("Pass --repo OWNER/REPO --pr NUMBER to read review rounds.");
    const evidence = values.evidence ? JSON.parse(readFileSync(values.evidence, "utf8")) : {};
    const threads = readReviewHistory(values.repo, Number(values.pr)).map(thread => ({
      ...thread, suggestedResult: suggestedReviewResult(thread, evidence?.[thread.threadId]),
    }));
    console.log(JSON.stringify({ threads }));
  } catch (error) {
    console.log(JSON.stringify({ threads: [], warning: error.message }));
  }
}
