import { localFixPaths } from "../../../lib/vibe/scripts/local-fix-paths.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import path from "node:path";
import { policyAdvisory, POLICY_ADVISORIES_FILE } from "../../../lib/vibe/scripts/policy-advisory.mjs";
import {
  createEnvCtl, extractFailure, NO_ANALYTICS_KEY, NOT_CONFIRMED_READY, parseWorkflowInputs, runForRequest, Status, uncommittedDeliverables,
} from "./env-ctl.mjs";
import { makeCheckout, makeHome } from "./test-fixtures.mjs";
import { writeSessionRecord } from "../../../lib/vibe/scripts/session-record.mjs";

const YAML = `name: dispatch
on:
  workflow_dispatch:
    inputs:
      branch:
        description: b
        required: true
      mode:
        required: true
        default: seeded
      keep_flag_snapshot:
        required: false
        type: string
      request_id:
        required: true
jobs:
  x:
    runs-on: ubuntu-latest
`;
// The ClosedLoop provider's environment recipe and repository, as a bound session in that repository has them.
const ENVIRONMENT = JSON.parse(readFileSync(new URL("../../../../vibe-closedloop-provider/provider.json", import.meta.url), "utf8"))
  .data.recipes.environment;
const BOUND = { repo: "closedloop-ai/symphony-alpha", environmentFor: () => ENVIRONMENT, planPrefixFor: () => ".closedloop-ai/vibe-plans/" };
const CTX = JSON.stringify({ context: { runtime: "codex", worktree: "/wt", workerId: "w1", requestId: "r1", mode: "record", recordAction: "redeploy", lease: "lease-1" } });
const ok = (stdout = "") => ({ status: 0, stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout), stderr: "" });
const bad = (stderr = "boom") => ({ status: 1, stdout: "", stderr });

function prPlacementFixture(t) {
  const { root, cleanup } = makeHome("env-ctl-pr-placement-");
  t.after(cleanup);
  return { env: { FLEET_HOME: root, CODEX_THREAD_ID: "", CLAUDE_CODE_SESSION_ID: "" },
    read: () => "Delivery placement: unrelated: no in-flight unit owns this standalone change.\n" };
}

function advisoryFixture(t) {
  const { root, cleanup } = makeHome("env-ctl-advisory-");
  t.after(cleanup);
  const alerts = [];
  return {
    advisory: (notice) => policyAdvisory({ ...notice, directory: root }, { emit: line => alerts.push(line) }),
    saw(code) {
      assert.ok(alerts.some(line => line.startsWith(`Warning [${code}]`)));
      assert.ok(alerts.some(line => line.startsWith("VIBE_POLICY_ADVISORY ") && line.includes('"recorded":true')));
      assert.ok(readFileSync(path.join(root, POLICY_ADVISORIES_FILE), "utf8").includes(`"code":"${code}"`));
    },
  };
}

/** A command router: `routes` maps a matcher over the joined command line to a result or a function of the call. */
function router(routes, calls = []) {
  return (command, args, options) => {
    const line = [command, ...args].map((part) => String(part).replace(/^.*\/scripts\//, "")).join(" ");
    calls.push({ line, options });
    for (const [matcher, result] of routes) {
      if (line.includes(matcher)) return typeof result === "function" ? result(line, options) : result;
    }
    return bad(`no route for ${line}`);
  };
}

function clock() {
  let at = 0;
  return { now: () => at, sleep: async (ms) => { at += ms; } };
}

test("workflow inputs: names, and only inputs that are required without a default", () => {
  const { declared, required } = parseWorkflowInputs(YAML);
  assert.deepEqual([...declared], ["branch", "mode", "keep_flag_snapshot", "request_id"]);
  assert.deepEqual([...required].sort(), ["branch", "request_id"]);
  assert.deepEqual(parseWorkflowInputs("on: push\n"), { declared: new Set(), required: new Set() });
});

test("a failed job's log yields its error lines, the refusal and the orgs the worker's steps read", () => {
  const log = [
    "2026-10-29T10:00:00.1Z org: Acme (org_1)",
    "2026-10-29T10:00:01.1Z clerk_org_refusal=clerk_org_ambiguous",
    `2026-10-29T10:00:02.1Z clerk_orgs_json=[{"id":"org_1","name":"Acme","isAdmin":true}]`,
    "2026-10-29T10:00:03.1Z ##[error]Process completed with exit code 1.",
  ].join("\n");
  const failure = extractFailure(log, ENVIRONMENT);
  assert.deepEqual(failure.errors, ["Process completed with exit code 1."]);
  assert.equal(failure.refusal, "clerk_org_ambiguous");
  assert.deepEqual(failure.orgs, [{ id: "org_1", name: "Acme", isAdmin: true }]);
  assert.deepEqual(failure.orgLines, ["org: Acme (org_1)"]);
});

test("a run is found by the request id in its title, never by position", () => {
  const runs = [{ displayTitle: "Vibe environment vibe/a (req-1)", databaseId: 1 }, { displayTitle: "Vibe environment vibe/a (req-2)", databaseId: 2 }];
  assert.equal(runForRequest(runs, "req-2").databaseId, 2);
  assert.equal(runForRequest(runs, "req-3"), null);
  assert.equal(runForRequest("not a list", "req-1"), null);
});

test("uncommitted deliverables leave out local fixes and the files a commit never takes", () => {
  const porcelain = " M apps/app/a.tsx\n?? .env.local\n?? .control/x.png\n M packages/fix.ts\n?? .closedloop-ai/vibe-plans/p.md\n";
  assert.deepEqual(uncommittedDeliverables(porcelain, localFixPaths({ localFixes: [{ ticket: "ISS-1", paths: ["packages/fix.ts"] }] }), ".closedloop-ai/vibe-plans/"), ["apps/app/a.tsx"]);
  assert.deepEqual(uncommittedDeliverables(porcelain, localFixPaths({ localFixes: [{ ticket: "ISS-1", paths: ["packages/fix.ts"] }] })), ["apps/app/a.tsx", ".closedloop-ai/vibe-plans/p.md"],
    "with the plans in the git directory, no worktree folder is left out");
});

test("flags saves the evaluated flags and never prints the key", async () => {
  const calls = [];
  const written = {};
  const ctl = createEnvCtl({ ...BOUND,
    run: router([
      ["vibe-sessions.mjs repo", ok({ ok: true, repo: "/r" })],
      ["posthog-key.mjs", ok({ ok: true, key: "phc_secretsecretsecretsecret", host: "https://us.i.posthog.com" })],
      ["rev-parse --absolute-git-dir", ok("/gd\n")],
      ["flag-snapshot", ok({ ok: true })],
    ], calls),
    fetchFn: async (url, init) => {
      assert.equal(url, "https://us.i.posthog.com/flags?v=2");
      assert.equal(JSON.parse(init.body).distinct_id, "user_1");
      return { ok: true, json: async () => ({ flags: { a: { enabled: true }, b: { enabled: true, variant: "test" }, c: { enabled: false } } }) };
    },
    write: (file, text) => { written[file] = text; },
    now: () => 0,
  });
  const result = await ctl.flags({ worktree: "/wt", distinctId: "user_1", orgId: "org_1", replace: true });
  assert.deepEqual(result, { status: Status.Done, flagCount: 3, replaced: true });
  assert.ok(!JSON.stringify(result).includes("phc_"));
  const snapshot = JSON.parse(written["/gd/vibe-flag-snapshot.new.json"]);
  assert.deepEqual(snapshot.flags, { a: true, b: "test", c: false });
  assert.ok(calls.some((call) => call.line.includes("flag-snapshot") && call.line.includes("--replace")));
});

test("flags without a key returns the worker's own sentence and the error for engineering", async () => {
  const ctl = createEnvCtl({ ...BOUND, run: router([["vibe-sessions.mjs repo", ok({ repo: "/r" })], ["posthog-key.mjs", ok({ ok: false, error: "offline" })]]) });
  const result = await ctl.flags({ worktree: "/wt", distinctId: "u", orgId: "o" });
  assert.equal(result.status, Status.Blocked);
  assert.equal(result.message, NO_ANALYTICS_KEY);
  assert.equal(result.error, "offline");
});

function requestRoutes({ envView, requestView = { status: "completed", conclusion: "success", jobs: [] }, extra = [] }) {
  return [
    ...extra,
    ["workflow view", ok(YAML)],
    ["rev-parse --absolute-git-dir", ok("/gd\n")],
    ["dispatch-inputs", ok({ ok: true, workflow: "vibe-environment-dispatch.yml", ref: "main", requestId: "req-9", inputNames: ["branch", "mode", "request_id", "keep_flag_snapshot"] })],
    ["workflow run", ok("")],
    ["run list --repo closedloop-ai/symphony-alpha --workflow vibe-environment-dispatch.yml", ok([{ displayTitle: "Vibe environment vibe/a (req-9)", databaseId: 11 }])],
    ["run list --repo closedloop-ai/symphony-alpha --workflow vibe-environment.yml", ok([{ displayTitle: "Vibe environment vibe/a (req-9)", databaseId: 22 }])],
    ["run view 11", ok(requestView)],
    ["run view 22", ok(envView)],
    ["run download", ok("")],
    ["environment-result", ok({ ok: true, appUrl: "https://app.example", headSha: "a".repeat(40) })],
  ];
}

test("request follows both runs to success and records the verified result", async () => {
  const calls = [];
  const time = clock();
  const ctl = createEnvCtl({ ...BOUND, run: router(requestRoutes({ envView: { status: "completed", conclusion: "success", jobs: [] } }), calls), ...time, read: () => "{\"branch\":\"vibe/a\"}" });
  const result = await ctl.request({ stdin: CTX, worktree: "/wt", mode: "create", personEmail: "p@example.com" });
  assert.equal(result.status, Status.Done);
  assert.equal(result.appUrl, "https://app.example");
  const dispatch = calls.find((call) => call.line.includes("dispatch-inputs")).line;
  assert.match(dispatch, /--keep-flag-snapshot true/);
  assert.match(dispatch, /--person-email p@example.com/);
  const started = calls.find((call) => call.line.includes("workflow run"));
  assert.equal(started.options.input, "{\"branch\":\"vibe/a\"}");
  assert.ok(calls.findIndex((call) => call.line.includes("run view 11")) < calls.findIndex((call) => call.line.includes("run view 22")));
});

test("flags mode asks the request workflow not to keep the snapshot", async () => {
  const calls = [];
  const ctl = createEnvCtl({ ...BOUND, run: router(requestRoutes({ envView: { status: "completed", conclusion: "success", jobs: [] } }), calls), ...clock(), read: () => "{}" });
  await ctl.request({ stdin: CTX, worktree: "/wt", mode: "flags" });
  assert.match(calls.find((call) => call.line.includes("dispatch-inputs")).line, /--keep-flag-snapshot false/);
});

test("a failed job stops the follow at once and an org refusal goes to the worker as evidence, with no words written", async () => {
  const jobs = [{ name: "seed", databaseId: 77, status: "completed", conclusion: "failure" }, { name: "later", databaseId: 78, status: "in_progress" }];
  const log = "clerk_org_refusal=clerk_org_ambiguous\nclerk_orgs_json=[{\"id\":\"org_1\",\"name\":\"A\",\"isAdmin\":true}]\n##[error]refused";
  const ctl = createEnvCtl({ ...BOUND,
    run: router(requestRoutes({ envView: { status: "in_progress", jobs }, extra: [["jobs/77/logs", ok(log)]] })),
    ...clock(), read: () => "{}",
  });
  const result = await ctl.request({ stdin: CTX, worktree: "/wt", mode: "create" });
  assert.equal(result.status, Status.NeedsAgent);
  assert.equal(result.reason, "org-or-identity-refusal");
  assert.equal(result.refusal, "clerk_org_ambiguous");
  assert.equal(result.orgs[0].id, "org_1");
  assert.equal(result.job, "seed");
  assert.equal(result.message, undefined);
});

test("a failed job with no org evidence is BLOCKED with its error lines", async () => {
  const jobs = [{ name: "build", databaseId: 5, status: "completed", conclusion: "timed_out" }];
  const ctl = createEnvCtl({ ...BOUND, run: router(requestRoutes({ envView: { status: "in_progress", jobs }, extra: [["jobs/5/logs", ok("##[error]Build failed")]] })), ...clock(), read: () => "{}" });
  const result = await ctl.request({ stdin: CTX, worktree: "/wt", mode: "create" });
  assert.equal(result.status, Status.Blocked);
  assert.deepEqual(result.errors, ["Build failed"]);
});

test("a run still going at the limit is BLOCKED naming the job, never DONE", async () => {
  const jobs = [{ name: "deploy-app", status: "in_progress" }];
  const ctl = createEnvCtl({ ...BOUND, run: router(requestRoutes({ envView: { status: "in_progress", jobs } })), ...clock(), read: () => "{}" });
  const result = await ctl.request({ stdin: CTX, worktree: "/wt", mode: "create", giveUpSeconds: 60, pollSeconds: 15 });
  assert.equal(result.status, Status.Blocked);
  assert.deepEqual(result.stillRunning, ["deploy-app"]);
});

test("a run that never appears is BLOCKED after the find window", async () => {
  const routes = requestRoutes({ envView: {} }).map(([matcher, result]) => matcher.includes("--workflow vibe-environment-dispatch.yml") ? [matcher, ok([])] : [matcher, result]);
  const ctl = createEnvCtl({ ...BOUND, run: router(routes), ...clock(), read: () => "{}" });
  const result = await ctl.request({ stdin: CTX, worktree: "/wt", mode: "create", findSeconds: 30, pollSeconds: 10 });
  assert.equal(result.status, Status.Blocked);
  assert.equal(result.error, "The request run did not appear.");
});

test("a missing result artifact or a refused record is BLOCKED with the worker's sentence and never a URL", async () => {
  const noArtifact = requestRoutes({ envView: { status: "completed", conclusion: "success", jobs: [] } }).map(([m, r]) => m === "run download" ? [m, bad("no artifact")] : [m, r]);
  const first = await createEnvCtl({ ...BOUND, run: router(noArtifact), ...clock(), read: () => "{}" }).request({ stdin: CTX, worktree: "/wt", mode: "create" });
  assert.equal(first.status, Status.Blocked);
  assert.equal(first.message, NOT_CONFIRMED_READY);
  assert.equal(first.appUrl, undefined);
  const refused = requestRoutes({ envView: { status: "completed", conclusion: "success", jobs: [] } }).map(([m, r]) => m === "environment-result" ? [m, ok({ ok: false, error: "headSha mismatch" })] : [m, r]);
  const second = await createEnvCtl({ ...BOUND, run: router(refused), ...clock(), read: () => "{}" }).request({ stdin: CTX, worktree: "/wt", mode: "create" });
  assert.equal(second.message, NOT_CONFIRMED_READY);
  assert.equal(second.error, "headSha mismatch");
});

test("a workflow input the session never sends is BLOCKED before anything starts", async () => {
  const calls = [];
  const routes = requestRoutes({ envView: {} }).map(([m, r]) => m === "dispatch-inputs" ? [m, ok({ ok: true, workflow: "w.yml", requestId: "r", inputNames: ["branch"] })] : [m, r]);
  const result = await createEnvCtl({ ...BOUND, run: router(routes, calls), ...clock(), read: () => "{}" }).request({ stdin: CTX, worktree: "/wt", mode: "create" });
  assert.equal(result.status, Status.Blocked);
  assert.match(result.error, /request_id/);
  assert.ok(!calls.some((call) => call.line.includes("workflow run")));
});

test("an already published head makes no request", async () => {
  const calls = [];
  const routes = requestRoutes({ envView: {} }).map(([m, r]) => m === "dispatch-inputs" ? [m, ok({ ok: true, mainSync: { status: "DONE", alreadyPublished: true, pushed: false } })] : [m, r]);
  const result = await createEnvCtl({ ...BOUND, run: router(routes, calls), ...clock() }).request({ stdin: CTX, worktree: "/wt", mode: "redeploy" });
  assert.equal(result.status, "DONE");
  assert.equal(result.requested, false);
  assert.ok(!calls.some((call) => call.line.includes("workflow run")));
});

test("preview creation passes the fleet proof checkout through dispatch-inputs", async () => {
  const calls = [];
  const stdin = JSON.stringify({ context: { ...JSON.parse(CTX).context, recordAction: "create" } });
  const ctl = createEnvCtl({ ...BOUND, run: router([
    ["workflow view", ok(YAML)],
    ["rev-parse --absolute-git-dir", ok("/git")],
    ["dispatch-inputs", ok({ ok: true, workflow: "preview-request", ref: "main", requestId: "request-1",
      inputNames: ["branch", "mode", "request_id"] })],
    ["workflow run", bad("fixture stops after dispatch")],
  ], calls), read: () => "{}" });
  await ctl.request({ worktree: "/wt", mode: "create", stdin, proofWorktree: "/proof" });
  const input = calls.find(call => call.line.includes("dispatch-inputs")).options.input;
  assert.deepEqual(JSON.parse(input), { ...JSON.parse(stdin), remoteProofWorktree: "/proof" });
  assert.ok(calls.some(call => call.line.includes("workflow run")));
});

function publishRoutes(overrides = {}) {
  return [
    ["vibe-sessions.mjs show", overrides.show ?? ok({ ok: true, session: { baseCommit: "b".repeat(40), localFixes: [{ ticket: "ISS-1", paths: ["fix.ts"] }], vercel: {} } })],
    ["local-plans.mjs", overrides.plans ?? ok({ ok: true, committedLocalPlans: [] })],
    ["migration-publish.mjs", overrides.migrations ?? ok({ ok: true, problems: [] })],
    ["status --porcelain", overrides.status ?? ok(" M fix.ts\n")],
    ["main-sync-push", overrides.push ?? ok({ ok: true, mainSync: { pushed: true } })],
  ];
}

test("publish passes over recorded local fixes in either shape and still names every other uncommitted file", () => {
  const publishing = (localFixes, status) => {
    const calls = [];
    const result = createEnvCtl({ ...BOUND, run: router(publishRoutes({ status: ok(status),
      show: ok({ ok: true, session: { baseCommit: "b".repeat(40), localFixes, vercel: {} } }) }), calls) }).publish({ stdin: CTX, worktree: "/wt" });
    assert.ok(calls.some((call) => call.line.includes("--untracked-files=all")), "a new folder never hides the files in it");
    return [result.status, result.files];
  };
  const recorded = [{ ticket: "ISS-1", paths: ["scripts/seed.ts", "tools/patched"], recordedAt: "2026-12-21T00:00:00Z" }, "old/fix.sh"];
  const dirty = " M scripts/seed.ts\n?? tools/patched/a.ts\n M old/fix.sh\n";
  assert.deepEqual(publishing(recorded, dirty), [Status.Done, undefined]);
  assert.deepEqual(publishing(recorded, `${dirty} M apps/app/a.tsx\n`), [Status.NeedsCommit, ["apps/app/a.tsx"]]);
});

test("publish records missing migration evidence and keeps data checks", (t) => {
  const calls = [];
  const plans = createEnvCtl({ ...BOUND, run: router(publishRoutes({ plans: ok({ ok: false, committedLocalPlans: [".closedloop-ai/vibe-plans/a.md"] }) }), calls) }).publish({ stdin: CTX, worktree: "/wt" });
  assert.equal(plans.status, Status.Blocked);
  assert.deepEqual(plans.problems, [".closedloop-ai/vibe-plans/a.md"]);
  const dirty = createEnvCtl({ ...BOUND, run: router(publishRoutes({ status: ok(" M apps/app/a.tsx\n") }), calls) }).publish({ stdin: CTX, worktree: "/wt" });
  assert.equal(dirty.status, Status.NeedsCommit);
  assert.deepEqual(dirty.files, ["apps/app/a.tsx"]);
  assert.ok(!calls.some((call) => call.line.includes("main-sync-push")));
  const notes = advisoryFixture(t);
  const migrations = createEnvCtl({ ...BOUND, ...notes, run: router(publishRoutes({ migrations: ok({ ok: false, problems: ["no test"] }) }), calls) }).publish({ stdin: CTX, worktree: "/wt" });
  assert.equal(migrations.status, Status.Done);
  assert.ok(calls.some((call) => call.line.includes("main-sync-push")));
  notes.saw("MIGRATION_EVIDENCE");
});

test("publish forwards the child advisory once and preserves a genuine check failure", (t) => {
  const calls = [];
  const stderr = t.mock.method(process.stderr, "write", () => true);
  const advisory = t.mock.fn();
  const warning = "Warning [MIGRATION_EVIDENCE_UNVERIFIED]: no test. Suggested route: record the evidence\n";
  const report = { ...ok({ ok: false, problems: ["no test"] }),
    stderr: warning + 'VIBE_POLICY_ADVISORY {"code":"MIGRATION_EVIDENCE_UNVERIFIED","recorded":true}\n' };
  const publish = (migrations) => createEnvCtl({ ...BOUND, advisory, run: router(publishRoutes({ migrations }), calls) })
    .publish({ stdin: CTX, worktree: "/wt" });
  assert.equal(publish(report).status, Status.Done);
  assert.deepEqual(stderr.mock.calls.map(({ arguments: args }) => args), [[report.stderr]]);
  assert.equal(advisory.mock.callCount(), 0);

  calls.length = 0;
  const failed = publish({ ...report, status: 2, stderr: "git object could not be read\n" });
  assert.equal(failed.status, Status.Blocked);
  assert.match(failed.error, /git object could not be read/);
  assert.ok(!calls.some(call => call.line.includes("main-sync-push")));
});

test("publish passes the parent context on stdin and forwards a refusal's own status", () => {
  const calls = [];
  const clean = createEnvCtl({ ...BOUND, run: router(publishRoutes(), calls) }).publish({ stdin: CTX, worktree: "/wt", stdin: CTX });
  assert.equal(clean.status, Status.Done);
  assert.equal(clean.pushed, true);
  assert.equal(calls.find((call) => call.line.includes("main-sync-push")).options.input, CTX);
  const refused = createEnvCtl({ ...BOUND, run: router(publishRoutes({ push: ok({ ok: false, status: "NEEDS_DESKTOP_STOP", error: "desktop running" }) })) }).publish({ stdin: CTX, worktree: "/wt" });
  assert.equal(refused.status, "NEEDS_DESKTOP_STOP");
});

test("publish keeps the failed push exit code and redacted stderr when stdout is not JSON", () => {
  const run = router(publishRoutes({ push: {
    status: 17, stdout: "the hook wrote plain text", stderr: "remote rejected the push\nTOKEN=fixture-credential\n",
  } }));
  const result = createEnvCtl({ ...BOUND, run }).publish({ stdin: CTX, worktree: "/wt" });
  assert.deepEqual(result, { status: Status.Blocked, error: "main-sync-push refused", exitCode: 17,
    stderrTail: "remote rejected the push\nTOKEN=<redacted>" });
});

test("an already published head is reported as such and redeploy then requests nothing", async () => {
  const routes = publishRoutes({ push: ok({ ok: true, mainSync: { alreadyPublished: true, pushed: false } }) });
  const published = createEnvCtl({ ...BOUND, run: router(routes) }).publish({ stdin: CTX, worktree: "/wt" });
  assert.deepEqual([published.alreadyPublished, published.pushed], [true, false]);
  const result = await createEnvCtl({ ...BOUND, run: router(routes), ...clock() }).redeploy({ stdin: CTX, worktree: "/wt" });
  assert.equal(result.requested, false);
  assert.equal(result.alreadyPublished, true);
});

test("redeploy with no environment stops after the push", async () => {
  const result = await createEnvCtl({ ...BOUND, run: router(publishRoutes()), ...clock() }).redeploy({ stdin: CTX, worktree: "/wt" });
  assert.equal(result.status, Status.Done);
  assert.equal(result.requested, false);
  assert.equal(result.progress, "pushed");
});

test("VIBE_REDEPLOY_UI_ONLY=1 skips the environment request only when every changed path cannot change a build", async () => {
  const deployed = "a".repeat(40);
  const show = ok({ ok: true, session: { baseCommit: "b".repeat(40), localFixes: [{ ticket: "ISS-1", paths: ["fix.ts"] }], lastRequestId: "r0", vercel: { mode: "create", lastDeployedCommit: deployed } } });
  const run = (changed, extra = []) => [...publishRoutes({ show }), [`diff --name-only ${deployed} HEAD`, changed], ["rev-parse --absolute-git-dir", ok("/gd\n")], ...extra];
  const requested = (calls) => calls.some((call) => call.line.includes("workflow view"));
  const on = { VIBE_REDEPLOY_UI_ONLY: "1" };
  const calls = [];
  const docs = await createEnvCtl({ ...BOUND, run: router(run(ok("docs/a.md\nREADME.md\n")), calls), env: on, ...clock() }).redeploy({ stdin: CTX, worktree: "/wt" });
  assert.deepEqual([docs.status, docs.requested, docs.progress, docs.skippedRedeploy], [Status.Done, false, "pushed", { since: deployed, files: 2 }]);
  assert.ok(calls.some((call) => call.line.includes("main-sync-push")), "the push still happens");
  assert.ok(!requested(calls));
  for (const file of ["apps/app/a.tsx", "packages/design-system/b.ts", "apps/api/route.ts", "packages/database/prisma/schema.prisma", "packages/auth/client.ts", "packages/lib/x.ts", "package.json", "pnpm-lock.yaml", "apps/desktop/prisma/migrations/migration_lock.toml", "apps/web/content/page.md"]) {
    const touched = [];
    await createEnvCtl({ ...BOUND, run: router(run(ok(`docs/a.md\n${file}\n`), [["workflow view", bad()]]), touched), env: on, ...clock() }).redeploy({ stdin: CTX, worktree: "/wt" });
    assert.ok(requested(touched), file);
  }
  const off = [];
  await createEnvCtl({ ...BOUND, run: router(run(ok("docs/a.md\n"), [["workflow view", bad()]]), off), env: {}, ...clock() }).redeploy({ stdin: CTX, worktree: "/wt" });
  assert.ok(requested(off), "off by default: the request is made as before");
  const unknown = [];
  await createEnvCtl({ ...BOUND, run: router(run(bad("bad object"), [["workflow view", bad()]]), unknown), env: on, ...clock() }).redeploy({ stdin: CTX, worktree: "/wt" });
  assert.ok(requested(unknown), "a diff git cannot compute never skips");
});

test("AC-020 a missing delivery placement is recorded and an open PR is reused", (t) => {
  const sha = "c".repeat(40);
  const base = [["ls-remote", ok(`${sha}\trefs/heads/vibe/a\n`)]];
  const stale = createEnvCtl({ ...BOUND, run: router([["ls-remote", ok(`${"d".repeat(40)}\trefs/heads/vibe/a`)]]) });
  assert.equal(stale.openPullRequest({ worktree: "/wt", branch: "vibe/a", commit: sha }).status, Status.Blocked);
  const reuse = createEnvCtl({ ...BOUND, run: router([...base, ["pr list", ok([{ url: "https://github.com/x/pull/3", number: 3 }])]]) });
  assert.deepEqual(reuse.openPullRequest({ worktree: "/wt", branch: "vibe/a", commit: sha }), { status: Status.Done, created: false, url: "https://github.com/x/pull/3", number: 3 });
  const calls = [];
  const options = { ...BOUND, ...prPlacementFixture(t), run: router([...base, ["pr list", ok([])], ["pr-preflight.mjs", ok({ ok: true, problems: [] })], ["pr create", ok("https://github.com/x/pull/4\n")]], calls) };
  const input = { worktree: "/wt", branch: "vibe/a", commit: sha, title: "ISS-1: Do it", bodyFile: "/b.md", base: "e".repeat(40) };
  const notes = advisoryFixture(t);
  const placed = createEnvCtl({ ...options, ...notes, read: () => "Unrelated to the fixture." }).openPullRequest(input);
  assert.equal(placed.status, Status.Done);
  notes.saw("PR_DELIVERY_PLACEMENT");
  assert.ok(calls.some((call) => call.line.includes("pr create")));
  const made = createEnvCtl(options).openPullRequest(input);
  assert.deepEqual(made, { status: Status.Done, created: true, url: "https://github.com/x/pull/4" });
  assert.ok(!calls.some((call) => call.line.includes("--draft") || call.line.includes("merge")));
});

test("a query refusal opens no pull request, and every other database finding is recorded while it opens", (t) => {
  const sha = "c".repeat(40);
  const target = "d".repeat(40);
  const refusal = "src/read.ts:2 (account-read) is slower: 5.000x the base";
  const attempt = (check, existing = []) => {
    const calls = [];
    const notes = advisoryFixture(t);
    const ctl = createEnvCtl({ ...BOUND, ...prPlacementFixture(t), ...notes, run: router([
      ["ls-remote origin refs/heads/main", ok(`${target}\trefs/heads/main\n`)], ["symbolic-ref", ok("refs/remotes/origin/main\n")],
      ["ls-remote", ok(`${sha}\trefs/heads/vibe/a\n`)], ["pr list", ok(existing)], ["pr-preflight.mjs", ok({ ok: true, problems: [] })],
      ["database-publication.mjs", check], ["pr create", ok("https://github.com/x/pull/8\n")]], calls) });
    return { result: ctl.openPullRequest({ worktree: "/wt", branch: "vibe/a", commit: sha, title: "Do it", bodyFile: "/b.md" }), calls, notes };
  };
  const refused = attempt({ ...ok({ status: "blocking-review-findings", findings: [], refusals: [refusal] }), status: 1 });
  assert.equal(refused.result.status, Status.Blocked);
  assert.ok(refused.result.error.includes(refusal));
  assert.ok(!refused.calls.some((call) => call.line.includes("pr create")));
  assert.ok(refused.calls.some((call) => call.line.endsWith(`database-publication.mjs check --worktree /wt --base ${target} --head ${sha}`)));
  const found = [{ blocking: true, evidence: "src/route.ts: workload manifest has no statement" }];
  for (const check of [ok({ status: "blocking-review-findings", findings: found }), bad("cannot start")]) {
    const reported = attempt(check);
    assert.equal(reported.result.created, true);
    reported.notes.saw("PR_DATABASE_CHECK");
  }
  const open = attempt(bad("must not run"), [{ url: "https://github.com/x/pull/3", number: 3 }]);
  assert.equal(open.result.created, false);
  assert.ok(!open.calls.some((call) => call.line.includes("database-publication.mjs")), "an open pull request is not affected");
});

test("--draft opens the pull request as a draft and is never the default (ISS-13947)", (t) => {
  const sha = "c".repeat(40);
  const calls = [];
  const create = createEnvCtl({ ...BOUND, ...prPlacementFixture(t), run: router([["ls-remote", ok(`${sha}\trefs/heads/vibe/a\n`)], ["pr list", ok([])], ["pr-preflight.mjs", ok({ ok: true, problems: [] })], ["pr create", ok("https://github.com/x/pull/5\n")]], calls) });
  const made = create.openPullRequest({ worktree: "/wt", branch: "vibe/a", commit: sha, title: "ISS-1: Do it", bodyFile: "/b.md", base: "e".repeat(40), draft: true });
  assert.deepEqual(made, { status: Status.Done, created: true, url: "https://github.com/x/pull/5" });
  assert.ok(calls.some((call) => call.line.includes("pr create") && call.line.includes("--draft")));
});

test("PR creation records missing decision-table evidence without blocking the host", t => {
  const fixture = makeHome("env-ctl-decision-table-");
  t.after(fixture.cleanup);
  const worktree = path.join(fixture.root, "checkout");
  makeCheckout({ ...fixture, checkout: worktree, files: { "README.md": "# Fixture\n" } });
  writeSessionRecord(worktree, { status: "active", slug: "fixture" });
  const sha = "c".repeat(40);
  const notes = advisoryFixture(t);
  const events = [];
  const ctl = createEnvCtl({ ...BOUND, ...prPlacementFixture(t),
    advisory: warning => { events.push(warning); notes.advisory(warning); }, run: router([
    ["ls-remote", ok(sha)], ["pr list", ok([])], ["pr-preflight.mjs", ok({ ok: true })],
    ["pr create", ok("https://github.com/x/pull/5\n")],
  ]) });
  const result = ctl.openPullRequest({ worktree, branch: "vibe/fixture", commit: sha, title: "Do it", bodyFile: "/b.md" });
  assert.deepEqual(result, { status: Status.Done, created: true, url: "https://github.com/x/pull/5" });
  assert.match(events.find(event => event.code === "PR_DECISION_TABLE")?.found, /session decision table is missing/);
  notes.saw("PR_DECISION_TABLE");
});

test("title or body findings are recorded and the publication proceeds", (t) => {
  const sha = "c".repeat(40);
  const calls = [];
  const notes = advisoryFixture(t);
  const ctl = createEnvCtl({ ...BOUND, ...prPlacementFixture(t), ...notes, run: router([["ls-remote", ok(`${sha}\trefs/heads/vibe/a`)], ["pr list", ok([])],
    ["pr-preflight.mjs", ok({ ok: false, problems: ["title is 80 characters"] })], ["pr create", ok("https://github.com/x/pull/7")]], calls) });
  const result = ctl.openPullRequest({ worktree: "/wt", branch: "vibe/a", commit: sha, title: "t", bodyFile: "/b", base: sha });
  assert.equal(result.status, Status.Done);
  notes.saw("PR_PREFLIGHT");
  assert.ok(calls.some((call) => call.line.includes("pr create")));
});

test("with no environment recipe, requests are refused before any gh call and a failed log yields no org lines", async () => {
  const calls = [];
  const generic = { environmentFor: () => null };
  const ctl = createEnvCtl({ ...generic, run: router([["config --get remote.origin.url", ok("git@github.com:acme/widgets.git\n")]], calls) });
  const requested = await ctl.request({ worktree: "/wt", mode: "create", stdin: CTX });
  assert.equal(requested.status, Status.Blocked);
  assert.match(requested.error, /no hosted environment/);
  const flagged = await ctl.flags({ worktree: "/wt", distinctId: "u1", orgId: "o1" });
  assert.match(flagged.error, /no hosted environment/);
  assert.ok(!calls.some((call) => call.line.startsWith("gh ")), "nothing reaches GitHub");
  const log = "clerk_org_refusal=clerk_org_ambiguous\nclerk_orgs_json=[]\n##[error]refused";
  assert.deepEqual(extractFailure(log), { errors: ["refused"], refusal: null, orgs: null, orgLines: [] });
});

test("the pull request opens in the repository origin names, against its default branch", (t) => {
  const sha = "c".repeat(40);
  const target = "d".repeat(40);
  const calls = [];
  const ctl = createEnvCtl({ ...prPlacementFixture(t), environmentFor: () => null, run: router([
    ["config --get remote.origin.url", ok("https://github.com/acme/widgets.git\n")],
    ["symbolic-ref --quiet refs/remotes/origin/HEAD", ok("refs/remotes/origin/trunk\n")],
    ["ls-remote origin refs/heads/trunk", ok(`${target}\trefs/heads/trunk\n`)],
    ["ls-remote", ok(`${sha}\trefs/heads/vibe/a\n`)], ["pr list", ok([])], ["pr-preflight.mjs", ok({ ok: true, problems: [] })],
    ["pr create", ok("https://github.com/acme/widgets/pull/4\n")]], calls) });
  const made = ctl.openPullRequest({ worktree: "/wt", branch: "vibe/a", commit: sha, title: "Do it", bodyFile: "/b.md", base: sha });
  assert.equal(made.status, Status.Done);
  const create = calls.find((call) => call.line.includes("pr create")).line;
  assert.match(create, /--repo acme\/widgets /);
  assert.match(create, /--base trunk /);
  assert.ok(calls.some(call => call.line.includes("pr-preflight.mjs") &&
    call.line.endsWith(`--target-ref refs/heads/trunk --head ${sha} --target-base ${target}`)));
  // AC-25: the repository and its default branch come from the owned worktree, never the caller's directory.
  for (const read of ["config --get remote.origin.url", "symbolic-ref --quiet refs/remotes/origin/HEAD"]) {
    assert.ok(calls.some((call) => call.line === `git -C /wt ${read}`), read);
  }
  const remoteless = createEnvCtl({ environmentFor: () => null, run: router([["config --get remote.origin.url", ok("/srv/git/widgets.git\n")]]) });
  assert.throws(() => remoteless.openPullRequest({ worktree: "/wt", branch: "vibe/a", commit: sha }), /not a GitHub repository/);
});

test("GitHub publication preserves the SCP origin diagnostic", () => {
  const invalidOrigin = "git@github.com:example-workspace";
  const invalid = createEnvCtl({ environmentFor: () => null,
    run: router([["config --get remote.origin.url", ok(invalidOrigin)]]) });
  assert.throws(() => invalid.openPullRequest({ worktree: "/wt" }),
    { message: "origin (" + invalidOrigin + ") is not a GitHub repository." });
});

test("the GitHub-only environment command hides Bitbucket origin userinfo", async () => {
  const ctl = createEnvCtl({ environmentFor: () => null,
    run: router([["config --get remote.origin.url", ok("https://user:example-password@bitbucket.org/example-workspace/service-a.git")]]) });
  await assert.rejects(ctl.flags({ worktree: "/wt", distinctId: "u1", orgId: "o1" }),
    { message: "origin (https://bitbucket.org/example-workspace/service-a.git) is not a GitHub repository." });
});

test("GitHub publication propagates a default-branch lookup throw", (t) => {
  const sha = "c".repeat(40);
  const failure = new Error("cannot run git symbolic-ref");
  const run = router([
    ["config --get remote.origin.url", ok("git@github.com:example-workspace/service-a.git")],
    ["ls-remote", ok(sha + "\trefs/heads/vibe/a\n")], ["pr list", ok([])], ["pr-preflight.mjs", ok({ ok: true })],
  ]);
  const ctl = createEnvCtl({ ...prPlacementFixture(t), environmentFor: () => null, run: (cmd, args, options) => {
    if (cmd === "git" && args.includes("refs/remotes/origin/HEAD")) throw failure;
    return run(cmd, args, options);
  } });
  assert.throws(() => ctl.openPullRequest({ worktree: "/wt", branch: "vibe/a", commit: sha, title: "Do it", bodyFile: "/b.md", base: sha }),
    (error) => error === failure);
});

test("item 20: a body outside the handoff evidence is recorded and still opens", (t) => {
  const sha = "c".repeat(40);
  const gated = "/git/pr-body-gated.md";
  const witness = JSON.stringify({ evidence: { body: { path: gated } } });
  const placement = prPlacementFixture(t);
  const read = (file) => file.endsWith("vibe-handoff-gate.json") ? witness : placement.read(file);
  const calls = [];
  const notes = advisoryFixture(t);
  const ctl = createEnvCtl({ ...BOUND, ...placement, ...notes, read, realpath: (file) => file, run: router([
    ["rev-parse --absolute-git-dir", ok("/git\n")], ["ls-remote", ok(`${sha}\trefs/heads/vibe/a\n`)], ["pr list", ok([])],
    ["pr-preflight.mjs", ok({ ok: true, problems: [] })], ["pr create", ok("https://github.com/x/pull/6\n")]], calls) });
  const input = { worktree: "/wt", branch: "vibe/a", commit: sha, title: "ISS-1: Do it", base: "e".repeat(40) };
  const copy = ctl.openPullRequest({ ...input, bodyFile: "/git/pr-body-copy.md" });
  assert.equal(copy.status, Status.Done);
  notes.saw("PR_BODY_EVIDENCE");
  assert.ok(calls.some((call) => call.line.includes("--body-file /git/pr-body-copy.md")));
  const made = ctl.openPullRequest({ ...input, bodyFile: gated });
  assert.deepEqual(made, { status: Status.Done, created: true, url: "https://github.com/x/pull/6" });
  assert.ok(calls.some((call) => call.line.includes("pr create") && call.line.includes(`--body-file ${gated}`)));
});

test("a stale body is recorded and cleared only after pr-update saves a refreshed body", (t) => {
  const stale = { reason: "operator ruling: items 17 to 36 join this PR", at: "2026-11-18T05:00:00.000Z" };
  const staleShow = ok({ ok: true, session: { baseCommit: "b".repeat(40), vercel: {}, prBodyStale: stale } });
  const pushCalls = [];
  const notes = advisoryFixture(t);
  const pushed = createEnvCtl({ ...BOUND, ...notes, run: router(publishRoutes({ show: staleShow, status: ok("") }), pushCalls) }).publish({ stdin: CTX, worktree: "/wt" });
  assert.equal(pushed.status, Status.Done);
  notes.saw("PR_BODY_STALE");
  assert.ok(pushCalls.some((call) => call.line.includes("main-sync-push")));

  const published = "## Summary\nOld scope.\n";
  const update = (body, calls) => createEnvCtl({ ...BOUND, ...notes, read: () => body, run: router([
    ["pr-preflight.mjs", ok({ ok: false, problems: ["body scope needs review"] })], ["vibe-sessions.mjs show", staleShow], ["pr view", ok(published)],
    ["pr edit", ok("")], ["vibe-sessions.mjs touch", ok({ ok: true })]], calls) })
    .updatePullRequest({ worktree: "/wt", pr: 438, bodyFile: "/wt/body.md", title: "ISS-1: Fix" });
  const unchangedCalls = [];
  const unchanged = update(published, unchangedCalls);
  assert.equal(unchanged.status, Status.Done);
  notes.saw("PR_PREFLIGHT");
  assert.ok(unchangedCalls.some((call) => call.line.includes("pr edit")));
  assert.ok(!unchangedCalls.some((call) => call.line.includes("--body-refreshed")));
  const refreshedCalls = [];
  assert.deepEqual(update("## Summary\nNew scope.\n", refreshedCalls), { status: Status.Done, pr: 438 });
  assert.ok(refreshedCalls.some((call) => call.line.includes("vibe-sessions.mjs touch --worktree /wt --body-refreshed")), "the mark is cleared after the edit");
  assert.ok(refreshedCalls.findIndex((call) => call.line.includes("pr edit")) < refreshedCalls.findIndex((call) => call.line.includes("--body-refreshed")));
});
