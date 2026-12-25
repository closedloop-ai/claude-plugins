#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import path from "node:path";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { bitbucketMergeProblem } from "../../../hooks/merge-guard.mjs";
import { checkoutBitbucket, checkoutOrigin, codeHost, isBitbucketRemote, parsePullRequestUrl } from "../../../lib/vibe/scripts/code-host.mjs";
import { hostCiDefinition } from "../../../lib/vibe/scripts/bitbucket-ci.mjs";
import { workspaceManifest, workspaceSelection } from "../../../lib/vibe/scripts/repository-workspace.mjs";
import { declaredWorkflowLanes } from "../../../lib/handoff/scripts/full-ci-check.mjs";

const { positionals: [command], values } = parseArgs({ allowPositionals: true, options: {
  worktree: { type: "string" }, workspace: { type: "string" }, pr: { type: "string" }, comment: { type: "string" },
  "body-file": { type: "string" }, head: { type: "string" }, branch: { type: "string" },
  strategy: { type: "string" }, findings: { type: "string" },
} });

const worktree = path.resolve(values.worktree ?? process.cwd());
const git = (...args) => execFileSync("git", ["-C", worktree, ...args],
  { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim();

function prNumber(host) {
  if (/^\d+$/.test(values.pr ?? "") && Number.isSafeInteger(Number(values.pr)) && Number(values.pr) > 0) return Number(values.pr);
  const target = parsePullRequestUrl(values.pr);
  if (target.kind !== host.kind || target.repository.toLowerCase() !== host.repository.toLowerCase()) {
    throw new Error("The pull request belongs to a different repository from the checkout");
  }
  return target.number;
}

function required(name) {
  const value = values[name];
  if (!value?.trim()) throw new Error(`--${name} is required`);
  return value;
}

function run() {
  if (command === "workspace") {
    const manifest = workspaceManifest(worktree, values.workspace);
    return { configured: Boolean(manifest), repositories: manifest ? workspaceSelection(manifest, { readWorkflow: declaredWorkflowLanes }) : [] };
  }
  if (command === "detect") return { kind: isBitbucketRemote(checkoutOrigin(worktree)) ? "bitbucket" : "github" };
  const bitbucket = command === "merge" ? checkoutBitbucket(worktree) : null;
  if (command === "merge" && !bitbucket) throw new Error("Use gh pr merge for GitHub so the merge guard can check the request");
  const host = bitbucket ?? codeHost({ worktree });
  if (command === "setup") {
    host.verifySetup?.();
    return { host: host.hostname, repository: host.repository };
  }
  if (command === "ci") {
    const pr = values.pr ? prNumber(host) : null;
    const info = pr ? host.pullRequest(pr) : null;
    const head = info?.headRefOid ?? values.head ?? git("rev-parse", "--verify", "HEAD^{commit}");
    if (!/^[a-f0-9]{40}$/.test(head)) throw new Error("CI status requires a full commit SHA");
    const branch = info?.headRefName ?? values.branch ?? git("branch", "--show-current");
    return { head, branch, definition: hostCiDefinition(host.kind, worktree, head, declaredWorkflowLanes),
      checks: host.ciStatus({ pullRequest: pr, head, branch }) };
  }
  if (!["view", "threads", "comment", "reply", "merge"].includes(command)) {
    throw new Error("Use detect, setup, workspace, view, threads, comment, reply, ci or merge. Publish with env-ctl.mjs pr");
  }
  const number = prNumber(host);
  if (command === "view") return { pullRequest: host.pullRequest(number) };
  if (command === "threads") return { threads: host.reviewThreads(number) };
  if (command === "reply") {
    const comment = required("comment");
    if (!/^\d+$/.test(comment)) throw new Error("A numeric comment ID is required");
    host.replyToThread(number, comment, readFileSync(required("body-file"), "utf8"));
    return { replied: true };
  }
  if (command === "comment") {
    host.commentPullRequest(number, readFileSync(required("body-file"), "utf8"));
    return { commented: true };
  }
  const expectedHead = required("head");
  if (!/^[a-f0-9]{40}$/.test(expectedHead)) throw new Error("--head must be the verified full commit SHA");
  const findings = values.findings ?? process.env.VISUAL_QA_FINDINGS;
  let warning;
  const refusal = bitbucketMergeProblem(host, { worktree, number, expectedHead, findings, warn: line => { warning = line; } });
  if (refusal) throw new Error(refusal);
  return { ...host.mergePullRequest(number, { expectedHead, strategy: values.strategy }), ...(warning ? { warning } : {}) };
}

try {
  const result = run();
  console.log(JSON.stringify(result));
  if (command === "merge" && result.state === "PENDING") process.exitCode = 3;
}
catch (error) { console.error(error.message.split("\n")[0]); process.exitCode = 1; }
