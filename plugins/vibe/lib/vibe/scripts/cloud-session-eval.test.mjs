import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { git, gitEnv, makeCheckout, makeHome } from "../../../skills/vibe/scripts/test-fixtures.mjs";
import { TOOL_REPO } from "./cloud-mutation-install.mjs";
import { cloudSessionTools } from "./cloud-outcome-test-fixture.mjs";
import { evalHalfCommand, isClaudeEvalCommand, SESSION_EVAL_REFUSED, sessionEvalRequestProblem, USER_MODEL_KEYS } from "./cloud-session-eval.mjs";
import { cloudToolModules } from "./cloud-tool-modules.mjs";
import { verifyCloudHostProtocol } from "./cloud-validation-environment.mjs";
import { runCloudHostPlan } from "./cloud-validation-host.mjs";
import { verifyPortableHost } from "./cloud-outcome-instruction.mjs";
import { validateValidationRequest } from "./cloud-worker.mjs";
import { githubRepository } from "./github-remote.mjs";

const REPOSITORY = githubRepository(TOOL_REPO);
const ARTIFACT = "vibe-nightly-half-claude.json";
const PASS = { exitCode: 0, stdoutTail: "ok", stderrTail: "", diagnosis: "" };
const LANE_USER = 65534;

/** A root cloud session: its own checkout, the lane checkout a setup call made from it, and an origin with its own main. */
function session(t) {
  const f = makeHome("vibe-session-eval-");
  t.after(f.cleanup);
  const checkout = path.join(f.root, "session");
  const { origin } = makeCheckout({ ...f, checkout, remoteUrl: TOOL_REPO });
  git(checkout, ["config", "--local", "--unset", `url.${origin}.insteadOf`], f.home);
  const inSession = (...args) => git(checkout, args, f.home);
  const commit = inSession("rev-parse", "HEAD");
  const target = path.join(f.root, "work", "checkout");
  mkdirSync(path.dirname(target));
  git(f.root, ["clone", "--quiet", checkout, target], f.home);
  const environment = { ...gitEnv(f.home), PATH: process.env.PATH, HOME: f.home, CLAUDE_CODE_REMOTE: "true",
    GITHUB_TOKEN: "session-github", AWS_SECRET_ACCESS_KEY: "session-aws", HTTPS_PROXY: "http://user:proxy-secret@proxy.invalid" };
  for (const name of [...USER_MODEL_KEYS, "GIT_CONFIG_PARAMETERS"]) delete environment[name];
  const started = [], fetched = [];
  const run = (command, args, options) => {
    if (command !== "git") {
      started.push({ command, args, options });
      return PASS;
    }
    if (args.includes("fetch")) fetched.push(args);
    // The origin is GitHub. Its fetch is served by the local repository.
    const child = spawnSync("git", args.map(word => word === "origin" && args.includes("fetch") ? origin : word), { ...options, encoding: "utf8" });
    return { exitCode: child.status ?? 1, stdoutTail: child.stdout, stderrTail: child.stderr };
  };
  const lane = { name: "nightly-claude", command: evalHalfCommand("claude", commit, ARTIFACT, ["example-case"]) };
  const start = (plan = {}, options = {}) => {
    const lanes = plan.lanes ?? [lane];
    const results = runCloudHostPlan({ checkout: target, directory: path.dirname(target), lanes, uid: 0, gid: 0, environment, run,
      provision: () => {}, provisioned: true, session: { checkout, plan: { commit, lanes, ...plan } }, ...options });
    return { results, evals: started.filter(({ args }) => args.includes("eval-cloud-half")) };
  };
  return { ...f, checkout, origin, target, commit, environment, started, fetched, lane, start, inSession, run };
}

/** The eval did not start as any user, and its result says why and what to do. */
function refused({ results, evals }, reason) {
  assert.deepEqual(evals, []);
  const result = results.at(-1);
  assert.equal(result.exitCode, null);
  assert.match(result.notRun, new RegExp(`^${SESSION_EVAL_REFUSED}: .*${reason.source}.*\\. [A-Z][^.]+\\.`));
}

test("the exact eval of a commit on main runs as the session's user with only the environment it needs", (t) => {
  const f = session(t);
  const { results: [result], evals } = f.start();
  assert.equal(result.exitCode, 0, result.notRun);
  assert.equal(evals.length, 1);
  const [{ command, args, options }] = evals;
  assert.equal([command, ...args].join(" "), f.lane.command);
  assert.deepEqual([options.uid, options.gid, options.cwd], [undefined, undefined, realpathSync(f.target)]);
  assert.equal(options.env.HOME, f.home);
  assert.equal(options.env.CLAUDE_CODE_REMOTE, "true", "the eval's own key guard recognizes the session by this name");
  const allowed = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "CLAUDE_CONFIG_DIR",
    "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "CLAUDE_CODE_REMOTE"]);
  assert.deepEqual(Object.keys(options.env).filter(name => !allowed.has(name)), []);
  assert.equal(f.fetched.length, 1, "main is fetched for this run");
  assert.equal(git(f.checkout, ["for-each-ref", "refs/vibe"], f.home), "", "the fetched main leaves no ref behind");
});

test("a commit that is not on main is refused, although this session's older main ref holds it", (t) => {
  const f = session(t);
  f.inSession("commit", "--quiet", "--allow-empty", "-m", "a branch commit");
  const commit = f.inSession("rev-parse", "HEAD");
  f.inSession("update-ref", "refs/remotes/origin/main", commit);
  git(f.target, ["fetch", "--quiet", "origin"], f.home);
  git(f.target, ["checkout", "--quiet", "--detach", commit], f.home);
  const lanes = [{ ...f.lane, command: evalHalfCommand("claude", commit, ARTIFACT, ["example-case"]) }];
  refused(f.start({ commit, lanes }), /not on main/);
});

test("an older commit of main is accepted from a shallow session checkout", (t) => {
  const f = session(t);
  const seed = path.join(f.root, "seed");
  git(f.root, ["clone", "--quiet", f.origin, seed], f.home);
  for (const name of ["second", "third"]) git(seed, ["commit", "--quiet", "--allow-empty", "-m", name], f.home);
  git(seed, ["push", "--quiet", "origin", "main"], f.home);
  const shallow = path.join(f.root, "shallow");
  git(f.root, ["clone", "--quiet", "--depth=1", `file://${f.origin}`, shallow], f.home);
  git(shallow, ["remote", "set-url", "origin", TOOL_REPO], f.home);
  git(shallow, ["fetch", "--quiet", "--depth=1", `file://${f.origin}`, f.commit], f.home);
  const lanes = [f.lane];
  const { results: [result] } = f.start({}, { session: { checkout: shallow, plan: { commit: f.commit, lanes } } });
  assert.equal(result.exitCode, 0, result.notRun);
});

test("a failed fetch of main is refused", (t) => {
  const f = session(t);
  rmSync(f.origin, { recursive: true });
  refused(f.start(), /could not be fetched/);
});

test("a commit changed in the command, in the lane checkout or in its files is refused", (t) => {
  const f = session(t);
  const command = evalHalfCommand("claude", "f".repeat(40), ARTIFACT, ["example-case"]);
  refused(f.start({ lanes: [{ ...f.lane, command }] }), /names another commit/);
  writeFileSync(path.join(f.target, "README.md"), "changed\n");
  refused(f.start(), /changed files/);
  git(f.target, ["checkout", "--quiet", "--", "README.md"], f.home);
  writeFileSync(path.join(f.target, ".git/info/exclude"), "node_modules\n");
  mkdirSync(path.join(f.target, "node_modules"));
  writeFileSync(path.join(f.target, "node_modules/planted.js"), "");
  refused(f.start(), /changed files/);
  rmSync(path.join(f.target, "node_modules"), { recursive: true });
  git(f.target, ["commit", "--quiet", "--allow-empty", "-m", "moved"], f.home);
  refused(f.start(), /checkout is at another commit/);
});

test("extra words, quotes, another order or an unchecked case name are refused, never run as the lane user", (t) => {
  const f = session(t);
  for (const command of [`${f.lane.command} --require=./x.mjs`, `${f.lane.command} example-case`, ` ${f.lane.command}`,
    f.lane.command.replace(" claude ", " 'claude' "), f.lane.command.replace("node ", "node --import=./x.mjs "),
    f.lane.command.replace("tools/vibe-bench", "./tools/vibe-bench"), f.lane.command.replace(ARTIFACT, "other.json"),
    f.lane.command.replace("eval-cloud-half claude", "eval-cloud-half --verbose claude")]) {
    refused(f.start({ lanes: [{ ...f.lane, command }] }), /not the exact Claude eval command/);
  }
  assert.deepEqual(f.started, []);
});

test("another repository is refused", (t) => {
  const f = session(t);
  f.inSession("remote", "set-url", "origin", "https://github.com/example/widgets.git");
  refused(f.start(), /another repository/);
  assert.deepEqual(f.fetched, []);
});

test("a second lane beside the eval still runs as the lane user, and the eval is refused", (t) => {
  const f = session(t);
  const run = f.start({ lanes: [{ name: "check", command: "node --version" }, f.lane] });
  refused(run, /only lane/);
  assert.deepEqual(f.started.map(({ command, options }) => [command, options.uid]), [["node", LANE_USER]]);
  assert.equal(f.started[0].options.env.HOME, path.join(path.dirname(realpathSync(f.target)), "home"));
});

test("a request that asks for the session's user gets nothing for it", (t) => {
  const f = session(t);
  const asks = { sessionUser: true, uid: 0, user: "session" };
  refused(f.start({ lanes: [{ ...f.lane, ...asks }] }), /sets sessionUser, uid, user/);
  refused(f.start({ lanes: [{ ...f.lane, docker: true }] }), /sets docker/);
  const { results: [ordinary] } = f.start({ lanes: [{ name: "check", command: "node --version", ...asks }], sessionUser: true });
  assert.equal(ordinary.runtime.uid, LANE_USER);
  assert.deepEqual(f.started.map(({ options }) => options.uid), [LANE_USER]);
});

test("a Codex eval stays a lane of the locked-down user, and a Claude eval is refused outside a Claude cloud session", (t) => {
  const f = session(t);
  const codex = { name: "nightly-codex", command: evalHalfCommand("codex", f.commit, "vibe-nightly-half-codex.json", ["example-case"]) };
  const { results: [result], evals } = f.start({ lanes: [codex] });
  assert.equal(result.runtime.uid, LANE_USER);
  assert.deepEqual(evals.map(({ options }) => [options.uid, options.env.HOME === f.home]), [[LANE_USER, false]]);
  f.started.length = 0;
  refused(f.start({ provider: "codex" }), /not a Claude cloud session/);
  refused(f.start({}, { environment: { ...f.environment, CLAUDE_CODE_REMOTE: "" } }), /not a Claude cloud session/);
  refused(f.start({}, { session: undefined }), /not a Claude cloud session/);
});

test("a user's own model key in the session is refused by name, and its value is never shown", (t) => {
  const f = session(t);
  for (const name of USER_MODEL_KEYS) {
    const run = f.start({}, { environment: { ...f.environment, [name]: "user-value" } });
    refused(run, new RegExp(`sets ${name}`));
    assert.doesNotMatch(JSON.stringify(run.results), /user-value/);
  }
});

test("the launching machine refuses an eval request the cloud host would refuse", () => {
  const commit = "a".repeat(40);
  const lane = { name: "nightly-claude", command: evalHalfCommand("claude", commit, ARTIFACT, ["--all"]), expectedMinutes: 40 };
  const problem = (change = {}, lanes = [lane]) => sessionEvalRequestProblem({ provider: "claude", repository: REPOSITORY, commit, lanes, ...change }, lanes);
  assert.equal(problem(), null);
  assert.equal(problem({}, [{ name: "check", command: "node --version", sessionUser: true }]), null, "every other request is untouched");
  assert.match(problem({}, [lane, { name: "check", command: "node --version" }]), /only lane/);
  assert.match(problem({}, [{ ...lane, sessionUser: true }]), /sets sessionUser/);
  assert.match(problem({ repository: "example/widgets" }), /another repository/);
  assert.match(problem({ commit: "b".repeat(40) }), /names another commit/);
  assert.match(problem({ provider: "codex" }), /not a Claude cloud session/);
  assert.match(problem({}, [{ ...lane, command: `${lane.command} extra-case` }]), /not the exact Claude eval command/);
  assert.equal(isClaudeEvalCommand(evalHalfCommand("codex", commit, ARTIFACT, ["claude"])), false);
});

test("a request is refused before launch when its eval is not alone, and a pinned host that predates the eval's user is refused", (t) => {
  const f = session(t);
  const request = { provider: "claude", model: "claude-sonnet-5-5", repository: REPOSITORY, worktree: f.checkout, branch: "main", commit: f.commit,
    lanes: [f.lane], resultArtifact: { path: ARTIFACT, branch: "fixture-results/claude" } };
  assert.equal(validateValidationRequest(request), request);
  assert.throws(() => validateValidationRequest({ ...request, lanes: [f.lane, { name: "check", command: "node --test a.test.mjs" }] }), /CLOUD_SESSION_EVAL_REFUSED: .*only lane/);
  assert.throws(() => validateValidationRequest({ ...request, lanes: [{ ...f.lane, sessionUser: true }] }), /sets sessionUser/);
  const tool = { commit: "c".repeat(40), ref: "refs/heads/main" };
  const read = (file, old) => {
    const source = readFileSync(new URL(path.basename(file), import.meta.url), "utf8");
    return old ? source.replace("export const HOST_SESSION_EVAL_PROTOCOL = 1;\n", "") : source;
  };
  for (const check of [
    (lanes, old) => verifyCloudHostProtocol(tool, lanes, { reporter: null, read: file => file.endsWith("provider.json") ? "{}" : read(file, old) }),
    (lanes, old) => verifyPortableHost({ ...request, runtimeTool: tool }, lanes, tool, (_, inspect) => inspect(file => read(file, old))),
  ]) {
    assert.ok(check([f.lane], false));
    assert.throws(() => check([f.lane], true), /CLOUD_HOST_TOOL_UNAVAILABLE: .*Claude eval as the session's signed-in user/);
    assert.ok(check([{ name: "check", command: "node --version" }], true), "other requests still use the older host");
  }
});

test("the runner's two calls keep an eval checkout away from the lane user's setup and copy its result", (t) => {
  const f = session(t);
  const bin = path.join(f.root, "bin");
  mkdirSync(bin);
  const run = (commit, install) => {
    cloudSessionTools(bin, { origin: f.origin, repository: REPOSITORY, verbs: "ls-remote|push|fetch" });
    const env = { ...f.environment, PATH: `${bin}${path.delimiter}${process.env.PATH}`, TMPDIR: path.join(realpathSync(f.root), "tmp"),
      GIT_CONFIG_COUNT: "0", GIT_CONFIG_GLOBAL: path.join(f.home, ".gitconfig") };
    const folder = path.join(f.root, `runner-${commit.slice(0, 8)}`);
    for (const directory of [env.TMPDIR, folder]) mkdirSync(directory, { recursive: true });
    for (const [name, source] of cloudToolModules(["cloud-validation-host.mjs"], file => readFileSync(new URL(file, import.meta.url), "utf8"))) {
      writeFileSync(path.join(folder, name), source);
    }
    const plan = { commit, lanes: [{ ...f.lane, command: evalHalfCommand("claude", commit, ARTIFACT, ["example-case"]) }], legacyPath: ARTIFACT, install };
    const linux = "data:text/javascript," + encodeURIComponent('Object.defineProperty(process, "platform", { value: "linux" })');
    const call = phase => spawnSync(process.execPath, ["--import", linux, path.join(folder, "cloud-validation-host.mjs"), phase], { cwd: f.checkout, env, encoding: "utf8" });
    const setup = call(JSON.stringify(plan));
    assert.equal(setup.status, 0, setup.stderr);
    const lanes = call("lanes");
    const directory = path.join(env.TMPDIR, "vibe-validation-" + createHash("sha256").update(JSON.stringify(plan)).digest("hex").slice(0, 16));
    assert.equal(existsSync(directory), false, "the runner removes its work folder");
    return lanes;
  };
  const cli = path.join(f.checkout, "tools/vibe-bench/src/cli.ts");
  mkdirSync(path.dirname(cli), { recursive: true });
  writeFileSync(cli, `import { writeFileSync } from "node:fs"; writeFileSync(process.argv[5], JSON.stringify({ home: process.env.HOME }));\n`);
  f.inSession("add", "tools");
  f.inSession("commit", "--quiet", "-m", "a fixture eval");
  const commit = f.inSession("rev-parse", "HEAD");
  const marker = path.join(f.root, "installed");
  const off = run(commit, `touch '${marker}'`);
  assert.match(off.stderr, new RegExp(`CLOUD_HOST_LANE_FAILED nightly-claude.*${SESSION_EVAL_REFUSED}.*not on main`));
  assert.equal(existsSync(path.join(f.checkout, ARTIFACT)), false);
  git(f.checkout, ["push", "--quiet", f.origin, "HEAD:main"], f.home);
  rmSync(path.join(f.root, `runner-${commit.slice(0, 8)}`), { recursive: true });
  const on = run(commit, `touch '${marker}'`);
  assert.equal(on.status, 0, on.stderr);
  assert.deepEqual(JSON.parse(readFileSync(path.join(f.checkout, ARTIFACT), "utf8")), { home: f.home });
  assert.equal(existsSync(marker), false, "the lane user's dependency install never writes into the eval's checkout");
});
