import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { git, gitEnv, makeCheckout, makeHome } from "../../../../vibe/skills/vibe/scripts/test-fixtures.mjs";
import { checkCloudcheckRequest, prepareCloudcheckProof } from "./cloudcheck-proof.mjs";
import { NO_EXECUTOR } from "./cloud-routines.mjs";
import { validateCommit } from "./cloud-worker.mjs";

const SHA = "a123456789abcdefa123456789abcdefa1234567";
const DIGEST = "d".repeat(64);
const OTHER = "b".repeat(40);

function fixture(t) {
  const f = makeHome("vibe-cloudcheck-proof-");
  t.after(f.cleanup);
  const refs = new Map();
  const operations = [];
  let pushFailed = false;
  let pushMismatch = false;
  const read = (_, args) => {
    operations.push(args);
    if (args[0] === "rev-parse") return args[3].split("^")[0];
    if (args[0] === "ls-remote") return refs.has(args[3]) ? `${refs.get(args[3])}\t${args[3]}\n` : "";
    if (args[0] === "push") {
      if (pushFailed) throw new Error("proof push failed");
      const [commit, ref] = args[2].split(":");
      refs.set(ref, pushMismatch ? OTHER : commit);
      return "";
    }
    assert.fail("unrelated operation: " + args[0]);
  };
  return { ref: (key = DIGEST) => `refs/heads/cloudcheck/vibe-${key}-${SHA}`, refs, operations,
    failPush: () => { pushFailed = true; }, mismatchAfterPush: () => { pushMismatch = true; },
    prepare: (overrides = {}) => prepareCloudcheckProof({ worktree: f.root, commit: SHA, key: DIGEST, gitDir: f.root, git: read, ...overrides }) };
}

test("ISS-14476 zsh colon modifier loses the literal refspec, and argv keeps it exact and auditable", (t) => {
  const f = fixture(t);
  const old = spawnSync("/bin/zsh", ["-fc", 'C=$1; print -r -- "$C:refs/heads/old"','_',SHA], { encoding: "utf8" });
  assert.notEqual(old.stdout.trim(), `${SHA}:refs/heads/old`);
  const proof = f.prepare();
  assert.equal(proof.ref, f.ref());
  assert.equal(proof.commit, SHA);
  assert.deepEqual(f.operations.filter(([command]) => command === "push"), [["push", "origin", `${SHA}:${proof.ref}`]]);
  assert.equal(f.refs.get(proof.ref), SHA);
  assert.deepEqual(f.prepare(), proof);
  assert.equal(f.operations.filter(([command]) => command === "push").length, 1);
  assert.ok(!f.operations.flat().some((arg) => /force|delete/.test(arg)));
});

test("ISS-14476 stale and moved refs, local short SHA and failed proof pushes fail closed", (t) => {
  const f = fixture(t);
  f.refs.set(f.ref(), OTHER);
  assert.throws(f.prepare, /left intact/);
  assert.equal(f.refs.get(f.ref()), OTHER);
  assert.ok(!f.operations.some(([command]) => command === "push"));
  assert.throws(() => f.prepare({ commit: "1234567" }), /full local commit/);
  assert.throws(() => checkCloudcheckRequest({ branch: "cloudcheck/handmade" }), /validate owns the immutable/);
  const failing = fixture(t);
  failing.failPush();
  assert.throws(failing.prepare, /proof push failed/);
  const after = fixture(t);
  after.mismatchAfterPush();
  assert.throws(after.prepare, /did not verify at the full requested SHA/);
});

test("ISS-14476 same requests reuse one immutable ref and different requests never share it", async (t) => {
  const f = fixture(t);
  const different = "1".repeat(64);
  const [a, b, c] = await Promise.all([Promise.resolve().then(f.prepare), Promise.resolve().then(f.prepare),
    Promise.resolve().then(() => f.prepare({ key: different }))]);
  assert.deepEqual(a, b);
  assert.notEqual(a.ref, c.ref);
  assert.equal(f.refs.size, 2);
  assert.equal(f.operations.filter(([command]) => command === "push").length, 2);
});

test("ISS-14476 validate refuses to create or run a routine before the exact proof ref verified", async (t) => {
  const f = makeHome("vibe-cloudcheck-start-");
  t.after(f.cleanup);
  const worktree = path.join(f.root, "checkout");
  const repository = "closedloop-ai/claude-plugins";
  makeCheckout({ ...f, checkout: worktree, remoteUrl: `https://github.com/${repository}.git` });
  const commit = git(worktree, ["rev-parse", "HEAD"], f.home);
  const request = { branch: "feature", worktree, repository, commit, provider: "claude", model: "claude-sonnet-5-5",
    cloudProof: true, claudeEnvironment: "env_01Proof", lanes: [{ name: "unit", command: "node --test example.test.mjs" }] };
  const operations = [];
  const proofGit = (_, args) => {
    operations.push(args);
    if (args[0] === "rev-parse") return commit;
    if (args[0] === "ls-remote") return `${OTHER}\t${args[3]}`;
    assert.fail("The mismatch should suppress the attempted push");
  };
  const remoteCalls = [];
  const remote = (action) => { remoteCalls.push(action); assert.fail("cloud operation should wait for proof"); };
  await assert.rejects(() => validateCommit(request, { home: f.home, remote, executor: NO_EXECUTOR, proofGit }), /left intact/);
  assert.deepEqual(operations.map((args) => args[0]), ["rev-parse", "ls-remote"]);
  assert.deepEqual(remoteCalls, []);
});

test("a proof record owned by another request refuses, a malformed ls-remote reply refuses, and the verified record is retained", async (t) => {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const f = fixture(t);
  const own = makeHome("vibe-cloudcheck-record-");
  t.after(own.cleanup);
  const file = path.join(own.root, "vibe-cloudcheck", DIGEST + ".json");
  f.prepare({ gitDir: own.root });
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.commit, SHA);
  assert.match(saved.verifiedAt, /^\d{4}-\d{2}-\d{2}T/, "the verified proof is retained as audit evidence");
  writeFileSync(file, JSON.stringify({ ...saved, requestDigest: "e".repeat(64) }));
  assert.throws(() => f.prepare({ gitDir: own.root }), /local proof ownership belongs to another request or commit/);
  const malformed = (reply) => () => prepareCloudcheckProof({ worktree: own.root, commit: SHA, key: "f".repeat(64), gitDir: own.root,
    git: (_, args) => args[0] === "rev-parse" ? SHA : args[0] === "ls-remote" ? reply : assert.fail("no push after a malformed reply") });
  const ref = "refs/heads/cloudcheck/vibe-" + "f".repeat(64) + "-" + SHA;
  for (const reply of [`${SHA}\t${ref}\n${SHA}\t${ref}\n`, `${SHA.slice(0, 12)}\t${ref}\n`, `${SHA}\trefs/heads/other\n`, `${SHA}\t${ref}\textra\n`]) {
    assert.throws(malformed(reply), /origin did not return one full SHA/, JSON.stringify(reply));
  }
});

test("the proof push gives a repository hook more than the ordinary command budget", (t) => {
  const f = fixture(t);
  f.prepare({ git: (_, argv, options) => {
    if (argv[0] === "rev-parse") return SHA;
    if (argv[0] === "ls-remote") return f.refs.has(f.ref()) ? `${SHA}\t${f.ref()}` : "";
    assert.ok(options?.timeout > 90_000);
    assert.deepEqual(argv, ["push", "origin", `${SHA}:${f.ref()}`]);
    f.refs.set(f.ref(), SHA);
    return "";
  } });
});

test("a real proof push waits for the repository pre-push hook beyond the ordinary budget", (t) => {
  const f = makeHome("proof-push-real-hook-");
  t.after(f.cleanup);
  const { checkout } = makeCheckout({ ...f, checkout: path.join(f.root, "checkout"),
    remoteUrl: "https://github.com/example/ceramics.git" });
  const commit = git(checkout, ["rev-parse", "HEAD"], f.home);
  const gitDir = git(checkout, ["rev-parse", "--absolute-git-dir"], f.home);
  const marker = path.join(gitDir, "hook-completed");
  writeFileSync(path.join(gitDir, "hooks", "pre-push"), '#!/bin/sh\nsleep 2\ntouch "$(git rev-parse --absolute-git-dir)/hook-completed"\n', { mode: 0o755 });
  const proof = prepareCloudcheckProof({ worktree: checkout, commit, key: DIGEST, gitDir, git: (cwd, args, options) => {
    if (args[0] !== "push") return git(cwd, args, f.home);
    // Model 90 seconds as 1.5 seconds while exercising Git and the hook for real.
    const timeout = (options?.timeout ?? 90_000) / 60;
    const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: gitEnv(f.home), timeout });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  } });
  assert.equal(git(checkout, ["ls-remote", "--refs", "origin", proof.ref], f.home), `${commit}\t${proof.ref}`);
  assert.ok(existsSync(marker), "the proof push ran the checkout's pre-push hook");
});

test("a timed-out proof push keeps the trailing hook output", async (t) => {
  const { git: push } = await import("./cloud-worker.mjs");
  const home = makeHome("proof-push-budget-");
  t.after(home.cleanup);
  const bin = path.join(home.root, "bin");
  mkdirSync(bin);
  const hook = path.join(bin, "git");
  writeFileSync(hook, "#!/bin/sh\n[ \"$1\" = started ] && exit 0\nprintf 'hook began\\nhook still running\\n' >&2\nexec sleep 5\n", { mode: 0o700 });
  // The system checks a new program on its first start, which can outlast a short limit. That start happens here, untimed.
  assert.equal(spawnSync(hook, ["started"]).status, 0);
  const original = process.env.PATH;
  t.after(() => { process.env.PATH = original; });
  process.env.PATH = bin + path.delimiter + original;
  assert.throws(() => push(home.root, ["push", "origin", "fixture"], { timeout: 1000 }), /timed out after 1 seconds[\s\S]+hook began\nhook still running/);
});
