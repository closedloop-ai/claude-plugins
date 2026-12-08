import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { bindChat } from "./chat-binding.mjs";
import { claimProblem, lookupRulings, requireRulingsReceipt, uncheckedLaunches } from "./rulings-lookup.mjs";
import { questionRulings } from "../../../skills/handoff/scripts/rulings-check.mjs";
import { rulingsClaimGuard } from "../../../hooks/rulings-claim-guard.mjs";
import { PRE_TOOL_USE_ROUTES } from "../../../hooks/pre-tool-use.mjs";
import { fixture as fleetFixture } from "../../../skills/fleet-orchestrator/scripts/fleet-test-support.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VIBE = path.resolve(HERE, "..", "..", "..");
const CHECK = path.join(VIBE, "skills", "handoff", "scripts", "rulings-check.mjs");
const HELPERS = path.join(HERE, "helpers.mjs");
const BOARD = path.join(VIBE, "skills", "fleet-orchestrator", "scripts", "board.mjs");

// Anonymized rulings shaped like the ones each incident ignored.
const MACHINE = "- Ruling 2026-11-10 (operator message: chat 09:14): never run unit lanes on the daily laptop; use the build machine";
const ROUNDS = "- Ruling 2026-11-12 (operator message: chat 10:02): one final review round per PR, no rerun per fix";
const FREEZE = "- Ruling 2026-11-23 (operator message: chat 08:40): freeze a PR at 10 fixes; a fix that would restart final review waits for the operator";
const PARSER = "- Ruling 2026-11-18 (ticket: TASK-5 AC-3): the parser rejects a trailing comma with a line-numbered error";
const noMemory = () => ({ status: "unavailable", matches: [] });

/** A fleet home with one bound-able program whose rulings and standing rulings are given. */
function program(t, { rulings = [ROUNDS, FREEZE, PARSER], standing = [MACHINE], config = "" } = {}) {
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "rulings-lookup-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, "programs", "p1");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(home, "current"), "p1\n");
  writeFileSync(path.join(dir, "rulings.md"), `# Rulings\n\n${rulings.join("\n")}\n`);
  writeFileSync(path.join(home, "standing-rulings.md"), `${standing.join("\n")}\n`);
  if (config) writeFileSync(path.join(dir, "config.env"), config);
  return { home, dir, env: { ...process.env, HOME: home, CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" } };
}

const lookup = (dir, action, target, query, extra = {}) => lookupRulings({ orchDir: dir, action, target, query, match: questionRulings, memory: noMemory, ...extra });

test("AC-1 the lookup prints every matching ruling verbatim with its source line and writes a dated receipt", (t) => {
  const { dir, home, env } = program(t);
  const memory = path.join(home, "memory-cli");
  writeFileSync(memory, "#!/bin/sh\n[ \"$1\" = query ] && [ \"$2\" = \"unit lanes laptop\" ] && printf 'repo memory: unit lanes run on the build machine\\n'\n");
  chmodSync(memory, 0o755);
  writeFileSync(path.join(dir, "config.env"), `RULINGS_MEMORY_COMMAND="${memory} query"\n`);
  const ran = spawnSync(process.execPath, [CHECK, "--lookup", "--orch-dir", dir, "--action", "worker", "--target", "TASK-9", "--query", "unit lanes laptop"],
    { encoding: "utf8", env });
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, new RegExp(`^RULING ${path.join(home, "standing-rulings.md")}:1 ${MACHINE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
  assert.match(ran.stdout, /^MEMORY repo memory: unit lanes run on the build machine$/m);
  const file = /^receipt (.+)$/m.exec(ran.stdout)[1];
  assert.match(path.basename(file), /^\d{8}T\d{6}\.\d{3}Z-worker-TASK-9-/);
  const receipt = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual([receipt.action, receipt.target, receipt.query], ["worker", "TASK-9", "unit lanes laptop"]);
  assert.deepEqual(receipt.rulings.map((ruling) => ruling.text), [MACHINE]);
  assert.equal(receipt.memory.status, "ok");
  const none = spawnSync(process.execPath, [CHECK, "--lookup", "--orch-dir", dir, "--action", "claim", "--target", "operator", "--query", "storybook taxonomy"], { encoding: "utf8", env });
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /^RULINGS none matched/m);
  assert.match(none.stdout, /^MEMORY (?!repo memory)/m);
  writeFileSync(path.join(dir, "config.env"), "");
  const unconfigured = spawnSync(process.execPath, [CHECK, "--lookup", "--orch-dir", dir, "--action", "claim", "--target", "operator", "--query", "storybook"], { encoding: "utf8", env });
  assert.match(unconfigured.stdout, /^MEMORY unconfigured: set RULINGS_MEMORY_COMMAND/m);
  const bad = spawnSync(process.execPath, [CHECK, "--lookup", "--orch-dir", dir, "--action", "merge", "--target", "x", "--query", "y"], { encoding: "utf8", env });
  assert.notEqual(bad.status, 0);
});

test("AC-1 a review lookup always cites the round limits, whatever words it searched", (t) => {
  const { dir } = program(t);
  const receipt = lookup(dir, "review", "TASK-7", "visual polish");
  assert.deepEqual(receipt.rulings.map((ruling) => ruling.text), [ROUNDS, FREEZE]);
});

test("AC-2 the gate refuses without a fresh receipt for the same action and target and names the lookup", (t) => {
  const { dir } = program(t, { config: "RULINGS_RECEIPT_MINUTES=5\n" });
  const refuse = (options) => assert.throws(() => requireRulingsReceipt({ orchDir: dir, ...options }),
    (error) => error.code === "RULINGS_UNCHECKED" && error.message.includes(`${CHECK} --lookup --orch-dir ${dir} --action ${options.actions[0]}`)
      && error.message.includes("last 5 minutes"));
  refuse({ actions: ["worker"], names: ["w1", "TASK-1"] });
  lookup(dir, "retry", "w1", "unit lanes");
  refuse({ actions: ["worker"], names: ["w1"] });
  lookup(dir, "worker", "w2", "unit lanes");
  refuse({ actions: ["worker"], names: ["w1", "TASK-1"] });
  const receipt = lookup(dir, "worker", "TASK-1", "unit lanes");
  assert.equal(requireRulingsReceipt({ orchDir: dir, actions: ["worker"], names: ["w1", "TASK-1"] }).path, receipt.path);
  refuse({ actions: ["worker"], names: ["TASK-1"], now: Date.now() + 6 * 60_000 });
  const launches = readFileSync(path.join(dir, "rulings-lookups", "launches.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(launches.map((launch) => launch.receipt), [receipt.path]);
});

test("AC-2 the gate does not apply to a work dir that keeps no program rulings", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rulings-flat-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(requireRulingsReceipt({ orchDir: dir, actions: ["worker"], names: ["w1"] }), null);
});

test("AC-2 AC-6 unit lanes on the daily laptop (2026-11-10): a helper started with no lookup is refused, and the lookup surfaces the machine ruling", (t) => {
  const { dir, env } = program(t);
  const start = () => spawnSync(process.execPath, [HELPERS, dir, "start", "lane-runner", "--kind", "other", "--owner", "w1", "--ticket", "TASK-3"], { encoding: "utf8", env });
  const refused = start();
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /RULINGS-UNCHECKED helper lane-runner: no rulings lookup for worker .* --lookup --orch-dir .* --action worker --target lane-runner/);
  assert.equal(readdirSync(dir).includes("helpers.json"), false, "a refused helper records nothing");
  assert.deepEqual(lookup(dir, "worker", "TASK-3", "unit lanes on this laptop").rulings.map((ruling) => ruling.text), [MACHINE]);
  const started = start();
  assert.equal(started.status, 0, started.stderr);
});

test("AC-2 AC-6 a new fleet writer turn and a retried turn exit 76 without a lookup for that writer or ticket", (t) => {
  const f = fleetFixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(path.join(f.orch, "rulings.md"), `${MACHINE}\n`);
  const turn = f.run(["local", "session", "turn", "w1", "--prompt-file", f.prompt, "--ticket", "TASK-3"]);
  assert.equal(turn.status, 76, turn.stderr);
  assert.match(turn.stderr, /RULINGS-UNCHECKED session turn w1: .* --action worker --target w1/);
  assert.deepEqual(f.argv(turn), [], "nothing is launched");
  const fresh = f.run(["local", "session", "fresh", "w1", "--prompt-file", f.prompt]);
  assert.equal(fresh.status, 76);
  assert.match(fresh.stderr, /--action retry --target w1/);
  lookup(f.orch, "worker", "TASK-3", "unit lanes laptop");
  const admitted = f.run(["local", "session", "turn", "w1", "--prompt-file", f.prompt, "--ticket", "TASK-3"]);
  assert.doesNotMatch(admitted.stderr, /RULINGS-UNCHECKED/);
  assert.notEqual(admitted.status, 76);
});

test("AC-3 AC-6 a second review against a round-limit ruling (2026-12-08) is refused until an operator ruling names the target", (t) => {
  const { dir } = program(t);
  writeFileSync(path.join(dir, "helpers.json"), JSON.stringify({ "final-review": { name: "final-review", kind: "reviewer", ticket: "TASK-7",
    worktree: "/work/task-7", startedAt: new Date().toISOString(), acceptedAt: new Date().toISOString() } }));
  const at = Date.now() - 10 * 60_000;
  lookup(dir, "review", "TASK-7", "review the latest fix", { now: at });
  assert.throws(() => requireRulingsReceipt({ orchDir: dir, actions: ["review"], names: ["rerun-review", "TASK-7"] }),
    (error) => error.code === "RULINGS_ROUND_LIMIT" && /final-review is already accepted/.test(error.message) && error.message.includes("rulings.md:3"));
  lookup(dir, "review", "TASK-8", "first review", { now: at + 1_000 });
  assert.ok(requireRulingsReceipt({ orchDir: dir, actions: ["review"], names: ["first-review", "TASK-8"] }), "a first review is admitted");
  const rulings = readFileSync(path.join(dir, "rulings.md"), "utf8");
  writeFileSync(path.join(dir, "rulings.md"), `${rulings}- Ruling 2026-12-08 (operator message: chat 16:05): run another final review round on TASK-7 after the data fix\n`);
  lookup(dir, "review", "TASK-7", "another final review round", { now: at + 2_000 });
  assert.ok(requireRulingsReceipt({ orchDir: dir, actions: ["review"], names: ["rerun-review", "TASK-7"] }));
  writeFileSync(path.join(dir, "rulings.md"), `${rulings}- Ruling 2026-12-08 (orchestrator): run another final review round on TASK-7\n`);
  lookup(dir, "review", "TASK-7", "another final review round", { now: at + 3_000 });
  assert.throws(() => requireRulingsReceipt({ orchDir: dir, actions: ["review"], names: ["rerun-review", "TASK-7"] }), { code: "RULINGS_ROUND_LIMIT" },
    "an orchestrator note is not an operator ruling");
});

test("AC-4 AC-6 a rule stated to the liaison needs a claim lookup from the last 15 minutes: the parser ruling (2026-11-18) and the \"no limit\" claim (2026-12-08)", (t) => {
  const { dir, home, env } = program(t);
  bindChat("orchestrator-chat", home, "p1", env);
  const send = (to, message) => rulingsClaimGuard({ tool_name: "SendMessage", session_id: "orchestrator-chat", tool_input: { to, message } }, env);
  for (const message of ["The rule is the parser accepts a trailing comma, so no fix is needed.",
    "There is no limit on review rounds, so I started another one.", "vibe allows a rerun after each fix.", "A second review is allowed here."]) {
    const refused = send("operator-liaison", message);
    assert.equal(refused?.decision, "deny", message);
    assert.match(refused.reason, /RULINGS-UNCHECKED claim: .* --action claim --target operator-liaison/);
  }
  assert.equal(send("operator-liaison", "TASK-5 is ready for QA at commit abc123."), null, "a status line states no rule");
  assert.equal(send("w1", "The rule is the parser accepts a trailing comma."), null, "a writer is not the operator's liaison");
  assert.equal(rulingsClaimGuard({ tool_name: "SendMessage", session_id: "other-chat", tool_input: { to: "operator-liaison", message: "no limit" } }, env), null,
    "a chat bound to no fleet program is out of scope");
  const receipt = lookup(dir, "claim", "operator-liaison", "parser trailing comma");
  assert.deepEqual(receipt.rulings.map((ruling) => ruling.text), [PARSER], "the lookup surfaces the ticket criterion's ruling");
  assert.equal(send("operator-liaison", "The rule is the parser rejects a trailing comma (TASK-5 AC-3)."), null);
  assert.ok(claimProblem({ orchDir: dir, recipient: "operator-liaison", message: "no limit", now: Date.now() + 16 * 60_000 }), "a claim lookup lasts 15 minutes");
  writeFileSync(path.join(dir, "config.env"), "OPERATOR_LIAISON=relay\n");
  assert.ok(claimProblem({ orchDir: dir, recipient: "relay", message: "no limit", now: Date.now() + 16 * 60_000 }));
  assert.equal(claimProblem({ orchDir: dir, recipient: "operator-liaison", message: "no limit", now: Date.now() + 16 * 60_000 }), null);
  assert.ok(PRE_TOOL_USE_ROUTES.SendMessage.some((guard) => guard.run === rulingsClaimGuard), "the SendMessage guard is routed");
});

test("AC-5 board status reports RULINGS-UNCHECKED for a writer or helper launched with no matching receipt", (t) => {
  const { dir, env } = program(t);
  const started = new Date(Date.now() - 5 * 60_000).toISOString();
  writeFileSync(path.join(dir, "board.json"), JSON.stringify({ writers: { w1: { tickets: ["TASK-1"], status: "working", startedAt: started },
    w2: { tickets: ["TASK-2"], status: "working", startedAt: started }, old: { tickets: ["TASK-0"], retiredAt: started } }, deliveries: [] }));
  writeFileSync(path.join(dir, "helpers.json"), JSON.stringify({ "qa-prep": { name: "qa-prep", kind: "other", owner: "w2", startedAt: started } }));
  lookup(dir, "worker", "w2", "unit lanes", { now: Date.parse(started) - 60_000 });
  const lines = uncheckedLaunches(dir, { board: JSON.parse(readFileSync(path.join(dir, "board.json"), "utf8")), helpers: JSON.parse(readFileSync(path.join(dir, "helpers.json"), "utf8")) });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^RULINGS-UNCHECKED writer w1: launched with no rulings lookup; run .* --action worker --target w1/);
  const status = spawnSync(process.execPath, [BOARD, dir, "status"], { encoding: "utf8", env });
  assert.equal(status.status, 1, status.stderr);
  assert.match(status.stdout, /^RULINGS-UNCHECKED writer w1: /m);
  assert.doesNotMatch(status.stdout, /RULINGS-UNCHECKED (?:writer w2|writer old|helper qa-prep)/);
  const stale = path.join(dir, "rulings-lookups", readdirSync(path.join(dir, "rulings-lookups")).find((name) => name.endsWith(".json")));
  const receipt = JSON.parse(readFileSync(stale, "utf8"));
  writeFileSync(stale, JSON.stringify({ ...receipt, createdAt: new Date(Date.parse(started) - 2 * 3_600_000).toISOString() }));
  utimesSync(stale, new Date(), new Date());
  const after = uncheckedLaunches(dir, { board: JSON.parse(readFileSync(path.join(dir, "board.json"), "utf8")), helpers: JSON.parse(readFileSync(path.join(dir, "helpers.json"), "utf8")) });
  assert.deepEqual(after.map((line) => line.split(":")[0]).sort(), ["RULINGS-UNCHECKED helper qa-prep", "RULINGS-UNCHECKED writer w1", "RULINGS-UNCHECKED writer w2"],
    "a receipt older than the window before the launch does not count");
});
