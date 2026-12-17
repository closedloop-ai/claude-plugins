import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { boundReviewContext, formatReviewContext, reviewQuestions } from "./review-context.mjs";
import { bindChat } from "../../fleet-orchestrator/scripts/chat-binding.mjs";

const CLI = fileURLToPath(new URL("./review-context.mjs", import.meta.url));
const SUPPLY = /tracker by slug.*review-ticket/;
const LIVE_CRITERION = "Keep the original label.";
const MEMBER_CRITERION = "Show the count beside each group header.";
const LIVE_RULING = "- Ruling 2026-01-03 (operator message: transcript 1): TASK-42 keeps that label on mobile too.";
const MEMBER_RULING = "- Ruling 2026-01-04 (operator message: transcript 2): TASK-43 counts archived rows too.";

/** A session worktree whose record names a live ticket and its member tickets, with each ticket's tracker read. */
function unitFixture(t, { members = ["TASK-43"] } = {}) {
  const orchDir = realpathSync(mkdtempSync(path.join(tmpdir(), "review-unit-")));
  t.after(() => rmSync(orchDir, { recursive: true, force: true }));
  const worktree = path.join(orchDir, "worktree");
  mkdirSync(worktree);
  execFileSync("git", ["init", "-q", worktree]);
  writeFileSync(path.join(worktree, ".git", "vibe-session.json"), JSON.stringify({ liveTicket: "TASK-42", flagKeys: { surfaces: [] }, ...(members ? { memberTickets: members } : {}) }));
  const read = (slug, content) => {
    const file = path.join(orchDir, `${slug}.json`);
    writeFileSync(file, JSON.stringify({ slug, latestVersion: 2, version: { version: 2, content, contentTruncated: false } }));
    return file;
  };
  const reads = {
    "TASK-42": read("TASK-42", `## Acceptance criteria\n1. ${LIVE_CRITERION}\n`),
    "TASK-43": read("TASK-43", `## Acceptance criteria\n- [ ] ${MEMBER_CRITERION}\n`),
    "TASK-99": read("TASK-99", "## Acceptance criteria\n- [ ] Unrelated work.\n"),
  };
  // The rulings the blocks cite. The program index the launcher checks in the orchestration directory is written only by R-07.
  const rulings = path.join(orchDir, "fixture-rulings.md");
  writeFileSync(rulings, `${LIVE_RULING}\n${MEMBER_RULING}\n`);
  return { orchDir, worktree, reads, rulings };
}

const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });

test("a read ticket without review criteria names the ticket and gives both ways forward", (t) => {
  const { reads } = unitFixture(t);
  const content = "## Why\nExplain the change.\n\n## Scope\nUpdate the header.\n";
  writeFileSync(reads["TASK-42"], JSON.stringify({ slug: "TASK-42", latestVersion: 2, version: { version: 2, content } }));
  assert.throws(() => formatReviewContext("TASK-42", reads["TASK-42"]), {
    message: "Ticket TASK-42 was read, but it has no acceptance criteria to review. Bind the review to a ticket with an acceptance-criteria section or review checklist, or have the ticket owner add criteria. Agents must not invent criteria.",
  });
});

test("a ticket without a tracker read still asks for the full ticket and a review-ticket block", (t) => {
  const { worktree, orchDir } = unitFixture(t);
  assert.throws(() => boundReviewContext("Review the header.", worktree, orchDir), {
    message: "Ticket TASK-42 has no review-ticket block. Read the full ticket from the tracker by slug, then append a review-ticket block using review-context.mjs --ticket SLUG --read FILE [--rulings FILE].",
  });
});

test("ISS-15191 Done when binds the same criteria and continuation text as Acceptance criteria", (t) => {
  const { orchDir, worktree, reads } = unitFixture(t, { members: null });
  const bind = (heading) => {
    const content = `## ${heading}\n- Show the count.\n  Include archived rows.\n\n## Context\n- Unrelated note.\n`;
    writeFileSync(reads["TASK-42"], JSON.stringify({ slug: "TASK-42", latestVersion: 2, version: { version: 2, content } }));
    return boundReviewContext(formatReviewContext("TASK-42", reads["TASK-42"]), worktree, orchDir).criteria;
  };
  assert.deepEqual(bind("Done when"), bind("Acceptance criteria"));
});

test("ISS-15191 review context binds checkboxes beneath alternate criteria headings", (t) => {
  const { orchDir, worktree, reads } = unitFixture(t, { members: null });
  for (const heading of ["Acceptance criteria", "Scope and acceptance criteria", "Done when"]) {
    const content = `## ${heading}\n### Web\n- [ ] Show the count.\n\n## Context\n- [ ] Collect screenshots.\n`;
    writeFileSync(reads["TASK-42"], JSON.stringify({ slug: "TASK-42", latestVersion: 2, version: { version: 2, content } }));
    const binding = boundReviewContext(formatReviewContext("TASK-42", reads["TASK-42"]), worktree, orchDir);
    assert.deepEqual(binding.criteria, ["Show the count."], heading);
  }
});

test("review context reads the actual checklist past a fenced criteria example", (t) => {
  const { orchDir, worktree, reads } = unitFixture(t, { members: null });
  const content = "```md\n## Acceptance criteria\n- [ ] Ignore this example.\n```\n\n## Done when\n- Keep the original label.\n";
  writeFileSync(reads["TASK-42"], JSON.stringify({ slug: "TASK-42", latestVersion: 2, version: { version: 2, content } }));
  const binding = boundReviewContext(formatReviewContext("TASK-42", reads["TASK-42"]), worktree, orchDir);
  assert.deepEqual(binding.criteria, ["- Keep the original label."]);
});

test("AC-8 R-01 R-08 R-09: a two-ticket unit binds both tickets' criteria and rulings, and a contradiction in the second ticket raises a question", t => {
  const { orchDir, worktree, reads, rulings } = unitFixture(t);
  // The reads are given in the other order: each is paired with the ticket its tracker response names.
  const brief = "Review the unit.\n\n" + formatReviewContext(["TASK-42", "TASK-43"], [reads["TASK-43"], reads["TASK-42"]], rulings);
  assert.equal(brief.match(/^```review-ticket$/gm).length, 2);
  const binding = boundReviewContext(brief, worktree, orchDir);
  assert.equal(binding.ticket, "TASK-42");
  assert.deepEqual(binding.tickets.map(entry => [entry.ticket, entry.version]), [["TASK-42", 2], ["TASK-43", 2]]);
  assert.ok(binding.criteria.some(text => text.includes(LIVE_CRITERION)));
  assert.ok(binding.criteria.some(text => text.includes(MEMBER_CRITERION)));
  assert.deepEqual(binding.rulings, [LIVE_RULING, MEMBER_RULING]);

  const result = reviewQuestions({ findings: [
    { title: "the header count is computed twice" },
    { title: "drop the count", contradicts: MEMBER_CRITERION, question: "Should the count stay beside each group header?" },
    { title: "skip archived rows", contradicts: "TASK-43 counts archived rows too.", question: "Should archived rows count?" },
  ] }, binding);
  assert.deepEqual(result.findings, [{ title: "the header count is computed twice" }]);
  assert.deepEqual(result.questions, [
    { kind: "QUESTION", contradicts: MEMBER_CRITERION, question: "Should the count stay beside each group header?" },
    { kind: "QUESTION", contradicts: "TASK-43 counts archived rows too.", question: "Should archived rows count?" },
  ]);
  assert.deepEqual(reviewQuestions({ findings: [{ contradicts: "Unrelated work.", question: "Why?" }] }, binding).questions,
    [{ kind: "QUESTION", contradicts: "Unrelated work.", question: "Why?", unmatched: true }], "a ticket outside the unit is no bound text");
});

test("AC-8 R-01 R-02: the CLI binds repeated --ticket, or with --worktree the live ticket and every member ticket the session recorded", t => {
  const { worktree, reads, rulings } = unitFixture(t);
  const expected = formatReviewContext(["TASK-42", "TASK-43"], [reads["TASK-42"], reads["TASK-43"]], rulings) + "\n";
  const repeated = cli("--ticket", "TASK-42", "--ticket", "TASK-43", "--read", reads["TASK-43"], "--read", reads["TASK-42"], "--rulings", rulings);
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.equal(repeated.stdout, expected);
  const fromRecord = cli("--worktree", worktree, "--read", reads["TASK-42"], "--read", reads["TASK-43"], "--rulings", rulings);
  assert.equal(fromRecord.status, 0, fromRecord.stderr);
  assert.equal(fromRecord.stdout, expected);
});

test("AC-8 R-01: the CLI refuses a ticket with no read, a read for no listed ticket and two reads for one ticket", t => {
  const { reads } = unitFixture(t);
  for (const args of [
    ["--ticket", "TASK-42", "--ticket", "TASK-43", "--read", reads["TASK-42"]],
    ["--ticket", "TASK-42", "--read", reads["TASK-42"], "--read", reads["TASK-43"]],
    ["--ticket", "TASK-42", "--ticket", "TASK-43", "--read", reads["TASK-42"], "--read", reads["TASK-42"]],
    ["--ticket", "TASK-42", "--ticket", "TASK-42", "--read", reads["TASK-42"], "--read", reads["TASK-42"]],
  ]) {
    const refused = cli(...args);
    assert.equal(refused.status, 1, args.join(" "));
    assert.match(refused.stderr, SUPPLY, args.join(" "));
    assert.equal(refused.stdout, "");
  }
});

test("AC-8 R-04 R-06: a block for a ticket outside the unit, a second block for one ticket, a damaged block, or several blocks with no session ticket are refused", t => {
  const { orchDir, worktree, reads, rulings } = unitFixture(t);
  const both = formatReviewContext(["TASK-42", "TASK-43"], [reads["TASK-42"], reads["TASK-43"]], rulings);
  assert.ok(boundReviewContext(both, worktree, orchDir), "the unit's own blocks bind");
  const block = slug => formatReviewContext(slug, reads[slug], rulings).split("\n").slice(1).join("\n");
  assert.throws(() => boundReviewContext(`${both}\n${block("TASK-99")}`, worktree, orchDir), /TASK-99.*outside the unit/, "a ticket outside the unit");
  assert.throws(() => boundReviewContext(`${both}\n${block("TASK-43")}`, worktree, orchDir), SUPPLY, "a second block for one ticket");
  assert.throws(() => boundReviewContext(`${both}\n\`\`\`review-ticket\n{"ticket":\n\`\`\``, worktree, orchDir), /block 3 does not parse as JSON/, "a damaged block");
  const bare = path.join(orchDir, "bare");
  mkdirSync(bare);
  execFileSync("git", ["init", "-q", bare]);
  assert.throws(() => boundReviewContext(both, bare, orchDir), /no anchor ticket.*touch --worktree PATH --ticket SLUG/, "several blocks with no session ticket to anchor them");
});

test("AC-8 R-05: a unit review that leaves out a member ticket is refused, naming it", t => {
  const { orchDir, worktree, reads, rulings } = unitFixture(t, { members: ["TASK-43", "TASK-44"] });
  const brief = formatReviewContext(["TASK-42", "TASK-43"], [reads["TASK-42"], reads["TASK-43"]], rulings);
  assert.throws(() => boundReviewContext(brief, worktree, orchDir),
    { message: "The session's unit also delivers TASK-44; read each from the tracker by slug and append its review-ticket block (repeat --ticket and --read for every member ticket)." });
  const liveOnly = formatReviewContext("TASK-42", reads["TASK-42"], rulings);
  assert.throws(() => boundReviewContext(liveOnly, worktree, orchDir), /also delivers TASK-43, TASK-44;/);
});

test("AC-8 R-07: a program ruling naming the second ticket that its block leaves out is refused", t => {
  const { orchDir, worktree, reads, rulings } = unitFixture(t);
  const brief = formatReviewContext(["TASK-42", "TASK-43"], [reads["TASK-42"], reads["TASK-43"]], rulings);
  writeFileSync(path.join(orchDir, "rulings.md"), `${LIVE_RULING}\n${MEMBER_RULING}\n`);
  assert.ok(boundReviewContext(brief, worktree, orchDir), "the index holds only the bound rulings");
  writeFileSync(path.join(orchDir, "rulings.md"), `${LIVE_RULING}\n${MEMBER_RULING}\n- Ruling 2026-01-05 (operator message: transcript 3): TASK-43 hides the count on mobile.\n`);
  assert.throws(() => boundReviewContext(brief, worktree, orchDir), SUPPLY);
});

test("AC-8 R-03: a session with no member tickets keeps the single-ticket binding and output unchanged", t => {
  const { orchDir, worktree, reads, rulings } = unitFixture(t, { members: null });
  const brief = formatReviewContext("TASK-42", reads["TASK-42"], rulings);
  const lines = brief.split("\n");
  assert.equal(lines.length, 4);
  assert.deepEqual([lines[1], lines[3]], ["```review-ticket", "```"]);
  const block = JSON.parse(lines[2]);
  assert.deepEqual(Object.keys(block), ["ticket", "trackerRead", "read", "rulingRecord", "rulings"]);
  const binding = boundReviewContext(brief, worktree, orchDir);
  assert.deepEqual(binding, { ticket: "TASK-42", version: 2, sha256: createHash("sha256").update(lines[2]).digest("hex"),
    criteria: [`1. ${LIVE_CRITERION}`], rulings: [LIVE_RULING] });
  const single = cli("--ticket", "TASK-42", "--read", reads["TASK-42"], "--rulings", rulings);
  assert.equal(single.status, 0, single.stderr);
  assert.equal(single.stdout, brief + "\n");
  const member = formatReviewContext("TASK-43", reads["TASK-43"], rulings);
  assert.throws(() => boundReviewContext(member, worktree, orchDir), SUPPLY, "another ticket is still refused");
  assert.throws(() => boundReviewContext(`${brief}\n${member.split("\n").slice(1).join("\n")}`, worktree, orchDir), SUPPLY, "and so is a second block");
});

test("AC-10 GR-8: a visual critic in a session with no live ticket binds no review criteria without a review-ticket block, and a ticketed session or a reviewer without its block is still refused", t => {
  const { orchDir, worktree } = unitFixture(t);
  const critic = { ticketless: true };
  assert.throws(() => boundReviewContext("Review the header.", worktree, orchDir, undefined, critic), SUPPLY, "a session with a live ticket still needs its block");
  const bare = path.join(orchDir, "ticketless");
  mkdirSync(bare);
  execFileSync("git", ["init", "-q", bare]);
  assert.equal(boundReviewContext("Review the header.", bare, orchDir, undefined, critic), null, "a ticketless session's critic binds no criteria");
  assert.throws(() => boundReviewContext("Review the header.", bare, orchDir, "TASK-42", critic), SUPPLY, "a named ticket still needs its block");
  assert.throws(() => boundReviewContext("Review the header.", bare, orchDir), SUPPLY, "a reviewer or verifier still needs its block");
  writeFileSync(path.join(bare, ".git", "vibe-session.json"), JSON.stringify({ status: "active" }));
  assert.throws(() => boundReviewContext("Review the header.", bare, orchDir, undefined, critic), /record the session's flag keys before review starts/,
    "a ticketless vibe session's critic still needs the flag-keys record");
});

const binding = { criteria: ["AC-1: the button keeps the label on mobile."], rulings: ["- Ruling 2026-11-30 (operator message: chat): \"one label everywhere\""] };
const finding = (id, extra) => ({ id, blocking: true, evidence: "app.ts:1", premises: [], ...extra });
const question = "Which label does mobile use?";

test("a QUESTION that quotes a paraphrase or an orchestrator ruling is returned and marked, and the turn does not fail", () => {
  for (const contradicts of ["the label should be the same everywhere", "- Ruling 2026-11-30 (orchestrator): ship it"]) {
    const result = reviewQuestions({ findings: [finding("F1")], questions: [{ contradicts, question }] }, binding);
    assert.deepEqual(result.questions, [{ kind: "QUESTION", contradicts, question, unmatched: true }]);
    assert.deepEqual(result.findings.map(({ id }) => id), ["F1"]);
  }
  const quoted = reviewQuestions({ findings: [], questions: [{ contradicts: "one label everywhere", question }] }, binding);
  assert.deepEqual(quoted.questions, [{ kind: "QUESTION", contradicts: "one label everywhere", question }]);
});

test("a finding leaves the defects only when it quotes a bound criterion or ruling", () => {
  const result = reviewQuestions({ findings: [finding("quoted", { contradicts: "keeps the label on mobile", question }),
    finding("paraphrased", { contradicts: "mobile keeps its label", question })] }, binding);
  assert.deepEqual(result.findings, [finding("paraphrased")], "an unmatched quote never takes a blocking finding out of the review");
  assert.deepEqual(result.questions.map(({ contradicts, unmatched }) => [contradicts, unmatched ?? false]),
    [["keeps the label on mobile", false], ["mobile keeps its label", true]]);
  assert.deepEqual(reviewQuestions(result, binding), result, "reading a captured result again changes nothing");
});

test("a QUESTION with no quote or no question warns, is kept unmatched, and the turn continues", () => {
  for (const item of [{ contradicts: " ", question }, { question }, { contradicts: "one label everywhere" }, { contradicts: "one label everywhere", question: "" }]) {
    const advised = [];
    const result = reviewQuestions({ findings: [finding("F1")], questions: [item] }, binding, { advise: (advisory) => advised.push(advisory) });
    assert.deepEqual(advised.map(({ code }) => code), ["REVIEW_QUESTION_INCOMPLETE"], JSON.stringify(item));
    assert.match(advised[0].found, /lack a quoted criterion or ruling or the question itself/);
    assert.deepEqual(result.questions, [{ kind: "QUESTION", contradicts: item.contradicts ?? "", question: item.question ?? "", unmatched: true }]);
    assert.deepEqual(result.findings.map(({ id }) => id), ["F1"], "the review's findings are kept");
    assert.deepEqual(reviewQuestions(result, binding, { advise: (advisory) => advised.push(advisory) }), result, "reading a captured result again changes nothing");
    assert.equal(advised.length, 1, "and records nothing new");
  }
  const advised = [];
  const incompleteFinding = reviewQuestions({ findings: [finding("F2", { contradicts: "keeps the label on mobile" })] }, binding,
    { advise: (advisory) => advised.push(advisory) });
  assert.deepEqual(incompleteFinding.findings, [finding("F2")], "a finding with an incomplete QUESTION stays a finding");
  assert.equal(advised.length, 1);
  assert.throws(() => reviewQuestions({ findings: [], questions: "none" }, binding), /must be a list/);
});


test("a fleet launch binds its original ticket and board unit without live or member fields", (t) => {
  const { orchDir, worktree, reads } = unitFixture(t, { members: null });
  const record = path.join(worktree, ".git", "vibe-session.json");
  writeFileSync(record, JSON.stringify({ ticket: "TASK-42", liveTicket: null, flagKeys: { surfaces: [] } }));
  writeFileSync(path.join(orchDir, "board.json"), JSON.stringify({
    writers: { lane: { worktree } },
    units: { unit: { writer: "lane", tickets: ["TASK-42", "TASK-43"] } },
  }));
  const args = [reads["TASK-42"], reads["TASK-43"]];
  const brief = formatReviewContext(["TASK-42", "TASK-43"], args);
  assert.deepEqual(boundReviewContext(brief, worktree, orchDir).tickets.map(({ ticket }) => ticket), ["TASK-42", "TASK-43"]);
  const generated = cli("--worktree", worktree, "--fleet-dir", orchDir, "--read", args[0], "--read", args[1]);
  assert.equal(generated.stdout, brief + "\n", generated.stderr);
  assert.throws(() => boundReviewContext(formatReviewContext("TASK-42", args[0]), worktree, orchDir), /also delivers TASK-43/);
  writeFileSync(record, JSON.stringify({ flagKeys: { surfaces: [] } }));
  assert.equal(boundReviewContext(brief, worktree, orchDir).ticket, "TASK-42", "one exact board unit supplies a missing anchor");
});

test("review launch identifies which block lost its saved tracker read", (t) => {
  const { orchDir, worktree, reads } = unitFixture(t);
  const brief = formatReviewContext(["TASK-42", "TASK-43"], [reads["TASK-42"], reads["TASK-43"]]);
  rmSync(reads["TASK-43"]);
  assert.throws(() => boundReviewContext(brief, worktree, orchDir), /Ticket TASK-43 has no matching tracker read on disk/);
});

test("a Claude review launch without an explicit program binds the conversation's board-only unit", (t) => {
  const { orchDir, worktree, reads } = unitFixture(t, { members: null });
  const program = path.join(orchDir, "programs", "review-fixture");
  mkdirSync(program, { recursive: true });
  const chat = "a47f614d-42e9-4b28-bbcc-a4a17d666ec0";
  const { CODEX_THREAD_ID: _codex, ...inherited } = process.env;
  const env = { ...inherited, HOME: orchDir, CLAUDE_CODE_SESSION_ID: chat };
  bindChat(chat, orchDir, "review-fixture", env);
  writeFileSync(path.join(worktree, ".git", "vibe-session.json"), JSON.stringify({ flagKeys: { surfaces: [] } }));
  writeFileSync(path.join(program, "board.json"), JSON.stringify({
    writers: { lane: { worktree } }, units: { unit: { writer: "lane", tickets: ["TASK-42", "TASK-43"] } },
  }));
  const brief = formatReviewContext(["TASK-42", "TASK-43"], [reads["TASK-42"], reads["TASK-43"]]);
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import { boundReviewContext } from ${JSON.stringify(pathToFileURL(CLI).href)};
    const [brief, worktree] = process.argv.slice(1);
    process.stdout.write(JSON.stringify(boundReviewContext(brief, worktree).tickets.map(row => row.ticket)));
  `, brief, worktree], { env, encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), ["TASK-42", "TASK-43"]);
});
