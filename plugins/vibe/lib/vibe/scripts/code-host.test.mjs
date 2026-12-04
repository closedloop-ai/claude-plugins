import assert from "node:assert/strict";
import { execFileSync, execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { codeHost, isBitbucketRemote, parseGitRemote, parsePullRequestUrl } from "./code-host.mjs";
import { prCreateGuard } from "../../../hooks/pr-create-guard.mjs";
import { mergeGuard } from "../../../hooks/merge-guard.mjs";
import { fullCiProblem } from "../../handoff/scripts/full-ci-check.mjs";
import { workspaceManifest, workspaceMembers, workspaceSelection } from "./repository-workspace.mjs";
import { startupFile } from "./startup-record.mjs";
import { gitEnv, isolatedVibeEnvironment, makeHome } from "../../../skills/vibe/scripts/test-fixtures.mjs";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const BB_SSH = "git@ssh.bitbucket.org:example-workspace/service-a.git";
const BB_WEB = "https://bitbucket.org/example-workspace/service-a/pull-requests/7";
const BB_PATH = "/2.0/repositories/example-workspace/service-a";
const repoArgs = ["--workspace", "example-workspace", "--repo", "service-a", "--context", "example"];
const auth = { hosts: [{ key: "cloud", kind: "cloud", base_url: "https://api.bitbucket.org/2.0" },
  { key: "dc", kind: "dc", base_url: "https://git.example.org" }],
  contexts: [{ name: "incorrect", host: "dc" }, { name: "example", host: "cloud", workspace: "example-workspace" }],
  active_context: "incorrect" };
const codeHostCli = fileURLToPath(new URL("../../../skills/vibe/scripts/code-host-cli.mjs", import.meta.url));

test("identifies HTTPS and SSH remotes, recognizes both PR URL shapes, and refuses unknown hosts", () => {
  for (const [origin, hostname] of [
    ["https://bitbucket.org/example-workspace/service-a.git", "bitbucket.org"],
    [BB_SSH, "ssh.bitbucket.org"],
    ["ssh.bitbucket.org:example-workspace/service-a.git", "ssh.bitbucket.org"],
    ["ssh://git@ssh.bitbucket.org/example-workspace/service-a.git", "ssh.bitbucket.org"],
    ["ssh://git@ssh.bitbucket.org:22/example-workspace/service-a.git", "ssh.bitbucket.org"],
  ]) {
    assert.equal(isBitbucketRemote(origin), true, origin);
    assert.deepEqual(parseGitRemote(origin), { kind: "bitbucket", hostname, repository: "example-workspace/service-a" });
  }
  for (const origin of ["git@bitbucket.org:example-workspace/service-a.git",
    "git@ssh.bitbucket.org.example.org:example-workspace/service-a.git", "git@altssh.bitbucket.org:example-workspace/service-a.git",
    "https://ssh.bitbucket.org/example-workspace/service-a.git"]) {
    assert.equal(isBitbucketRemote(origin), false, origin);
    assert.throws(() => parseGitRemote(origin), /Unsupported code host/);
  }
  assert.deepEqual(parseGitRemote("ssh://git@github.com/example-workspace/service-a.git"),
    { kind: "github", hostname: "github.com", repository: "example-workspace/service-a" });
  assert.equal(parsePullRequestUrl(BB_WEB + "?view=files").number, 7);
  assert.equal(parseGitRemote("https://github.com/example-workspace/.github.git").repository, "example-workspace/.github");
  assert.equal(parsePullRequestUrl("https://github.com/example-workspace/service-a/pull/9#issuecomment-5").kind, "github");
  assert.throws(() => codeHost({ remote: "https://user:secret@git.example.org/example-workspace/service-a" }),
    (error) => error.message.includes("git.example.org") && !error.message.includes("secret"));
  assert.throws(() => codeHost({ remote: "https://bitbucket.org/../service-a" }), /repository/i);
  assert.throws(() => parsePullRequestUrl("https://github.com.example.org/example-workspace/service-a/pull/9"), /github.com.example.org/);
});

test("GitHub adapter keeps the CLI, GraphQL, review reply, and queue commands", async () => {
  const calls = [];
  const checkout = { remote: "https://github.com/example-workspace/service-a.git", worktree: "/example-workspace/service-a" };
  const host = codeHost({ ...checkout, runGh(args, { cwd }) {
    calls.push(args);
    assert.equal(cwd, checkout.worktree);
    if (args[1] === "create") return "https://github.com/example-workspace/service-a/pull/9\n";
    if (args[1] === "checks") return JSON.stringify([{ name: "test", state: "SUCCESS" }]);
    if (args[1] === "graphql") return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [{
      id: "thread-1", isResolved: false, comments: { nodes: [{ databaseId: 41, author: { login: "reviewer" } }] },
    }] } } } } });
    return "";
  } });
  assert.equal(await host.openPullRequest({ title: "Example", bodyFile: "/tmp/body.md", source: "feature", destination: "main" }),
    "https://github.com/example-workspace/service-a/pull/9");
  assert.equal((await host.reviewThreads(9))[0].commentId, 41);
  assert.equal((await host.ciStatus({ pullRequest: 9 }))[0].state, "SUCCESS");
  await host.replyToThread(9, 41, "Fixed");
  await host.mergePullRequest(9, { enqueue: true, expectedHead: HEAD });
  assert.deepEqual(calls[0], ["pr", "create", "--repo", checkout.remote.split("github.com/")[1].replace(".git", ""),
    "--head", "feature", "--base", "main", "--title", "Example", "--body-file", "/tmp/body.md"]);
  assert.ok(calls.some((args) => args.includes("repos/example-workspace/service-a/pulls/9/comments/41/replies")));
  assert.ok(calls.at(-1).includes("--auto"));
  assert.ok(calls.at(-1).includes(HEAD));
});

for (const transport of ["fixture", "HTTP"]) test(`Bitbucket delegates delivery and reads exact-head CI data through fake bkt (${transport})`, async (t) => {
  const calls = [];
  const pr = {
    id: 7, state: "OPEN", links: { html: { href: BB_WEB } }, author: { uuid: "actor-1" },
    source: { branch: { name: "feature" }, commit: { hash: HEAD }, repository: { full_name: "example-workspace/service-a" } },
    destination: { branch: { name: "main" }, commit: { hash: OLD.slice(0, 12) } },
  };
  const pipeline = (hash, result, number) => ({
    build_number: number,
    target: { commit: { hash }, ref_name: "feature", selector: { type: "default" } },
    state: { name: "COMPLETED", result: { name: result } },
  });
  const fixture = `
const HEAD = ${JSON.stringify(HEAD)}, OLD = ${JSON.stringify(OLD)};
const pr = ${JSON.stringify(pr)};
const pipeline = ${pipeline.toString()};
function apiFixture(url) {
  const endpoint = url.pathname.replace(${JSON.stringify(BB_PATH)}, "").replace(/\\/$/, "");
  if (endpoint === "/refs/branches/feature") return { target: { hash: HEAD } };
  if (endpoint === "/commit/" + OLD.slice(0, 12)) return { hash: OLD };
  if (endpoint === "/pipelines" && !url.searchParams.has("page")) {
    if (url.searchParams.get("target.commit.hash") !== HEAD) throw new Error("missing exact commit filter");
    return { values: [pipeline(OLD, "SUCCESSFUL", 12), pipeline(HEAD, "FAILED", 10)],
      next: ${JSON.stringify(`https://api.bitbucket.org${BB_PATH}/pipelines/?page=2`)} };
  }
  if (endpoint === "/pipelines") return { values: [pipeline(HEAD, "SUCCESSFUL", 11)] };
  if (endpoint === "/commit/" + HEAD + "/statuses") return { values: [{ key: "external", state: "SUCCESSFUL" }] };
  if (endpoint === "/pullrequests" && url.searchParams.get("q") === 'state = "OPEN" AND source.branch.name = "feature"') {
    return { values: [{ ...pr, id: 8, source: { ...pr.source, repository: { full_name: "example-workspace/service-b" } } },
      { ...pr, id: 9, source: { ...pr.source, commit: { hash: OLD } } }, pr] };
  }
}
`;
  let httpOrigin = null;
  if (transport === "HTTP") {
    const apiFixture = new Function(`${fixture}\nreturn apiFixture;`)();
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, "http://localhost");
      calls.push(url);
      const data = apiFixture(url);
      res.writeHead(data ? 200 : 403).end(JSON.stringify(data ?? { error: "sensitive upstream content" }));
    });
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
    } catch (error) {
      if (!["EPERM", "EACCES"].includes(error.code) || process.env.VIBE_TEST_ALLOW_NO_LOOPBACK !== "1") throw error;
      t.skip("VIBE_TEST_ALLOW_NO_LOOPBACK=1 permits the denied loopback listener");
      return;
    }
    t.after(() => { server.closeAllConnections(); server.close(); });
    httpOrigin = `http://127.0.0.1:${server.address().port}/2.0`;
  }
  const dir = mkdtempSync(path.join(os.tmpdir(), "vibe-code-host-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "body.md"), "Example change", "utf8");
  writeFileSync(path.join(dir, "bkt"), `#!${process.execPath}
const assert = require("node:assert/strict");
const fs = require("node:fs");
const args = process.argv.slice(2);
const write = value => console.log(JSON.stringify(value));
const [group, command, id] = args;
${fixture}
const repoArgs = ${JSON.stringify(repoArgs)};
const f = ${JSON.stringify(path.join(dir, "calls.jsonl"))};
fs.appendFileSync(f, JSON.stringify(args) + "\\n");
if (group === "auth" && command === "status") {
  assert.deepEqual(args, ["auth", "status", "--json"]);
  write(${JSON.stringify(auth)});
} else if (group === "api") {
  assert.deepEqual(args, ["api", command, "--context", "example", "--json"]);
  const httpOrigin = ${JSON.stringify(httpOrigin)};
  if (httpOrigin) {
    fetch(httpOrigin + command).then(async res => {
      if (!res.ok) { console.error(res.status + " " + await res.text()); process.exitCode = 1; }
      else write(await res.json());
    });
  } else {
    const result = apiFixture(new URL("/2.0" + command, "https://api.bitbucket.org"));
    if (result) write(result);
    else { console.error("403 sensitive upstream content"); process.exitCode = 1; }
  }
} else if (command === "create") {
  assert.deepEqual(args, ["pr", "create", "--title", "Example", "--description", "Example change",
    "--source", "feature", "--target", "main", ...repoArgs, "--json"]);
  write({ id: pr.id, url: pr.links.html.href });
} else if (command === "list") write({ pull_requests: [pr] });
else if (command === "view" && id === "7") {
  assert.deepEqual(args, ["pr", "view", "7", ...repoArgs, "--json"]);
  if (fs.existsSync(f + ".merged")) pr.state = "MERGED";
  write({ pull_request: pr });
} else if (command === "comments" && id === "resolve") {
  assert.deepEqual(args, ["pr", "comments", "resolve", "7", "41", ...repoArgs]);
} else if (command === "edit") {
  assert.deepEqual(args, ["pr", "edit", "7", "--title", "Refresh", "--description", "Example change", ...repoArgs]);
} else if (command === "comments") write({ comments: [
  { id: 41, user: { uuid: "actor-2" }, content: { raw: "Consider a test" }, created_on: "2026-01-01" },
  { id: 42, parent: { id: 41 }, user: { uuid: "actor-1" }, created_on: "2026-01-02" },
] });
else if (command === "comment") {
  const expected = args[3] === "--parent" ? ["--parent", "41", "--text", "Fixed in the source branch"] : ["--text", "Evidence"];
  assert.deepEqual(args, ["pr", "comment", "7", ...expected, ...repoArgs]);
  write({ id: 43 });
} else if (command === "merge") {
  assert.deepEqual(args, ["pr", "merge", "7", "--close-source=false", ...repoArgs, "--strategy", "squash"]);
  if (fs.existsSync(f + ".pending")) console.log("Submitted");
  else { fs.writeFileSync(f + ".merged", ""); console.log("Merged"); }
}
else { console.error("403 sensitive upstream content"); process.exitCode = 1; }
`, { mode: 0o755 });
  const entry = new URL("./code-host.mjs", import.meta.url).href;
  const script = `
    import assert from "node:assert/strict";
    import { readFileSync, rmSync, writeFileSync } from "node:fs";
    import { codeHost } from ${JSON.stringify(entry)};
    const host = codeHost({ remote: ${JSON.stringify(BB_SSH)}, worktree: process.cwd(),
      runGh() { assert.fail("Bitbucket operations must never call gh"); } });
    assert.equal(host.openPullRequest({ title: "Example", bodyFile: "body.md", source: "feature", destination: "main", expectedHead: "${HEAD}" }), "${BB_WEB}");
    assert.deepEqual(host.openPullRequests().map(pr => pr.number), [7]);
    assert.equal(host.findOpenPullRequest("feature", "${HEAD}").number, 7);
    assert.equal(host.findOpenPullRequest("feature", "c".repeat(40)), null);
    host.editPullRequest(7, { title: "Refresh", bodyFile: "body.md" });
    host.commentPullRequest(7, "Evidence");
    host.verifySetup();
    assert.equal(host.reviewThreads(7)[0].lastAuthor, "actor-1");
    assert.equal(host.reviewThreads(7)[0].threadId, "41");
    host.replyToThread(7, 41, "Fixed in the source branch");
    host.resolveThread(7, 41);
    assert.deepEqual(host.ciStatus({ head: "${HEAD}", branch: "feature" }).map(({ name, state }) => [name, state]),
      [["external", "SUCCESS"], ["default", "SUCCESS"]]);
    assert.throws(() => host.mergePullRequest(7, { expectedHead: "${OLD}" }), /head changed/i);
    assert.throws(() => host.mergePullRequest(7, { expectedHead: "${HEAD}", strategy: "admin" }), /Invalid Bitbucket Cloud merge strategy/);
    writeFileSync("calls.jsonl.pending", "");
    assert.equal(host.mergePullRequest(7, { expectedHead: "${HEAD}", strategy: "squash" }).state, "PENDING");
    rmSync("calls.jsonl.pending");
    assert.equal(host.mergePullRequest(7, { expectedHead: "${HEAD}", strategy: "squash" }).state, "MERGED");
    assert.equal(host.findOpenPullRequest("feature", "${HEAD}"), null);
    assert.throws(() => host.pullRequest(8), error => /403/.test(error.message) && !error.message.includes("sensitive"));
    const commands = readFileSync("calls.jsonl", "utf8").trim().split("\\n").map(JSON.parse);
    assert.deepEqual(commands.filter(args => args[1] === "create" || args[1] === "edit" || args[1] === "comment"
      || args[2] === "resolve" || args[1] === "merge").map(args => args.slice(0, 3)),
      [["pr", "create", "--title"], ["pr", "edit", "7"], ["pr", "comment", "7"], ["pr", "comment", "7"],
       ["pr", "comments", "resolve"], ["pr", "merge", "7"], ["pr", "merge", "7"]]);
  `;
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
    cwd: dir, env: { ...process.env, PATH: dir },
  });
  if (httpOrigin) assert.ok(calls.some(url => url.searchParams.get("target.commit.hash") === HEAD));
});

test("Bitbucket setup failures identify install or sign-in without passing through CLI diagnostics", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "vibe-code-host-setup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = fileURLToPath(new URL("./code-host.mjs", import.meta.url));
  const script = `
    import assert from "node:assert/strict";
    import { codeHost } from ${JSON.stringify(entry)};
    const host = codeHost({ remote: "https://bitbucket.org/example-workspace/service-b" });
    assert.throws(() => host.verifySetup(), error => error.message.includes(process.argv[1]) && !error.message.includes("private diagnostic"));
  `;
  const opts = { cwd: dir, env: { ...process.env, PATH: dir }, stdio: "pipe" };
  execFileSync(process.execPath, ["--input-type=module", "-e", script, "brew install bitbucket-cli"], opts);
  writeFileSync(path.join(dir, "bkt"), '#!/bin/sh\nprintf "401 private diagnostic\\n" >&2\nexit 1\n', { mode: 0o755 });
  execFileSync(process.execPath, ["--input-type=module", "-e", script, "bkt auth login"], opts);
});

function git(root, ...args) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" } }).trim();
}

function checkout(root, repository, host) {
  mkdirSync(root);
  git(root, "init", "--quiet", "--initial-branch=main");
  git(root, "config", "user.email", "developer@example.org");
  git(root, "config", "user.name", "Example Developer");
  git(root, "remote", "add", "origin", `https://${host}/example-workspace/${repository}.git`);
  writeFileSync(path.join(root, "README.md"), "# Example service\n");
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", "Initial fixture");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(root, "switch", "--quiet", "-c", "feature");
}

test("workspace selects a changed repository and its downstream checks in dependency order", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "vibe-repository-workspace-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = path.join(dir, "service-a");
  const b = path.join(dir, "service-b");
  checkout(a, "service-a", "bitbucket.org");
  checkout(b, "service-b", "github.com");
  git(b, "config", `url.${dir}/mirror.git.insteadOf`, "https://github.com/example-workspace/service-b.git");
  writeFileSync(path.join(a, "bitbucket-pipelines.yml"), "definitions:\n  steps:\n    - step: &test\n        script: [npm test]\npipelines:\n  default:\n    - step: *test\n");
  git(a, "add", ".");
  git(a, "commit", "--quiet", "-m", "Add fixture pipeline");
  // Selection uses the committed pipeline even while the checkout contains a different file.
  writeFileSync(path.join(a, "bitbucket-pipelines.yml"), "working tree only");
  const file = path.join(dir, "workspace.json");
  const document = { version: 1, repositories: [
    { id: "b", checkout: "service-b", base: "origin/main", dependsOn: ["a"] },
    { id: "a", checkout: "service-a", base: "origin/main" },
  ] };
  writeFileSync(file, JSON.stringify(document));
  const result = workspaceSelection(workspaceManifest(a, file), { readWorkflow: () => ({ path: ".github/workflows/ci.yml" }) });
  assert.deepEqual(result.map(({ id, changed, selected }) => [id, changed, selected]), [["a", true, true], ["b", false, true]]);
  assert.deepEqual(result.map(({ checks }) => checks.path), ["bitbucket-pipelines.yml", ".github/workflows/ci.yml"]);
  const cli = fileURLToPath(new URL("../../../skills/vibe/scripts/code-host-cli.mjs", import.meta.url));
  const selected = JSON.parse(execFileSync(process.execPath, [cli, "workspace", "--worktree", a, "--workspace", file],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  assert.deepEqual(selected.repositories.filter(member => member.selected).map(member => member.id), ["a", "b"]);
  git(b, "remote", "set-url", "origin", "https://git.example.org/example-workspace/service-b.git");
  const enterprise = workspaceSelection(workspaceManifest(a, file), { readWorkflow: () => ({ path: ".github/workflows/ci.yml" }) });
  assert.equal(enterprise[1].checks.path, ".github/workflows/ci.yml");
  assert.throws(() => execFileSync(process.execPath, [cli, "view", "--worktree", b, "--pr", "7"], { stdio: "pipe" }), /git\.example\.org/);
  document.repositories[1].dependsOn = ["b"];
  assert.throws(() => workspaceMembers({ file, document }), /cycle/i);
  document.repositories[1].dependsOn = ["z"];
  assert.throws(() => workspaceMembers({ file, document }), /unknown workspace dependency z/i);
});

test("PR-time CI checks refuse missing or stale Pipelines evidence and accept the current branch pipeline", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "vibe-bitbucket-ci-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "site");
  checkout(repo, "service-a", "bitbucket.org");
  writeFileSync(path.join(repo, "bitbucket-pipelines.yml"), "pipelines:\n  default:\n    - step:\n        script: [npm test]\n  branches:\n    f*:\n      - step:\n          script: [npm test]\n    fea*:\n      - step:\n          script: [npm test]\n");
  git(repo, "add", ".");
  git(repo, "commit", "--quiet", "-m", "Add fixture pipeline");
  const head = git(repo, "rev-parse", "HEAD");
  const log = path.join(dir, "runs.json");
  const row = {
    build_number: 1, target: { commit: { hash: head }, ref_name: "feature", selector: { type: "branches", pattern: "fea*" } },
    state: { name: "COMPLETED", result: { name: "SUCCESSFUL" } },
  };
  writeFileSync(path.join(dir, "bkt"), `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "auth") console.log(JSON.stringify({
  hosts: [{ key: "cloud", kind: "cloud", base_url: "https://api.bitbucket.org/2.0" }],
  contexts: [{ name: "example", host: "cloud" }], active_context: "example"
}));
else if (JSON.stringify(args) === JSON.stringify(["api", "/repositories/example-workspace/service-a/pipelines?target.commit.hash=${head}",
  "--context", "example", "--json"])) console.log(require("fs").readFileSync(${JSON.stringify(log)}, "utf8"));
else process.exit(2);
`, { mode: 0o755 });
  const pathBefore = process.env.PATH;
  process.env.PATH = dir + path.delimiter + pathBefore;
  try {
    writeFileSync(log, JSON.stringify({ values: [
      { ...row, target: { ...row.target, commit: { hash: OLD } } },
      { ...row, target: { ...row.target, selector: { type: "default" } } },
      { ...row, target: { ...row.target, selector: { type: "branches", pattern: "f*" } } },
      { ...row, target: { ...row.target, ref_name: "other" } },
    ] }));
    assert.match(fullCiProblem(repo, head), /needs passing runs.*fea\*/);
    writeFileSync(log, JSON.stringify({ values: [row] }));
    assert.equal(fullCiProblem(repo, head), null);
  } finally {
    process.env.PATH = pathBefore;
  }
});

test("native Bitbucket publication and merge in a session use the guarded entry points", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "vibe-bkt-guards-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "service-a");
  checkout(repo, "service-a", "bitbucket.org");
  git(repo, "switch", "--quiet", "-c", "vibe/example");
  const event = command => ({ cwd: repo, tool_input: { command } });
  for (const command of ["bkt --context example pr create", "bkt pr -c example create", "bkt pr --json create"]) {
    assert.match(prCreateGuard(event(command)).reason, /env-ctl\.mjs pr/, command);
  }
  for (const command of ["bkt pr merge 7", "bkt pr -c example merge 7", "bkt pr --json merge 7",
    "bkt --context=example pr --format json merge 7"]) {
    assert.match(mergeGuard(event(command)).reason, /code-host-cli\.mjs merge/, command);
  }
  assert.equal(mergeGuard(event("bkt pr --context merge view 7")), null);
});

/** Strict subprocess fake. Each response is keyed by the entire argv, including the read scopes. */
function deliveryFixture(t, origin = BB_SSH) {
  const { root, home, cleanup } = makeHome("vibe-host-delivery-");
  t.after(cleanup);
  const repo = path.join(root, "service-a");
  checkout(repo, "service-a", "bitbucket.org");
  git(repo, "remote", "set-url", "origin", origin);
  const routes = path.join(root, "routes.json");
  const log = path.join(root, "calls.jsonl");
  const ghLog = path.join(root, "gh.log");
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "bkt"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const routes = JSON.parse(fs.readFileSync(${JSON.stringify(routes)}, "utf8"));
const log = ${JSON.stringify(log)};
const key = JSON.stringify(args);
const previous = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\\n").filter(line => line === key).length : 0;
fs.appendFileSync(log, key + "\\n");
const matches = routes.filter(([expected]) => JSON.stringify(expected) === key);
if (!matches.length) { console.error("Unexpected fake bkt argv", args); process.exit(90); }
const result = matches[Math.min(previous, matches.length - 1)][1];
if (result !== null) console.log(JSON.stringify(result));
`, { mode: 0o755 });
  writeFileSync(path.join(bin, "gh"), `#!/bin/sh\nprintf 'called\\n' >> "${ghLog}"\nexit 91\n`, { mode: 0o755 });
  const env = { ...isolatedVibeEnvironment(home, gitEnv(home)), PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    GIT_ALLOW_PROTOCOL: "file" };
  delete env.MERGE_AUTHOR_OK;
  delete env.VISUAL_QA_FINDINGS;
  const call = (program, args, options = {}) => spawnSync(process.execPath, [program, ...args],
    { cwd: root, env: { ...env, ...options.env }, encoding: "utf8" });
  return {
    root, home, repo, bin, env, call, ghLog,
    cli: (command, ...args) => call(codeHostCli, [command, "--worktree", repo, ...args]),
    configure(...entries) { rmSync(log, { force: true }); writeFileSync(routes, JSON.stringify([[["auth", "status", "--json"], auth], ...entries])); },
    calls: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(JSON.parse) : [],
  };
}

const api = (endpoint) => ["api", endpoint, "--context", "example", "--json"];
const prRead = (...args) => ["pr", ...args, ...repoArgs, "--json"];
const viewPr = prRead("view", "7");
const repositoryPath = "/repositories/example-workspace/service-a";
const prFixture = (head, branch = "feature", state = "OPEN", author = "actor-1") => ({
  id: 7, state, author: { uuid: author }, links: { html: { href: BB_WEB } },
  source: { branch: { name: branch }, commit: { hash: head }, repository: { full_name: "example-workspace/service-a" } },
  destination: { branch: { name: "main" } },
});

test("the merge CLI sends a GitHub checkout to the guarded gh entry even before looking up the PR", (t) => {
  const f = deliveryFixture(t);
  f.configure();
  for (const origin of ["https://github.com/example-workspace/service-a.git", "ssh://git@ssh.github.com:443/example-workspace/service-a.git",
    "/srv/git/service-a.git", "git@my-alias:example-workspace/service-a.git", "not a URL",
    "git@ssh.bitbucket.org.example.org:example-workspace/service-a.git"]) {
    git(f.repo, "remote", "set-url", "origin", origin);
    const result = f.cli("merge", "--pr", "7", "--head", HEAD, "--strategy", "admin");
    assert.equal(result.status, 1, origin);
    assert.match(result.stderr, /Use gh pr merge.*merge guard/, origin);
  }
  assert.deepEqual(f.calls(), []);
  assert.equal(existsSync(f.ghLog), false);
});

test("the review-threads CLI resolves a verified Bitbucket thread through the checkout's host", (t) => {
  const f = deliveryFixture(t);
  const script = fileURLToPath(new URL("../../../skills/handoff/scripts/review-threads.mjs", import.meta.url));
  const resultsFile = path.join(f.root, "results.json");
  const threadsFile = path.join(f.root, "threads.json");
  writeFileSync(resultsFile, JSON.stringify({ writer: "writer", threads: [{
    threadId: "41", commentId: 41, result: "fixed", fixingCommit: HEAD,
    verification: { by: "reviewer", verdict: "verified", evidence: "The source now rejects the invalid input." },
  }] }));
  writeFileSync(threadsFile, JSON.stringify([{ threadId: "41" }]));
  const resolve = ["pr", "comments", "resolve", "7", "41", ...repoArgs];
  f.configure([resolve, null]);

  const result = f.call(script, ["resolve", "--worktree", f.repo, "--pr", "7", "--results", resultsFile, "--threads", threadsFile]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, resolved: ["41"], replyOnly: [], problems: [] });
  assert.deepEqual(f.calls(), [["auth", "status", "--json"], resolve]);
  assert.equal(existsSync(f.ghLog), false);
});

test("the Bitbucket merge entry checks author, visual QA and exact-head CI, and verifies the result", (t) => {
  const f = deliveryFixture(t, "https://bitbucket.org/example-workspace/service-a.git");
  writeFileSync(path.join(f.repo, "bitbucket-pipelines.yml"), "pipelines:\n  default:\n    - step:\n        script: [npm test]\n");
  git(f.repo, "add", "bitbucket-pipelines.yml");
  git(f.repo, "commit", "-qm", "declare a pipeline");
  const head = git(f.repo, "rev-parse", "HEAD");
  const pipeline = api(`${repositoryPath}/pipelines?target.commit.hash=${head}`);
  const runs = { values: [{ build_number: 1, target: { commit: { hash: head }, ref_name: "feature", selector: { type: "default" } },
    state: { name: "COMPLETED", result: { name: "SUCCESSFUL" } } }] };
  const diff = api(`${repositoryPath}/pullrequests/7/diffstat`);
  const write = ["pr", "merge", "7", "--close-source=false", ...repoArgs];
  const open = [viewPr, { pull_request: prFixture(head) }];
  const user = [api("/user"), { uuid: "actor-1" }];
  const source = [diff, { values: [{ new: { path: "ui/button.js" } }] }];
  const merge = () => f.cli("merge", "--pr", "7", "--head", head);

  f.configure([viewPr, { pull_request: prFixture(OLD) }]);
  assert.match(merge().stderr, /head changed/);
  f.configure([viewPr, { pull_request: prFixture(head, "feature", "OPEN", "other-author") }], user);
  assert.match(merge().stderr, /belongs to other-author/);
  assert.ok(!f.calls().some((args) => args[1] === "merge"));

  const provider = path.join(f.root, "provider");
  mkdirSync(path.join(provider, "references"), { recursive: true });
  mkdirSync(path.join(provider, ".claude-plugin"));
  writeFileSync(path.join(provider, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "example-provider" }));
  writeFileSync(path.join(provider, "provider.json"), JSON.stringify({ vibeProvider: 1, name: "example-provider", references: "references",
    capabilities: { recipes: { needs: [] } }, data: { recipes: { areas: { ui: ["ui/"] } } } }));
  const session = path.join(f.repo, ".git", "vibe-session.json");
  const record = JSON.stringify({ status: "active", provider: { state: "bound", name: "example-provider", capabilities: ["recipes"], root: provider } });
  writeFileSync(session, record);
  f.configure(open, user, source);
  const ui = merge();
  assert.equal(ui.status, 1);
  assert.match(ui.stderr, /visual QA is required.*ui\/button\.js/);
  assert.ok(!f.calls().some((args) => args[1] === "merge"));
  rmSync(session);

  const conversation = "example-merge-conversation";
  const startup = startupFile(conversation, f.home);
  mkdirSync(path.dirname(startup), { recursive: true });
  writeFileSync(startup, record);
  f.configure(open, open, [viewPr, { pull_request: prFixture(head, "feature", "MERGED") }],
    user, source, [pipeline, runs], [write, null]);
  const conversationUi = f.call(codeHostCli, ["merge", "--worktree", f.repo, "--pr", "7", "--head", head],
    { env: { CODEX_THREAD_ID: conversation } });
  assert.equal(conversationUi.status, 1, conversationUi.stdout + conversationUi.stderr);
  assert.match(conversationUi.stderr, /visual QA is required.*ui\/button\.js/);
  assert.ok(!f.calls().some((args) => args[1] === "merge"));

  f.configure(open, user, source, [pipeline, { values: [] }]);
  const noCI = merge();
  assert.equal(noCI.status, 1);
  assert.match(noCI.stderr, /Pipelines needs passing runs/);
  assert.ok(!f.calls().some((args) => args[1] === "merge"));

  for (const [reportedHead, state, status, outcome] of [
    [head, "OPEN", 3, "PENDING"], [head, "MERGED", 0, "MERGED"], [OLD, "MERGED", 1, null],
  ]) {
    // The guard and adapter both inspect the PR before the single write.
    f.configure(open, open, [viewPr, { pull_request: prFixture(reportedHead, "feature", state) }], user, source, [pipeline, runs], [write, null]);
    const result = merge();
    assert.equal(result.status, status, result.stderr);
    if (outcome) assert.deepEqual(JSON.parse(result.stdout), { state: outcome });
    else assert.match(result.stderr, /different source head after the merge/);
    assert.deepEqual(f.calls().filter((args) => args[1] === "merge"), [write]);
  }
  assert.equal(existsSync(f.ghLog), false);
});

test("the Bitbucket shepherd inspects repository-scoped checks and stops for a review thread", (t) => {
  const f = deliveryFixture(t);
  const head = git(f.repo, "rev-parse", "HEAD");
  const checks = api(`${repositoryPath}/pipelines?target.commit.hash=${head}`);
  const statuses = api(`${repositoryPath}/commit/${head}/statuses`);
  const comments = prRead("comments", "7", "--details");
  f.configure([viewPr, { pull_request: prFixture(head) }], [prRead("mergeability", "7"), { mergeable: true }],
    [statuses, { values: [] }], [checks, { values: [] }], [api("/user"), { uuid: "actor-1" }],
    [comments, { comments: [{ id: 41, user: { uuid: "reviewer" } }] }]);
  const shepherd = fileURLToPath(new URL("../../../skills/vibe/scripts/shepherd.mjs", import.meta.url));
  const result = f.call(shepherd, ["--worktree", f.repo, "--pr", "7", "--max-polls", "1"]);
  assert.equal(result.status, 13, result.stderr || result.stdout);
  assert.deepEqual(JSON.parse(result.stdout), { event: "threads", head, unresolved: 1 });
  assert.deepEqual(f.calls().slice(1), [viewPr, prRead("mergeability", "7"), statuses, checks, api("/user"), comments]);
  assert.equal(existsSync(f.ghLog), false);
});

test("env-ctl publishes one Bitbucket PR, finds it on retry, and refreshes the body on the same PR", (t) => {
  const f = deliveryFixture(t);
  const script = fileURLToPath(new URL("../../../skills/vibe/scripts/env-ctl.mjs", import.meta.url));
  const commit = git(f.repo, "rev-parse", "HEAD");
  const body = "Delivery placement: unrelated: this is a standalone change.\n";
  const bodyFile = path.join(f.root, "pr-body.md");
  writeFileSync(bodyFile, body);
  const args = ["--worktree", f.repo, "--title", "Update example", "--body-file", bodyFile];
  const published = [api(`${repositoryPath}/refs/branches/feature`), { target: { hash: commit } }];
  const list = api(`${repositoryPath}/pullrequests?${new URLSearchParams({ q: 'state = "OPEN" AND source.branch.name = "feature"' })}`);
  const create = prRead("create", "--title", "Update example", "--description", body, "--source", "feature", "--target", "main");
  const publish = () => f.call(script, ["pr", ...args, "--branch", "feature", "--commit", commit, "--base", "origin/main"]);
  const sessionFile = path.join(f.repo, ".git", "vibe-session.json");
  writeFileSync(sessionFile, JSON.stringify({ branch: "feature", status: "active", provider: { state: "none" } }));
  f.configure(published, [list, { values: [] }]);
  const ungated = publish();
  assert.equal(ungated.status, 1, ungated.stdout);
  assert.match(JSON.parse(ungated.stdout).error, /handoff gate/i);
  assert.ok(!f.calls().some(argv => argv[1] === "create"));
  rmSync(sessionFile);

  f.configure(published, [list, { values: [] }], [create, { id: 7, url: BB_WEB }]);
  const result = publish();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual(JSON.parse(result.stdout), { status: "DONE", created: true, url: BB_WEB });
  assert.deepEqual(f.calls().filter(argv => argv[1] === "create"), [create]);

  const pr = prFixture(commit);
  f.configure(published, [list, { values: [pr] }], [viewPr, { pull_request: pr }]);
  const retry = publish();
  assert.equal(retry.status, 0, retry.stderr || retry.stdout);
  assert.deepEqual(JSON.parse(retry.stdout), { status: "DONE", created: false, url: BB_WEB, number: 7 });
  assert.deepEqual(f.calls().slice(1), [published[0], list, viewPr]);

  const edit = ["pr", "edit", "7", "--title", "Update example", "--description", body, ...repoArgs];
  f.configure([edit, null]);
  const refresh = f.call(script, ["pr-update", ...args, "--pr", "7"]);
  assert.equal(refresh.status, 0, refresh.stderr || refresh.stdout);
  assert.equal(JSON.parse(refresh.stdout).status, "DONE");
  assert.deepEqual(f.calls().slice(1), [edit]);
  assert.equal(existsSync(f.ghLog), false);
});

test("Bitbucket sessions look up the operator and register and recheck retirement on the same host", (t) => {
  const f = deliveryFixture(t);
  const bare = path.join(f.root, "origin.git");
  git(f.root, "init", "-q", "--bare", "--initial-branch=main", bare);
  git(f.repo, "config", `url.${bare}.insteadOf`, BB_SSH);
  git(f.repo, "push", "-q", "origin", "main");
  // The temp ledger has a deterministic process witness for the subprocess that owns its lock.
  writeFileSync(path.join(f.bin, "ps"), '#!/bin/sh\n[ "$1 $2 $3 $4" = "-o lstart=,command= -p $PPID" ] || exit 99\nprintf "%s\\n" "Thu Jan  1 00:00:00 2026 fixture"\n', { mode: 0o755 });
  const cli = fileURLToPath(new URL("../../../skills/vibe/scripts/vibe-sessions.mjs", import.meta.url));
  f.configure([api("/user"), { uuid: "{actor-1}", display_name: "Example Operator" }]);
  const start = f.call(cli, ["new", "--repo", f.repo, "--slug", "example", "--summary", "Update example"]);
  assert.equal(start.status, 0, start.stderr || start.stdout);
  const { session } = JSON.parse(start.stdout);
  assert.deepEqual(session.operator, { id: "actor-1", email: "developer@example.org", name: "Example Operator" });
  assert.deepEqual(f.calls().slice(1), [api("/user")]);
  const { worktree, branch } = session;
  const head = git(worktree, "rev-parse", "HEAD");
  git(worktree, "push", "-q", "origin", "HEAD");
  const open = [viewPr, { pull_request: prFixture(head, branch) }];
  f.configure(open);
  const touch = f.call(cli, ["touch", "--worktree", worktree, "--status", "handed-off", "--pr-repo", "example-workspace/service-a",
    "--pr-number", "7", "--pr-head", head]);
  assert.equal(touch.status, 0, touch.stderr || touch.stdout);
  const updated = JSON.parse(touch.stdout).session;
  assert.equal(updated.retirementWarning, undefined);
  assert.deepEqual(updated.pullRequest, { repo: "example-workspace/service-a", number: 7, head, host: "bitbucket" });
  assert.deepEqual(f.calls().slice(1), [viewPr]);
  const records = path.join(f.home, ".codex", "vibe", "cleanup", "records");
  const [record] = readdirSync(records);
  assert.deepEqual(JSON.parse(readFileSync(path.join(records, record), "utf8")).pr, { ...updated.pullRequest, branch });

  const ownedCleanup = new URL("./owned-cleanup.mjs", import.meta.url).href;
  const retire = () => f.call("--input-type=module", ["-e", `
    import { sweepOwnedCleanups } from ${JSON.stringify(ownedCleanup)};
    console.log(JSON.stringify(await sweepOwnedCleanups({ record: ${JSON.stringify(`records/${record}`)}, processCwds: () => [] })));
  `]);
  f.configure(open);
  const wait = retire();
  assert.equal(wait.status, 0, wait.stderr || wait.stdout);
  assert.match(wait.stdout, /PR remains open/);
  assert.equal(existsSync(worktree), true);
  f.configure([viewPr, { pull_request: prFixture(head, branch, "MERGED") }]);
  const merged = retire();
  assert.equal(merged.status, 0, merged.stderr || merged.stdout);
  assert.deepEqual(JSON.parse(merged.stdout), { removed: [worktree], leftover: [] });
  assert.deepEqual(f.calls().filter(argv => argv[1] === "view"), [viewPr, viewPr]);
  assert.equal(existsSync(f.ghLog), false);
});
