import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { fleetResume, reinvokeLine } from "./fleet-resume.mjs";
import { SESSION_START_GUARDS } from "./session-start.mjs";
import { recordHookSkill } from "./hook-session-scope.mjs";
import { migrateRulingSkillIds } from "../lib/fleet-orchestrator/scripts/ruling-skill-ids.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SESSION_START = path.join(HERE, "session-start.mjs");

function fleetHome(t) {
  const home = mkdtempSync(path.join(tmpdir(), "vibe-fleet-resume-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const program = path.join(home, "programs", "ticket-fixes");
  mkdirSync(program, { recursive: true });
  writeFileSync(path.join(home, "current"), "ticket-fixes\n");
  writeFileSync(path.join(program, "rulings.md"), "- Ruling 2026-10-22 (operator message): design only\n");
  writeFileSync(path.join(program, "resume-log.md"),
    "## 2026-10-22 18:47\n- Pending: operator ruling on how to proceed\n\n## 2026-10-22 18:55\n- Ruling (operator): \"I don't want to build anything yet\"\n- Program: PRD-800 design from scratch\n");
  const transcript = path.join(home, "transcript.jsonl");
  writeFileSync(transcript, `${JSON.stringify({ type: "user", isMeta: true, message: { content: "Base directory for this skill: /plugins/vibe/skills/fleet-orchestrator" } })}\n`);
  return { home, program, transcript };
}

// Two compactions were followed by actions on the summary alone, never the resume log (2026-10-22, 2026-10-26).
test("after a compaction an orchestrator gets the resume reading list and the last resume-log entry", (t) => {
  const { home, program, transcript } = fleetHome(t);
  const event = { hook_event_name: "SessionStart", source: "compact", transcript_path: transcript };
  const context = fleetResume(event, { FLEET_HOME: home })?.context ?? "";
  assert.match(context, /fleet-home\.mjs" resume/);
  assert.match(context, /all READ files in one request/);
  assert.match(context, /Read long append-only files from the end/);
  assert.ok(context.includes(`READ ${path.join(program, "resume-log.md")}`), context);
  assert.ok(context.includes(`READ ${path.join(program, "rulings.md")}`), context);
  assert.match(context, /## 2026-10-22 18:55\n- Ruling \(operator\): "I don't want to build anything yet"\n- Program: PRD-800 design from scratch/);
  assert.doesNotMatch(context, /Pending: operator ruling on how to proceed/, "only the last entry is quoted");
  assert.equal(context.split("\n")[0], reinvokeLine(), "the first line says to load the skill again (operator ruling, 2026-11-11)");
  // It names the skill of the installed vibe: in this checkout, plugins/vibe, published as vibe-generic.
  assert.match(reinvokeLine(), /`vibe-generic:fleet-orchestrator`/);
});

test("a recorded fleet skill still supplies resume context when the transcript is absent", (t) => {
  const { home } = fleetHome(t);
  recordHookSkill("fleet-session", "vibe:fleet-orchestrator", home);
  assert.match(fleetResume({ source: "compact", session_id: "fleet-session", transcript_path: null }, { FLEET_HOME: home, HOME: home })?.context ?? "", /resume-log/);
});

test("it stays silent outside a compaction, outside an orchestrator session and without an active program", (t) => {
  const { home, transcript } = fleetHome(t);
  const env = { FLEET_HOME: home };
  assert.equal(fleetResume({ source: "startup", transcript_path: transcript }, env), null);
  const worker = path.join(home, "worker.jsonl");
  writeFileSync(worker, `${JSON.stringify({ type: "user", message: "fix the table" })}\n`);
  assert.equal(fleetResume({ source: "compact", transcript_path: worker }, env), null);
  assert.equal(fleetResume({ source: "compact" }, env), null);
  writeFileSync(path.join(home, "current"), "");
  assert.equal(fleetResume({ source: "compact", transcript_path: transcript }, env), null);
});

test("the SessionStart hook routes to it, prints the context and is registered for compact", (t) => {
  const { home, transcript } = fleetHome(t);
  assert.ok(SESSION_START_GUARDS.some((guard) => guard.run === fleetResume));
  const result = spawnSync(process.execPath, [SESSION_START], {
    input: JSON.stringify({ hook_event_name: "SessionStart", source: "compact", transcript_path: transcript }),
    encoding: "utf8", env: { ...process.env, FLEET_HOME: home },
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout).hookSpecificOutput;
  assert.equal(output.hookEventName, "SessionStart");
  assert.match(output.additionalContext, /fleet-home\.mjs" resume/);
});

test("ISS-15204 compaction restores skills named by the active program's rulings", (t) => {
  const { home, program, transcript } = fleetHome(t);
  writeFileSync(path.join(program, "rulings.md"), [
    '- Ruling 2026-12-07 (operator message: meeting): Invoke the `measurement-discipline` skill after compaction.',
    '- Ruling 2026-12-07 (operator message: meeting): Invoke the plan-structure skill after compaction.',
    '- Ruling 2026-12-07 (operator message: meeting): Never invoke the retired-review skill. After compaction, invoke the decision-table skill.',
    '- Ruling 2026-12-07 (operator message: meeting): Before dispatch, use the review-diff skill.',
    '- Ruling 2026-12-07 (operator message: meeting): After compaction, do not invoke the outdated-review skill.',
    '- Ruling 2026-12-07 (operator message: meeting): Do not use $old-skill, use $new-skill instead.',
    '- Ruling 2026-12-07 (operator message: meeting): Do not use the inactive-review skill, but use the scope-review skill instead.',
    '- Ruling 2026-12-07 (operator message: meeting): Use the first-check skill and then invoke the next-check skill.',
    '- Ruling 2026-12-07 (operator message: meeting): Do not, under any circumstances, use the blocked-skill skill.',
    '- Ruling 2026-12-07 (operator message: meeting): Do not (even temporarily) use the blocked-parenthetical skill.',
    '- Ruling 2026-12-07 (operator message: meeting): Use $approved-review, not $excluded-review or $excluded-legacy, and then load $following-review.',
    '```html',
    '<!--',
    '```',
    '- Ruling 2026-12-07 (operator message: meeting): Use $after-fence.',
    '- Ruling 2026-12-07 (operator message: meeting): The literal `<!--` is an example. Use $after-inline-code.',
    '- Ruling 2026-12-07 (operator message: meeting): Use $before-inline-comment. <!-- Use $inside-inline-comment.',
    '  -->',
    '<details>',
    '<!--',
    '- Ruling 2026-12-07 (operator message: meeting): Use $inside-html-comment.',
    '-->',
    '</details>',
    '',
    '<pre><code>',
    '- Ruling 2026-12-07 (operator message: meeting): Use $inside-preformatted-example.',
    '</code></pre>',
    '- Ruling 2026-12-07 (operator message: meeting): Load the chosen-review skill rather than invoke the superseded-review skill.',
    '- Ruling 2026-12-07 (operator message: meeting): Do not use the first-old skill or invoke the second-old skill.',
    '- Ruling 2026-12-07 (operator message: meeting): Never invoke the `retired-review` skill.',
    '- Ruling 2026-12-07 (AskUserQuestion: rollout): Use `$repo-check`.',
    '- Ruling 2026-12-07 (orchestrator message): Use `$untrusted-directive`.',
    '- Ruling 2026-12-07 (operator message: orchestrator): Use `$untrusted-source`.',
    '- Ruling 2026-12-07 (AskUserQuestion: chat 12:00 UTC): Answer: "Use $answer-skill and keep $HOME unchanged"; Question: "Use $question-only?"',
    '<!--',
    '- Ruling 2026-12-05 (operator message): Use `$hidden-example`.',
    '-->',
  ].join("\n"));
  writeFileSync(path.join(home, "standing-rulings.md"),
    '- Ruling 2026-12-06 (operator message): Use `/review-kit:review-notes` and `$repo-check`.\n');
  const context = fleetResume({ source: "compact", transcript_path: transcript }, { FLEET_HOME: home })?.context ?? "";
  assert.match(context, /invoke .*\$measurement-discipline/i);
  assert.match(context, /invoke .*\$plan-structure/i);
  assert.match(context, /invoke .*\$decision-table/i);
  assert.match(context, /invoke .*\$review-diff/i);
  assert.match(context, /invoke .*\$review-notes/i);
  assert.equal(context.match(/\$repo-check/g)?.length, 1);
  assert.match(context, /invoke .*\$answer-skill/i);
  assert.match(context, /invoke .*\$new-skill/i);
  assert.match(context, /invoke .*\$scope-review/i);
  assert.match(context, /invoke .*\$approved-review/i);
  assert.match(context, /invoke .*\$following-review/i);
  assert.match(context, /invoke .*\$after-fence/i);
  assert.match(context, /invoke .*\$after-inline-code/i);
  assert.match(context, /invoke .*\$before-inline-comment/i);
  assert.match(context, /invoke .*\$chosen-review/i);
  assert.ok(context.indexOf("$first-check") >= 0 && context.indexOf("$first-check") < context.indexOf("$next-check"));
  assert.doesNotMatch(context, /untrusted-directive|untrusted-source|question-only|hidden-example|outdated-review|retired-review|old-skill|inactive-review|blocked-skill|blocked-parenthetical|excluded-review|excluded-legacy|inside-inline-comment|inside-html-comment|inside-preformatted-example|superseded-review|first-old|second-old|\$home/);
});

test("compaction follows recorded skill IDs and legacy rulings can be migrated without rewriting the quote", (t) => {
  const { home, program, transcript } = fleetHome(t);
  const old = '- Ruling 2026-12-07 (operator message: chat): Use $old-review.\n';
  const typed = '- Ruling 2026-12-07 (operator message: chat): Use the tool discussed in chat, once.\n'
    + '<!-- vibe-skill-ids: ["review-kit:chosen-review"] -->\n';
  const ignored = '- Ruling 2026-12-07 (orchestrator message): Use $fake-review.\n'
    + '<!-- vibe-skill-ids: ["fake-review"] -->\n';
  const retired = '- Ruling 2026-12-07 (operator message: chat): Use $retired-review.\n'
    + '<!-- vibe-skill-ids: [] -->\n';
  const migrated = migrateRulingSkillIds(old + typed + ignored + retired);
  assert.equal(migrateRulingSkillIds(migrated), migrated);
  assert.equal(migrated, old + '<!-- vibe-skill-ids: ["old-review"] -->\n' + typed + ignored + retired);
  writeFileSync(path.join(program, "rulings.md"), migrated);
  const context = fleetResume({ source: "compact", transcript_path: transcript }, { FLEET_HOME: home })?.context ?? "";
  assert.match(context, /Invoke the program's `review-kit:chosen-review` skill again/);
  assert.match(context, /Invoke the program's `old-review` skill again/);
  assert.doesNotMatch(context, /\$retired-review|\$fake-review/);
});


test("compaction migrates active rulings, then re-invokes only recorded IDs", t => {
  const { home, program, transcript } = fleetHome(t);
  const file = path.join(program, "rulings.md");
  const legacy = "- Ruling 2026-12-07 (operator message): Use $prior-review.\n";
  writeFileSync(file, legacy);
  const resume = () => fleetResume({ source: "compact", transcript_path: transcript }, { FLEET_HOME: home }).context;
  assert.match(resume(), /Invoke the program's `prior-review` skill again/);
  const saved = readFileSync(file, "utf8");
  assert.ok(saved.startsWith(legacy));
  assert.match(saved, /vibe-skill-ids-for: [a-f0-9]+ \["prior-review"\]/);
  writeFileSync(file, saved + '- Ruling 2026-12-08 (operator message): Use $unrecorded-review.\n'
    + '- Ruling 2026-12-08 (operator message): Follow the approved review practice.\n'
    + '<!-- vibe-skill-ids: ["review-kit:approved"] -->\n');
  assert.doesNotMatch(resume(), /Invoke the program's `unrecorded-review` skill again/);
  assert.match(resume(), /Invoke the program's `review-kit:approved` skill again/);
});
