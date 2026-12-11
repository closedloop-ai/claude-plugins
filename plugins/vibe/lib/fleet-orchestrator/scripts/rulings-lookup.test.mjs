import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { fixture as fleetFixture } from "../../../skills/fleet-orchestrator/scripts/fleet-test-support.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VIBE = path.resolve(HERE, "..", "..", "..");
const CHECK = path.join(VIBE, "skills", "handoff", "scripts", "rulings-check.mjs");
const PROVIDER_CHECK = path.join(VIBE, "..", "vibe-closedloop", path.relative(VIBE, CHECK));
const HELPERS = path.join(HERE, "helpers.mjs");
const BOARD = path.join(VIBE, "skills", "fleet-orchestrator", "scripts", "board.mjs");
const WORKER_CHECK = path.join(VIBE, "skills", "fleet-orchestrator", "scripts", "worker-check.mjs");
const REVIEWER = path.join(VIBE, "skills", "vibe", "scripts", "dist", "codex-reviewer.mjs");

// Anonymized rulings shaped like the ones each incident ignored.
const MACHINE = "- Ruling 2026-11-10 (operator message: chat 09:14): never run unit lanes on the daily laptop; use the build machine";
const ROUNDS = "- Ruling 2026-11-12 (operator message: chat 10:02): one final review round per PR, no rerun per fix";
const FREEZE = "- Ruling 2026-11-23 (operator message: chat 08:40): freeze a PR at 10 fixes; a fix that would restart final review waits for the operator";
const PARSER = "- Ruling 2026-11-18 (ticket: TASK-5 AC-4): the criteria parser must never silently drop criteria";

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

function lookup(dir, action, target, query) {
  const result = spawnSync(process.execPath, [CHECK, "--lookup", "--orch-dir", dir, "--action", action,
    "--target", target, "--query", query], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const file = /^receipt (.+)$/m.exec(result.stdout)?.[1];
  assert.ok(file, result.stdout);
  return { ...JSON.parse(readFileSync(file, "utf8")), path: file };
}

test("AC-1 the lookup prints every matching ruling verbatim with its source line and writes a dated receipt", (t) => {
  const { dir, home, env } = program(t);
  const memory = path.join(home, "workflow-memory");
  const body = "Unit lanes run on the build machine.";
  writeFileSync(path.join(home, "notes.md"), `# Notes\n${body}\n`);
  const response = JSON.stringify({ selection: { entries: [{ body, sourcePath: path.join(home, "notes.md") }] } });
  writeFileSync(memory, `#!/bin/sh\nfor arg do last="$arg"; done\nif [ "$last" = "unit lanes laptop" ]; then\n  printf '%s\\n' '${response}'\nelse\n  printf '%s\\n' '{"selection":{"entries":[]}}'\nfi\n`);
  chmodSync(memory, 0o755);
  env.PATH = `${home}${path.delimiter}${env.PATH}`;
  const ran = spawnSync(process.execPath, [PROVIDER_CHECK, "--lookup", "--orch-dir", dir, "--action", "worker", "--target", "TASK-9", "--query", "unit lanes laptop"],
    { encoding: "utf8", env });
  assert.equal(ran.status, 0, ran.stderr);
  assert.match(ran.stdout, new RegExp(`^RULING ${path.join(home, "standing-rulings.md")}:1 ${MACHINE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
  assert.ok(ran.stdout.split("\n").includes(`MEMORY ${home}/notes.md:2 ${body}`));
  const file = /^receipt (.+)$/m.exec(ran.stdout)[1];
  assert.match(path.basename(file), /^\d{8}T\d{6}\.\d{3}Z-worker-TASK-9-/);
  const receipt = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual([receipt.action, receipt.target, receipt.query], ["worker", "TASK-9", "unit lanes laptop"]);
  assert.deepEqual(receipt.rulings.map((ruling) => ruling.text), [MACHINE]);
  assert.equal(receipt.memory.status, "ok");
  const none = spawnSync(process.execPath, [PROVIDER_CHECK, "--lookup", "--orch-dir", dir, "--action", "claim", "--target", "operator", "--query", "storybook taxonomy"], { encoding: "utf8", env });
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /^RULINGS none matched/m);
  assert.doesNotMatch(none.stdout, /^MEMORY /m);
  const generic = spawnSync(process.execPath, [CHECK, "--lookup", "--orch-dir", dir, "--action", "worker", "--target", "TASK-9", "--query", "unit lanes laptop"],
    { encoding: "utf8", env });
  assert.equal(generic.status, 0, generic.stderr);
  assert.match(generic.stdout, /^MEMORY unconfigured: no provider memory query is installed$/m);
  assert.match(generic.stdout, /^RULING .*standing-rulings.md:1 /m);
  const bad = spawnSync(process.execPath, [CHECK, "--lookup", "--orch-dir", dir, "--action", "merge", "--target", "x", "--query", "y"], { encoding: "utf8", env });
  assert.notEqual(bad.status, 0);
});

test("AC-1 a review lookup always cites the round limits, whatever words it searched", (t) => {
  const { dir } = program(t);
  const receipt = lookup(dir, "review", "TASK-7", "visual polish");
  assert.deepEqual(receipt.rulings.map((ruling) => ruling.text), [ROUNDS, FREEZE]);
});

test("AC-1 the CLI queries workflow-memory without extra fleet configuration and cites the source line", (t) => {
  const { dir, home, env } = program(t);
  const source = path.join(home, "memory-record.md");
  const body = "Operator ruling: unit lanes stay off the daily machine.";
  writeFileSync(source, `# Memory\n\n${body}\n`);
  const memory = path.join(home, "workflow-memory");
  writeFileSync(memory, "#!/bin/sh\n[ \"$1\" = query ] && cat " + JSON.stringify(path.join(home, "response.json")) + "\n");
  writeFileSync(path.join(home, "response.json"), JSON.stringify({ selection: { entries: [{ body, sourcePath: source }] } }));
  chmodSync(memory, 0o755);
  const result = spawnSync(process.execPath, [PROVIDER_CHECK, "--lookup", "--orch-dir", dir, "--action", "worker", "--target", "TASK-9", "--query", "unit lanes"], {
    encoding: "utf8", env: { ...env, PATH: `${home}${path.delimiter}${env.PATH}` },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.split("\n").includes(`MEMORY ${source}:3 ${body}`), result.stdout);
});

test("AC-2 AC-6 helpers start records the standing machine ruling without a prior lookup", (t) => {
  const { dir, env } = program(t);
  const result = spawnSync(process.execPath, [HELPERS, dir, "start", "lane-runner", "--ticket", "TASK-3"], { encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);
  const folder = path.join(dir, "rulings-lookups");
  const event = JSON.parse(readFileSync(path.join(folder, "launches.jsonl"), "utf8"));
  const receipt = JSON.parse(readFileSync(path.join(folder, event.receipt), "utf8"));
  assert.equal(receipt.action, "worker");
  assert.equal(receipt.target, "lane-runner");
  assert.ok(receipt.sources.some(({ file, status }) => file.endsWith("standing-rulings.md") && status === "read"));
  assert.deepEqual(lookup(dir, "worker", "TASK-3", "unit lanes laptop").rulings.map(({ text }) => text), [MACHINE]);
});

test("AC-2 fleet.sh looks up new writer turns and retries at the launch boundary", (t) => {
  const f = fleetFixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(path.join(f.orch, "rulings.md"), `${MACHINE}\n`);
  const command = (kind, name) => f.run(["local", "session", kind, name, "--prompt-file", f.prompt, "--ticket", "TASK-3"]);
  for (const [kind, name] of [["turn", "w1"], ["fresh", "w2"]]) {
    const result = command(kind, name);
    assert.notEqual(result.status, 76, result.stderr);
  }
  const events = readFileSync(path.join(f.orch, "rulings-lookups", "launches.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(events.map(({ action, names }) => [action, names]), [["worker", ["w1", "TASK-3"]], ["retry", ["w2", "TASK-3"]]]);
});

test("AC-6 the standalone lookup surfaces the parser's acceptance criterion before a process claim", (t) => {
  const { dir, env } = program(t);
  const result = spawnSync(process.execPath, [CHECK, "--lookup", "--orch-dir", dir, "--action", "claim", "--target", "TASK-5",
    "--query", "criteria parser silently drop"], { encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.split("\n").some(line => line.endsWith(PARSER)));
});

function acceptedReview(dir, target = "TASK-7") {
  writeFileSync(path.join(dir, "helpers.json"), JSON.stringify({
    final: { kind: "reviewer", ticket: target, acceptedAt: new Date().toISOString() },
  }));
}

/** Stop at argument validation after admission, before starting any reviewer. */
function review(dir, env, cli = REVIEWER, target = "TASK-7") {
  return spawnSync(process.execPath, [cli, "run", "--orch-dir", dir, "--helper", "retry-review",
    "--worktree", dir, "--model", "gpt-5.5", "--target", target], { encoding: "utf8", env });
}

test("AR-01 reviewer CLI consults the live round limit even with caller-supplied lookup files", (t) => {
  const { dir, env } = program(t);
  acceptedReview(dir);
  const receipt = lookup(dir, "review", "TASK-7", "another review");
  writeFileSync(receipt.path, JSON.stringify({ ...receipt, rulings: [] }));
  assert.match(review(dir, env).stderr, /RULINGS-ROUND-LIMIT/);
  rmSync(receipt.path);
  assert.match(review(dir, env).stderr, /RULINGS-ROUND-LIMIT/);
});

test("AR-02 reviewer CLI requires a sourced operator quote in the live program", (t) => {
  const { dir, home, env } = program(t);
  acceptedReview(dir);
  const programFile = path.join(dir, "rulings.md");
  const rules = readFileSync(programFile, "utf8");
  const quote = '"run another final review round on TASK-7 after the data fix"';
  const allow = `- Ruling 2026-12-08 (operator message: chat 16:05): ${quote}\n`;
  for (const entry of [
    `- Ruling 2026-12-08 (operator message): ${quote}\n`,
    `- Ruling 2026-12-08 (orchestrator): ${quote}\n`,
    '- Ruling 2026-12-08 (operator message: chat 16:05): "run another final review round on TASK-8"\n',
  ]) {
    writeFileSync(programFile, rules + entry);
    lookup(dir, "review", "TASK-7", "another review");
    assert.match(review(dir, env).stderr, /RULINGS-ROUND-LIMIT/, entry);
  }
  writeFileSync(path.join(home, "standing-rulings.md"), allow);
  writeFileSync(programFile, rules);
  lookup(dir, "review", "TASK-7", "another review");
  assert.match(review(dir, env).stderr, /RULINGS-ROUND-LIMIT/, "standing rules cannot authorize this program's extra round");
  writeFileSync(programFile, rules + allow);
  lookup(dir, "review", "TASK-7", "another review");
  assert.match(review(dir, env).stderr, /Missing --role/);
  writeFileSync(programFile, rules);
  writeFileSync(path.join(home, "standing-rulings.md"), "");
  assert.match(review(dir, env).stderr, /RULINGS-ROUND-LIMIT/, "removing the live exception does not leave an authorization in a receipt");
});

test("reviewer CLI uses only the selected extra-round option from a sourced numbered ruling", (t) => {
  const { dir, env } = program(t);
  const target = "#42";
  acceptedReview(dir, target);
  const programFile = path.join(dir, "rulings.md");
  const rules = readFileSync(programFile, "utf8");
  const question = "Q7: How should we proceed with PR #42? 1 approve one adversarial review 2 accept the completed review";
  const verify = (answer, words, expected) => {
    const record = `- Ruling 2026-12-08 (operator message: chat 16:05): Answer: ${JSON.stringify(answer)}; Question: ${JSON.stringify(words)}`;
    writeFileSync(programFile, `${rules}${record}\n`);
    assert.match(review(dir, env, REVIEWER, target).stderr, expected, record);
  };
  verify("2", question, /RULINGS-ROUND-LIMIT/);
  verify("1", question.replace("#42", "#43"), /RULINGS-ROUND-LIMIT/);
  verify("1", "Q7: What review should we run? 1) Approve one adversarial review for PR #43. 2) Review PR #42.", /RULINGS-ROUND-LIMIT/);
  verify("1", question.replace("review 2", "review for PR #43 2"), /RULINGS-ROUND-LIMIT/);
  verify("1", question, /Missing --role/);
  verify("1", "Q7: What review should we run? 1) Approve one additional review for PR #42. 2) Keep the completed review.", /Missing --role/);
});

test("AR-03 helpers start records a fresh launcher lookup despite a caller's old clock", (t) => {
  const { dir, env } = program(t);
  const old = Date.now() - 2 * 3_600_000;
  const receipt = lookup(dir, "worker", "lane-runner", "old lookup");
  writeFileSync(receipt.path, JSON.stringify({ ...receipt, createdAt: new Date(old).toISOString() }));
  const before = Date.now();
  const result = spawnSync(process.execPath, [HELPERS, dir, "start", "lane-runner", "--now", new Date(old).toISOString()], { encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);
  const record = JSON.parse(readFileSync(path.join(dir, "rulings-lookups", "launches.jsonl"), "utf8"));
  assert.ok(Date.parse(record.at) >= before);
  assert.notEqual(path.basename(record.receipt), path.basename(receipt.path));
});

test("AR-04 reviewer and helper launchers refuse a modern fleet program missing rulings.md", (t) => {
  const { dir, env } = program(t);
  rmSync(path.join(dir, "rulings.md"));
  assert.match(review(dir, env).stderr, /cannot read the program rulings\.md/i);
  const helper = spawnSync(process.execPath, [HELPERS, dir, "start", "lane-runner"], { encoding: "utf8", env });
  assert.notEqual(helper.status, 0);
  assert.match(helper.stderr, /cannot read the program rulings\.md/i);
});

test("AR-05 the bundled lookup and reviewer refuse a failed configured memory query", (t) => {
  const { dir, home, env } = program(t, { rulings: [], standing: [] });
  acceptedReview(dir);
  const binary = path.join(home, "workflow-memory");
  env.PATH = `${home}${path.delimiter}${env.PATH}`;
  writeFileSync(binary, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const cli = path.join(VIBE, "..", "vibe-closedloop", path.relative(VIBE, REVIEWER));
  const preview = spawnSync(process.execPath, [PROVIDER_CHECK, "--lookup", "--orch-dir", dir, "--action", "review",
    "--target", "TASK-7", "--query", "review rounds"], { encoding: "utf8", env });
  assert.notEqual(preview.status, 0);
  assert.match(review(dir, env, cli).stderr, /repo memory lookup failed/i);
});

test("AR-05 the bundled reviewer enforces a memory-only round limit", (t) => {
  const { dir, home, env } = program(t, { rulings: [], standing: [] });
  acceptedReview(dir);
  const binary = path.join(home, "workflow-memory");
  env.PATH = `${home}${path.delimiter}${env.PATH}`;
  const cli = path.join(VIBE, "..", "vibe-closedloop", path.relative(VIBE, REVIEWER));
  const sourcePath = path.join(home, "rounds.md");
  const body = "Operator ruling: one final review round per PR.";
  writeFileSync(sourcePath, `${body}\n`);
  const reply = JSON.stringify({ selection: { entries: [{ body, sourcePath }] } });
  writeFileSync(binary, `#!/bin/sh\nprintf '%s\\n' '${reply}'\n`, { mode: 0o755 });
  const preview = spawnSync(process.execPath, [PROVIDER_CHECK, "--lookup", "--orch-dir", dir, "--action", "review",
    "--target", "TASK-7", "--query", "review rounds"], { encoding: "utf8", env });
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /MEMORY .*rounds\.md:1/);
  assert.match(review(dir, env, cli).stderr, /RULINGS-ROUND-LIMIT.*rounds\.md:1/);
});

test("AR-06 board and worker-check audit recorded launches after retirement or stop", (t) => {
  const { dir, env } = program(t);
  const at = new Date().toISOString();
  writeFileSync(path.join(dir, "board.json"), JSON.stringify({ writers: {
    retired: { tickets: ["TASK-1"], startedAt: at, retiredAt: at, status: "DONE" },
  }, deliveries: [] }));
  writeFileSync(path.join(dir, "helpers.json"), JSON.stringify({ stopped: { name: "stopped", kind: "other", startedAt: at, stoppedAt: at } }));
  const preview = lookup(dir, "worker", "stopped", "worker");
  const folder = path.dirname(preview.path);
  lookup(dir, "worker", "verified", "worker");
  const registered = spawnSync(process.execPath, [HELPERS, dir, "start", "verified"], { encoding: "utf8", env });
  assert.equal(registered.status, 0, registered.stderr);
  const events = path.join(folder, "launches.jsonl");
  const valid = readFileSync(events, "utf8");
  writeFileSync(events, valid + JSON.stringify({ version: 2, action: "retry", names: ["retry-one"], at, receipt: "missing.json" }) + "\n");
  for (const [tool, args] of [[BOARD, [dir, "status"]], [WORKER_CHECK, ["run", dir]]]) {
    const result = spawnSync(process.execPath, [tool, ...args], { encoding: "utf8", env });
    assert.match(result.stdout, /^RULINGS-UNCHECKED writer retired:/m);
    assert.match(result.stdout, /^RULINGS-UNCHECKED helper stopped:/m);
    assert.match(result.stdout, /^RULINGS-UNCHECKED launch retry-one:.*retry/m);
    assert.doesNotMatch(result.stdout, /^RULINGS-UNCHECKED helper verified:/m);
  }
});
