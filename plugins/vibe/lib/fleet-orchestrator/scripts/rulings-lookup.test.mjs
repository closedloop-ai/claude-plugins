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
const SCOPE = path.join(HERE, "rulings-scope.mjs");
const PROVIDER_CHECK = path.join(VIBE, "..", "vibe-closedloop", path.relative(VIBE, CHECK));
const HELPERS = path.join(HERE, "helpers.mjs");
const BOARD = path.join(VIBE, "skills", "fleet-orchestrator", "scripts", "board.mjs");
const WORKER_CHECK = path.join(VIBE, "skills", "fleet-orchestrator", "scripts", "worker-check.mjs");
const REVIEWER = path.join(VIBE, "skills", "vibe", "scripts", "dist", "codex-reviewer.mjs");

// Anonymized rulings shaped like the ones each incident ignored.
const MACHINE = "- Ruling 2026-11-10 (operator message: chat 09:14): never run unit lanes on the daily laptop; use the build machine";
const FREEZE = "- Ruling 2026-11-23 (operator message: chat 08:40): freeze a PR at 10 fixes; a fix that would restart final review waits for the operator";
const PARSER = "- Ruling 2026-11-18 (ticket: TASK-5 AC-4): the criteria parser must never silently drop criteria";

/** A fleet home with one bound-able program whose rulings and standing rulings are given. */
function program(t, { rulings = [FREEZE, PARSER], standing = [MACHINE], config = "" } = {}) {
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

/** Stop at argument validation after admission, before starting any reviewer. */
function review(dir, env, cli = REVIEWER, target = "TASK-7") {
  return spawnSync(process.execPath, [cli, "run", "--orch-dir", dir, "--helper", "retry-review",
    "--worktree", dir, "--model", "gpt-5.5", "--target", target], { encoding: "utf8", env });
}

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

const advisoryCodes = (dir) => readFileSync(path.join(dir, "vibe-policy-advisories.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line).code);

test("ISS-15882 AC-1: a heading or its body can match by query or target and return the entire section", (t) => {
  const section = [
    "## 2031-03-04, operator (chat): Amber signal for TASK-11",
    "",
    "> Move the marker to the north quay.",
    "### Details",
    "The exception covers TASK-12.",
  ];
  const { dir } = program(t, { rulings: [...section, "## Schedule", "Pine lantern."], standing: [] });
  const hit = { source: path.join(dir, "rulings.md"), line: 3, text: section.join("\n") };
  for (const [target, query] of [["other", "amber signal"], ["other", "north quay"], ["TASK-11", "x"], ["TASK-12", "x"]]) {
    assert.deepEqual(lookup(dir, "worker", target, query).rulings, [hit]);
  }
  assert.deepEqual(lookup(dir, "worker", "other", "pine lantern").rulings, []);
});

test("ISS-15882 AC-2: grouping headings never become rulings and entries under them each appear once", (t) => {
  const first = '- Ruling (operator, 2031-03-04, chat): "Copper tags for TASK-22."';
  const second = '- Ruling (operator, 2031-03-05, chat): "Copper tags for TASK-23."';
  const { dir } = program(t, { standing: ["## Copper tags", first, "### 2031-03-05, operator (chat)", second],
    rulings: ["## 2031-03-03, operator (chat): Copper tags", "> Use a round tag."] });
  const receipt = lookup(dir, "claim", "other", "copper tags");
  assert.deepEqual(receipt.rulings.map(({ line, text }) => [line, text]), [
    [3, "## 2031-03-03, operator (chat): Copper tags\n> Use a round tag."], [2, first], [4, second],
  ]);
  assert.deepEqual(receipt.warnings, []);
});

test("ISS-15882 AC-3: orchestrator headings and their quotes stay out of human rulings", (t) => {
  const { dir } = program(t, { rulings: [
    "## 2031-03-04, operator (chat): Violet boards",
    "> Hang the boards by the shed.",
    "### 2031-03-05, (orchestrator): Violet boards",
    "> Put the spare boards in the loft.",
    '- Ruling (orchestrator, 2031-03-05): "Violet boards go on the cart."',
    '- Ruling (operator, 2031-03-05, chat): "Violet boards need a tag."',
  ], standing: [] });
  const receipt = lookup(dir, "claim", "other", "violet boards");
  assert.deepEqual(receipt.rulings.map(({ line }) => line), [3, 8]);
  assert.doesNotMatch(receipt.rulings[0].text, /orchestrator|loft|cart/);
  assert.deepEqual(receipt.warnings, []);
  assert.deepEqual(lookup(dir, "claim", "other", "spare boards").rulings, []);
});

test("ISS-15882 AC-4: launch and ticket lookup cite the same heading and list records", (t) => {
  const { dir, env } = program(t, { rulings: [
    "## 2031-03-04, operator (chat): Copper tags",
    "<!-- scope: WORK-17; retire: manual -->",
    "> Label the boxes for WORK-17.",
    '- Ruling (operator, 2031-03-05, chat): "Label the shelves for WORK-17."',
    "<!-- scope: WORK-17; retire: manual -->",
    "## Notes",
    "> Check the cupboards.",
  ], standing: [] });
  const required = spawnSync(process.execPath, [CHECK, "--require", "--orch-dir", dir, "--action", "worker", "--target", "WORK-17"],
    { encoding: "utf8", env });
  assert.equal(required.status, 0, required.stderr);
  const folder = path.join(dir, "rulings-lookups");
  const launch = JSON.parse(readFileSync(path.join(folder, "launches.jsonl"), "utf8"));
  const receipt = JSON.parse(readFileSync(path.join(folder, launch.receipt), "utf8"));
  const scoped = spawnSync(process.execPath, [SCOPE, "--orch-dir", dir, "--ticket", "WORK-17"], { encoding: "utf8", env });
  assert.equal(scoped.status, 0, scoped.stderr);
  const { groups, warnings } = JSON.parse(scoped.stdout);
  assert.deepEqual(groups.applicable.map(({ line }) => line), [3, 6]);
  assert.deepEqual(groups.applicable.map(({ source, line, text }) => ({ source, line, text })), receipt.rulings);
  assert.deepEqual(warnings, receipt.warnings);
  assert.match(warnings[0], /line 9$/);
});

test("ISS-15882 AC-5: a partial lookup reports unread entry counts and source lines even when it finds a match", (t) => {
  const { dir, env } = program(t, { rulings: [
    "## Ledger notes",
    "2031-03-03: Paint the boards.",
    "",
    "> Label the crates.",
    "> Mark the lids too.",
    "",
    "```md",
    "2031-03-04: Example entry",
    "```",
    '- Ruling (operator, 2031-03-05, chat): "Sort the markers."',
  ], standing: ["## 2031-03-06: Fold the maps", "> Use the top drawer."] });
  for (const query of ["unrelated words", "sort the markers"]) {
    const result = spawnSync(process.execPath, [CHECK, "--lookup", "--orch-dir", dir, "--action", "claim", "--target", "other", "--query", query],
      { encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /rulings\.md: 2 unread ruling candidates at lines 4, 6\b/);
    assert.match(result.stdout, /standing-rulings\.md: 1 unread ruling candidate at line 1\b/);
    assert.doesNotMatch(result.stdout, /RULINGS none matched/);
    if (query === "unrelated words") assert.match(result.stdout, /RULINGS incomplete lookup/);
    else assert.match(result.stdout, /RULING .*rulings\.md:12 /);
  }
});

test("ISS-15882 AC-6: an unread entry warns, records, and still starts a helper", (t) => {
  const { dir, env } = program(t, { rulings: [
    "2031-03-03: Check the dry storage.",
    "## 2031-03-04, operator (chat): TASK-24 uses yellow labels",
    "> Print a second copy.",
  ], standing: [] });
  const result = spawnSync(process.execPath, [HELPERS, dir, "start", "labeler", "--ticket", "TASK-24"], { encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Warning \[RULINGS_UNREAD_ENTRIES\].*line 3/);
  assert.ok(advisoryCodes(dir).includes("RULINGS_UNREAD_ENTRIES"));
  assert.ok(JSON.parse(readFileSync(path.join(dir, "helpers.json"), "utf8")).labeler.startedAt);
  const folder = path.join(dir, "rulings-lookups");
  const launch = JSON.parse(readFileSync(path.join(folder, "launches.jsonl"), "utf8"));
  const receipt = JSON.parse(readFileSync(path.join(folder, launch.receipt), "utf8"));
  assert.deepEqual(receipt.rulings.map(({ line }) => line), [4]);
  assert.match(receipt.warnings[0], /line 3$/);
});

test("ISS-15882 AC-7: the two spellings return equivalent decisions alone and both records in a mixed file", (t) => {
  const heading = ["## 2031-03-04, operator (chat): Keep the short ladder", '> "Leave it in the shed."'];
  const bullet = '- Ruling (operator, 2031-03-04, chat): "Keep the short ladder."';
  for (const [entries, expected] of [[heading, [heading.join("\n")]], [[bullet], [bullet]], [[...heading, bullet], [heading.join("\n"), bullet]]]) {
    const { dir } = program(t, { rulings: entries, standing: [] });
    assert.deepEqual(lookup(dir, "claim", "other", "short ladder").rulings.map(({ text }) => text), expected);
  }
});

test("dated attribution works before or after the date, inside or outside parentheses, and in quoted list items", (t) => {
  const decision = 'Leave the copper marker on the shelf.';
  const cases = [
    ["name, date, time and topic", "- {speaker}, 2031-03-04 8:15 AM CT, on the shed: {decision}"],
    ["name with a parenthesized date", "- {speaker} (2031-03-04 ~8:15 AM CT, chat): {decision}"],
    ["direction with a topic after the source", "- Direction ({speaker}, 2031-03-04 8:15 AM CT), on the shed: {decision}"],
    ["correction with the date before the name", "- Correction (2031-03-04, {speaker}, chat): {decision}"],
    ["relayed ruling with a month name", "- Relayed ruling ({speaker} via the chat, relayed ~8:15 AM CT March 4): {decision}"],
    ["time before a month name", "- 8:15 AM CT March 4 Ruling ({speaker}, chat): {decision}"],
    ["date and time before a bare name", "- 2031-03-04 ~8:15 AM CT, {speaker} (chat): {decision}"],
    ["clarification with a quoted locator", '- Clarification ({speaker}, chat: "shed: labels", March 4), on storage: {decision}'],
    ["ruling nested in a quoted list", ">   - Ruling ({speaker}, 2031-03-04), on the shed: {decision}"],
    ["standing rule", "- Standing rule ({speaker}, Mar 4, 2031 8:15 AM CT): {decision}"],
    ["arbitrary record label", "- R-COPPER-SHELF ({speaker}, 2031-03-04): {decision}"],
    ["date followed by a separator and attribution", "- 2031-03-04: Ruling ({speaker}, chat): {decision}"],
    ["an attributed heading with a trailing date", "## R-COPPER-SHELF ({speaker}, 2031-03-04)\n\n> {decision}"],
    ["an attributed heading inside a quote", "> ## R-COPPER-SHELF ({speaker}, March 4)\n>\n> {decision}"],
    ["an attributed item under a date divider", "## March 4\n- {speaker} (chat): {decision}"],
  ];
  const operational = ["orchestrator", "coordinator", "Cloud Worker", "Review Agent"];
  const rulings = [], expected = [];
  for (const [index, [kind, pattern]] of cases.entries()) {
    const fill = (speaker) => pattern.replace("{speaker}", speaker).replace("{decision}", decision);
    rulings.push("# Fixture");
    const input = fill("Archive Owner").split("\n");
    const isDivider = kind.includes("divider");
    expected.push({ kind, line: rulings.length + (isDivider ? 4 : 3), text: (isDivider ? input.slice(1) : input).join("\n") });
    rulings.push(...input, "# Fixture", ...fill(operational[index % operational.length]).split("\n"));
  }
  const { dir } = program(t, { rulings, standing: ['- Ruling (Archive Owner, chat): "Oil the latch."'] });
  const receipt = lookup(dir, "claim", "other", "copper marker");
  const hits = receipt.rulings.map(({ line, text }) => ({ line, text }));
  for (const { kind, ...record } of expected) assert.deepEqual(hits.find(({ line }) => line === record.line), record, kind);
  assert.equal(hits.length, expected.length, "operational entries stay out");
  assert.deepEqual(receipt.unclassified, []);
  assert.deepEqual(receipt.warnings, []);
});

test("an attributed heading without an inline decision can match by its label", (t) => {
  const { dir } = program(t, { rulings: ["## R-COPPER-SHELF (operator, March 4)", "", "> Keep the lid closed."], standing: [] });
  assert.equal(lookup(dir, "worker", "R-COPPER-SHELF", "unrelated").rulings[0].line, 3);
});

test("dated notes and unestablished speakers never borrow authority from a capitalized label", (t) => {
  const words = "The shelf is blue.";
  const pairs = [
    ["- Evidence (2031-03-04): {words}", "- Workshop (2031-03-04): {words}"],
    ["- Note 2031-03-04: {words}", "- Workshop 2031-03-04: {words}"],
    ["- Merged (2031-03-04): {words}", "- Workshop (2031-03-04): {words}"],
    ["- 2031-03-04 Correction: {words}", "- 2031-03-04 Workshop: {words}"],
    ["## Status (2031-03-04)\n\n{words}", "## Workshop (2031-03-04)\n\n{words}"],
    ["- Correction (questions desk, 2031-03-04): {words}", "- Correction (Workshop, 2031-03-04): {words}"],
    ["- Direction (team-lead, 2031-03-04): {words}", "- Direction (Workshop, 2031-03-04): {words}"],
    ["- Decision (Codex, 2031-03-04): {words}", "- Decision (Workshop, 2031-03-04): {words}"],
    ["- Workshop (unlisted desk, 2031-03-04): {words}", "- Decision (Workshop, 2031-03-04): {words}"],
  ];
  const rulings = [], classified = [], unclassified = [];
  for (const [unknown, established] of pairs) {
    for (const [pattern, expected] of [[unknown, unclassified], [established, classified]]) {
      const text = pattern.replace("{words}", words);
      rulings.push("# Fixture");
      expected.push({ line: rulings.length + 3, text });
      rulings.push(...text.split("\n"));
    }
  }
  const { dir } = program(t, { rulings, standing: ['- Ruling (Workshop, chat): "Oil the latch."'] });
  const result = lookup(dir, "claim", "other", "shelf is blue");
  const cite = ({ line, text }) => ({ line, text });
  assert.deepEqual(result.rulings.map(cite), classified);
  assert.deepEqual(result.unclassified.map(cite), unclassified);
});

test("an attributed heading owns list items without their own established ruling", (t) => {
  const heading = "## R-SHELF (operator, 2031-03-04)";
  for (const item of [
    '- Shelf colour (Archive Owner, operator request): "blue"',
    '- "blue"',
    "- 2031-03-05: the shelf is blue",
  ]) {
    const { dir } = program(t, { rulings: [heading, "", item], standing: [] });
    const receipt = lookup(dir, "claim", "other", "blue");
    assert.deepEqual(receipt.rulings.map(({ line, text }) => ({ line, text })), [{ line: 3, text: [heading, "", item].join("\n") }]);
    assert.deepEqual(receipt.unclassified, []);
    assert.deepEqual(receipt.warnings, []);
  }
});

test("unclassified query and target matches are cited separately and only the rest are summarized", (t) => {
  const { dir, env } = program(t, { rulings: [
    "- 2031-03-04: Store spare washers.",
    "- 2031-03-05: Air the cupboard.",
    "- 2031-03-06: Move the old hooks.",
    "",
    "> The crates use violet ink.",
    "> Refill the pots on Friday.",
    "",
    '- "WORK-17 uses a square marker."',
    '- Direction (coordinator, March 4): "WORK-17 uses violet ink."',
    '- Direction (operator, chat): "WORK-17 needs fresh paper."',
    '- Cross-reference to `## WORK-17 (operator, March 4)`.',
  ], standing: [] });
  const preview = spawnSync(process.execPath, [CHECK, "--lookup", "--orch-dir", dir, "--action", "claim",
    "--target", "WORK-17", "--query", "refill the pots"], { encoding: "utf8", env });
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /^UNCLASSIFIED .*rulings\.md:7 > The crates use violet ink\.\n  > Refill the pots on Friday\./m);
  assert.match(preview.stdout, /^UNCLASSIFIED .*rulings\.md:10 - "WORK-17 uses a square marker\."/m);
  assert.match(preview.stdout, /^UNCLASSIFIED .*rulings\.md:12 .*WORK-17 needs fresh paper/m);
  assert.match(preview.stdout, /3 unread ruling candidates at lines 3-5/);
  assert.doesNotMatch(preview.stdout, /none matched|coordinator|^RULING /m);
  const snapshot = JSON.parse(readFileSync(/^receipt (.+)$/m.exec(preview.stdout)[1], "utf8"));
  assert.deepEqual(snapshot.rulings, []);
  assert.deepEqual(snapshot.unclassified.map(({ line }) => line), [7, 10, 12]);

  const scoped = spawnSync(process.execPath, [SCOPE, "--orch-dir", dir, "--ticket", "WORK-17"], { encoding: "utf8", env });
  assert.equal(scoped.status, 0, scoped.stderr);
  const { unclassified, groups } = JSON.parse(scoped.stdout);
  assert.deepEqual(unclassified.map(({ line }) => line), [10, 12]);
  assert.deepEqual(groups.applicable, []);

  const launch = spawnSync(process.execPath, [CHECK, "--require", "--orch-dir", dir, "--action", "worker", "--target", "WORK-17"],
    { encoding: "utf8", env });
  assert.equal(launch.status, 0, launch.stderr);
  assert.match(launch.stderr, /^UNCLASSIFIED .*rulings\.md:10 /m);
});

test("AR-04 reviewer and helper launchers warn, record and continue for a modern fleet program missing rulings.md", (t) => {
  const { dir, env } = program(t);
  rmSync(path.join(dir, "rulings.md"));
  const reviewer = review(dir, env);
  assert.match(reviewer.stderr, /^Warning \[RULINGS_SOURCE_UNAVAILABLE\]: Cannot read the program rulings\.md/m);
  assert.doesNotMatch(reviewer.stderr, /^Cannot read the program rulings\.md\. Restore it/m, "the launch is not refused over it");
  const helper = spawnSync(process.execPath, [HELPERS, dir, "start", "lane-runner"], { encoding: "utf8", env });
  assert.equal(helper.status, 0, helper.stderr);
  assert.match(helper.stderr, /^Warning \[RULINGS_SOURCE_UNAVAILABLE\]: Cannot read the program rulings\.md \(ENOENT\); the lookup continues without it/m);
  assert.match(helper.stderr, /^VIBE_POLICY_ADVISORY .*"code":"RULINGS_SOURCE_UNAVAILABLE"/m);
  assert.ok(JSON.parse(readFileSync(path.join(dir, "helpers.json"), "utf8"))["lane-runner"].startedAt, "the helper started");
  const launches = readFileSync(path.join(dir, "rulings-lookups", "launches.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const receipt = JSON.parse(readFileSync(path.join(dir, "rulings-lookups", launches.at(-1).receipt), "utf8"));
  assert.equal(receipt.sources[0].status, "unavailable", "the receipt records the unread index");
  assert.equal(receipt.sources[1].status, "read", "standing rulings are still read");
  assert.ok(advisoryCodes(dir).every((code) => code === "RULINGS_SOURCE_UNAVAILABLE"));
});

test("AR-05 the bundled lookup and reviewer warn, record and continue on a failed configured memory query", (t) => {
  const { dir, home, env } = program(t, { rulings: [], standing: [] });
  const binary = path.join(home, "workflow-memory");
  env.PATH = `${home}${path.delimiter}${env.PATH}`;
  writeFileSync(binary, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const cli = path.join(VIBE, "..", "vibe-closedloop", path.relative(VIBE, REVIEWER));
  const preview = spawnSync(process.execPath, [PROVIDER_CHECK, "--lookup", "--orch-dir", dir, "--action", "review",
    "--target", "TASK-7", "--query", "review rounds"], { encoding: "utf8", env });
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stderr, /^Warning \[RULINGS_MEMORY_UNAVAILABLE\]: Repo memory lookup failed: the configured search did not return usable results/m);
  assert.match(preview.stdout, /^MEMORY failed: /m);
  assert.match(preview.stdout, /^receipt /m, "the lookup still writes its receipt");
  const reviewer = review(dir, env, cli);
  assert.match(reviewer.stderr, /^Warning \[RULINGS_MEMORY_UNAVAILABLE\]: Repo memory lookup failed/m);
  assert.doesNotMatch(reviewer.stderr, /Restore it and retry/, "the launch is not refused over it");
  assert.ok(advisoryCodes(dir).length >= 2 && advisoryCodes(dir).every((code) => code === "RULINGS_MEMORY_UNAVAILABLE"));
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

test("the keyword lookup cites the run ledger and research index alongside existing sources", t => {
  const { dir, home, env } = program(t);
  const body = "unit lanes laptop memory entry";
  const memory = path.join(home, "workflow-memory");
  const notes = path.join(home, "notes.md");
  writeFileSync(notes, body + "\n");
  const response = JSON.stringify({ selection: { entries: [{ body, sourcePath: notes }] } });
  writeFileSync(memory, `#!/bin/sh\nprintf '%s\\n' '${response}'\n`, { mode: 0o755 });
  env.PATH = `${home}${path.delimiter}${env.PATH}`;
  writeFileSync(path.join(dir, "experiments.md"), "- unit lanes laptop result\n");
  writeFileSync(path.join(dir, "research.md"), "- unit lanes laptop research\n");
  const result = spawnSync(process.execPath, [PROVIDER_CHECK, "--lookup", "--orch-dir", dir, "--action", "worker", "--target", "TASK-9", "--query", "unit lanes laptop"], { encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^RULING .*standing-rulings\.md:1 /m);
  assert.match(result.stdout, /^MEMORY .*notes\.md:1 unit lanes laptop memory entry$/m);
  assert.match(result.stdout, /^RUN experiments\.md:1 - unit lanes laptop result$/m);
  assert.match(result.stdout, /^RUN research\.md:1 - unit lanes laptop research$/m);
});
