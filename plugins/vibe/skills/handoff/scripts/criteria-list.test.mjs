import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { auditedCriteria, numberedCriteriaIds, checkboxStates, criteriaStates, ticketCriteria, unreadCriteriaProblems } from "./criteria-list.mjs";
import { C3A48F20_DROPS, fuzzTickets, oracleMisses, READER_ROWS, TICKET, UNREAD } from "./criteria-test-fixture.mjs";

test("ISS-14136 AC-4: checkboxes that read as criteria outside the section are reported, and other checklists are not", () => {
  assert.deepEqual(unreadCriteriaProblems(TICKET), [], "an Environment checklist is not a criterion");
  assert.deepEqual(unreadCriteriaProblems(`${TICKET}\n## Engineering checklist\n\n- [ ] Write the tests listed under Missing tests\n- [ ] Criterion waits on ISS-9: the count; not met until it ships\n`), []);
  assert.deepEqual(unreadCriteriaProblems(`${TICKET}\n## Added criteria\n\n- [ ] A third thing happens\n- [ ] And a fourth\n`), [UNREAD("Added criteria")]);
  assert.deepEqual(unreadCriteriaProblems(`${TICKET}\n## Notes from the review\n\n- [ ] AC-12: a late criterion\n`), [UNREAD("Notes from the review")], "a checkbox that leads with a criterion id");
  assert.deepEqual(unreadCriteriaProblems(`${TICKET}\n## Follow-up\n\n- More criteria:\n  - [ ] A fifth thing happens\n`), [UNREAD("More criteria")], "a list label that names criteria");
  assert.deepEqual(ticketCriteria(`${TICKET}\n## Added criteria\n\n- [ ] A third thing happens\n`).map(({ id }) => id), ["AC-1", "AC-2"], "they are refused, not read: the numbering does not move");
});

test("ISS-14136 AC-4: every checkbox form is read or reported: ordered and + boxes, and a list-level box right after the criteria list", () => {
  const listed = "- Acceptance criteria:\n  - [ ] one\n";
  assert.deepEqual(unreadCriteriaProblems(`${listed}- [ ] two at list level\n`), [UNREAD("Acceptance criteria")], "a box at list level right after the list");
  assert.deepEqual(unreadCriteriaProblems(`${listed}  1. [ ] two numbered\n`), [UNREAD("Acceptance criteria")], "an ordered box inside the list");
  assert.deepEqual(unreadCriteriaProblems(`${listed}\n## Other\n\n1. [ ] AC-2: numbered\n+ [ ] AC-3: plus\n`), [UNREAD("Other")], "ordered and + boxes that lead with a criterion id");
  assert.deepEqual(unreadCriteriaProblems(`${listed}\n## Criteria met\n\n1. [x] ordered\n`), [UNREAD("Criteria met")], "an ordered box under a heading that names criteria");
  assert.deepEqual(unreadCriteriaProblems(`${listed}\nPlain text after the list.\n- [ ] an unrelated todo\n`), [], "after other text the box belongs to that text, not the list");
});

test("ISS-14136 AC-4: under an Acceptance criteria heading only - and * boxes are read, so ids match main, and + and ordered boxes are reported", () => {
  const ticket = "## Acceptance criteria\n\n- [ ] first\n1. [ ] numbered\n+ [ ] plus\n- [ ] last\n";
  // The ids main gave this list: AC-1 first, AC-2 last.
  assert.deepEqual(criteriaStates(ticket).map(({ id, text }) => [id, text]), [["AC-1", "first"], ["AC-2", "last"]]);
  assert.deepEqual(unreadCriteriaProblems(ticket), [UNREAD("Acceptance criteria")], "the numbered and plus boxes are reported, never dropped");
});

// Each case holds exactly one box the reader does not read, so each assertion pins that one box. The ids are the ones
// main 0057c43a's reader gives the same text (checked against it when these cases were written).
const SECTION_CASES = [
  ["a + box under a sub-heading of the criteria heading", "### Acceptance criteria\n\n- [ ] a\n\n#### Web\n\n+ [ ] plus\n- [ ] b\n", ["a", "b"]],
  ["a 1. box under a sub-heading of the criteria heading", "### Acceptance criteria\n\n- [ ] a\n\n#### Web\n\n1. [ ] num\n- [ ] b\n", ["a", "b"]],
  ["a 1) box under a sub-heading of the criteria heading", "### Acceptance criteria\n\n- [ ] a\n\n#### Web\n\n1) [ ] num\n- [ ] b\n", ["a", "b"]],
  ["a + box under a list label in the criteria heading's section", "## Acceptance criteria\n\n- [ ] a\n- Notes:\n  + [ ] plus\n- [ ] b\n", ["a", "b"]],
  ["a 1. box under a list label in the criteria heading's section", "## Acceptance criteria\n\n- [ ] a\n- Notes:\n  1. [ ] num\n- [ ] b\n", ["a", "b"]],
  ["a - box under a sibling of a nested criteria heading", "## Acceptance criteria\n\n- [ ] a\n\n### Acceptance criteria for web\n\n- [ ] b\n\n### Desktop\n\n- [ ] c\n", ["a", "b"]],
  ["a + box under a sibling of a nested criteria heading", "## Acceptance criteria\n\n- [ ] a\n\n### Acceptance criteria for web\n\n- [ ] b\n\n### Desktop\n\n+ [ ] p2\n", ["a", "b"]],
  ["a 1) box under a sibling of a nested criteria heading", "## Acceptance criteria\n\n- [ ] a\n\n### Acceptance criteria for web\n\n- [ ] b\n\n### Desktop\n\n1) [ ] n\n", ["a", "b"]],
  ["a + box under a list label nested in the template list", "- Acceptance criteria:\n  - [ ] a\n    - Notes:\n      + [ ] plus\n  - [ ] b\n", ["a", "b"]],
  ["a 1. box under a list label nested in the template list", "- Acceptance criteria:\n  - [ ] a\n    - Notes:\n      1. [ ] num\n  - [ ] b\n", ["a", "b"]],
  ["a 1) box under a list label nested in the template list", "- Acceptance criteria:\n  - [ ] a\n    - Notes:\n      1) [ ] num\n  - [ ] b\n", ["a", "b"]],
  ["a - box after a list label at item level in the template list", "- Acceptance criteria:\n  - [ ] a\n  - Notes:\n  - [ ] b\n", ["a"]],
  ["a + box under a nested list label of an indented template list", "  - Acceptance criteria:\n  - [ ] a\n    - Notes:\n      + [ ] plus\n  - [ ] b\n", ["a", "b"]],
  ["a + box under a shallower continuation label the template list still reads through", "- Acceptance criteria:\n      - [ ] a\n    - Notes:\n      + [ ] plus\n      - [ ] b\n", ["a", "b"]],
  ["a 1. box under a nested list label of an indented template list", "  - Acceptance criteria:\n  - [ ] a\n    - Notes:\n      1. [ ] num\n  - [ ] b\n", ["a", "b"]],
];

for (const [what, ticket, read] of SECTION_CASES) {
  test(`ISS-14136 AC-4: inside a criteria section, ${what} is reported under the section, never read, and ids match main`, () => {
    assert.deepEqual(criteriaStates(ticket).map(({ id, text }) => [id, text]), read.map((text, index) => [`AC-${index + 1}`, text]));
    assert.deepEqual(unreadCriteriaProblems(ticket), [UNREAD("Acceptance criteria")]);
  });
}

test("ISS-14136 AC-4: once the template list or criteria section has ended, an unrelated checklist is not reported", () => {
  assert.deepEqual(unreadCriteriaProblems("- Acceptance criteria:\n  - [ ] a\n- Environment:\n  - [ ] run the app\n  1. [ ] check the logs\n"), [], "a sibling list label closes the template list");
  assert.deepEqual(unreadCriteriaProblems("## Acceptance criteria\n\n- [ ] a\n\n## Environment\n\n+ [ ] run the app\n1. [ ] check the logs\n"), [], "a heading at the section's level closes it");
});

for (const row of READER_ROWS) {
  test(`ISS-14136 AC-4: reader row "${row.name}": ids match main and every box in a criteria section is read or reported`, () => {
    assert.deepEqual(criteriaStates(row.ticket).map(({ id, text }) => [id, text]), row.read.map((text, index) => [`AC-${index + 1}`, text]));
    const states = checkboxStates(row.ticket);
    assert.deepEqual(states.filter((box) => !box.read && box.reportedUnder === null).map((box) => box.text), row.outside, "only boxes outside every criteria section go unreported");
    assert.deepEqual(oracleMisses(row.ticket, states, criteriaStates), []);
  });
}

for (const row of READER_ROWS.filter((candidate) => candidate.overReport.length)) {
  test(`ISS-14136 AC-4: accepted over-report (orchestrator decision 2026-11-18, AC-4 outranks the ADV-R5-2 half of Q-R5): "${row.name}" reports its sibling section's boxes under Acceptance criteria`, () => {
    const states = checkboxStates(row.ticket);
    for (const text of row.overReport) assert.equal(states.find((box) => box.text === text)?.reportedUnder, "Acceptance criteria", text);
  });
}

test("ISS-14136 AC-4: over a seeded corpus of 50000 tickets, the report oracle run with this reader's own criteriaStates finds no box in a criteria section that the reader neither reads nor reports", () => {
  // Reading equal to main is pinned by the literal ids of READER_ROWS, not here.
  const misses = fuzzTickets(14136, 50000).flatMap((ticket) => oracleMisses(ticket, checkboxStates(ticket), criteriaStates).map((text) => [ticket, text]));
  assert.deepEqual(misses.slice(0, 3), []);
});

test("ISS-14136 AC-4: the oracle finds every box c3a48f20 dropped, so it is not blind to that drop", () => {
  for (const row of C3A48F20_DROPS) {
    assert.ok(row.dropped.length > 0, row.name);
    assert.deepEqual(oracleMisses(row.ticket, row.states, criteriaStates), row.dropped, row.name);
  }
});

// ISS-14116 item 29 (#433's last adversarial review): a second `- Acceptance criteria:` list that starts inside an open
// list section keeps that section's outermost heading level and indent. Each row: the layout, what is read (ids match
// main), and the boxes reported under Acceptance criteria.
const DOUBLE_LIST_CASES = [
  ["a second list under a deeper heading, then a sibling deeper heading (the reported drop)",
    "## Scope\n\n- Acceptance criteria:\n  - [ ] a\n\n### Web\n\n- Acceptance criteria:\n  - [ ] b\n\n### Desktop\n\n- [ ] c\n", ["a", "b"], ["c"]],
  ["a second list under a deeper heading, then a heading at the outer level closes it",
    "## Scope\n\n- Acceptance criteria:\n  - [ ] a\n\n### Web\n\n- Acceptance criteria:\n  - [ ] b\n\n## Environment\n\n- [ ] run the app\n", ["a", "b"], []],
  ["a second list under a same-level heading starts a fresh section",
    "## Scope\n\n- Acceptance criteria:\n  - [ ] a\n\n## Web\n\n- Acceptance criteria:\n  - [ ] b\n\n### Desktop\n\n- [ ] c\n", ["a", "b"], ["c"]],
  ["a second list indented inside the first keeps the first list's indent",
    "## Scope\n\n- Acceptance criteria:\n  - [ ] a\n  - Acceptance criteria:\n    - [ ] b\n\n### Desktop\n\n- [ ] c\n", ["a", "b"], ["c"]],
  ["a first list with no heading closes at any heading, so a later list there starts fresh",
    "- Acceptance criteria:\n  - [ ] a\n\n### Web\n\n- Acceptance criteria:\n  - [ ] b\n\n### Desktop\n\n- [ ] c\n", ["a", "b"], []],
];

for (const [what, ticket, read, reported] of DOUBLE_LIST_CASES) {
  test(`ISS-14116 item 29: ${what}`, () => {
    assert.deepEqual(criteriaStates(ticket).map(({ id, text }) => [id, text]), read.map((text, index) => [`AC-${index + 1}`, text]));
    const states = checkboxStates(ticket);
    assert.deepEqual(states.filter((box) => box.reportedUnder === "Acceptance criteria").map((box) => box.text), reported);
    assert.deepEqual(oracleMisses(ticket, states, criteriaStates), []);
  });
}

test("the complete checkbox layout corpus matches the captured reader", () => {
  const hash = createHash("sha256");
  for (const ticket of [...READER_ROWS.map(row => row.ticket), ...fuzzTickets(14136, 50000)]) {
    hash.update(JSON.stringify([ticketCriteria(ticket),criteriaStates(ticket),checkboxStates(ticket),unreadCriteriaProblems(ticket)]) + "\n");
  }
  // The reader deliberately admits ordered boxes with explicit criterion labels as of ISS-15204.
  assert.equal(hash.digest("hex"), "5edfdc12f43d35a53114eba5fbecb613f87c9619a63c494fc22fd9e2fbd0ca7a");
});

test("numbered QA criterion references count only unboxed declarations inside criteria sections", () => {
  for (const eol of ["\n","\r\n"]) for (const marker of [".",")"]) for (const depth of [1,2,3,4]) for (const subsection of [[],["Acceptance criteria"]]) {
    const h = "#".repeat(depth);
    const ticket = ["1. Outside",h+" Acceptance criteria", "1"+marker+" First",
      ...subsection.map(title=>h+"# "+title), h+"# Detail","9"+marker+" Second","1. [x] Checkbox","- [ ] Checkbox","  1. Nested list",
      h+" Other","3"+marker+" Outside",h+" Acceptance criteria","1"+marker+" Additional"].join(eol);
    assert.deepEqual([...numberedCriteriaIds(ticket)],["AC-1","AC-2","AC-3"]);
  }
});

test("numbered live criteria exclude fenced examples and headings",()=>{
  for(const marker of ["`","~"]) for(const eol of ["\n","\r\n"]) for(const length of [3,4]){
    const fence=marker.repeat(length);
    const lines=["## Acceptance criteria","1. Real",fence+"text","2. Example","## Unrelated",fence+marker,"3. Real","## End","4. Outside"];
    assert.deepEqual([...numberedCriteriaIds(lines.join(eol))],["AC-1","AC-2"]);
    assert.deepEqual([...numberedCriteriaIds(lines.slice(0,4).join(eol))],["AC-1"]);
  }
});

test("an indented fence lookalike stays inside a top-level example",()=>{
  const source="## Acceptance criteria\n~~~\n    ~~~\n1. Example only\n2. Another example\n~~~\n1. Actual item";
  assert.deepEqual([...numberedCriteriaIds(source)],["AC-1"]);
});

test("list continuation fences end before the next numbered criterion",()=>{
  for(const mark of ["-","*","1.","10)"]) for(const marker of ["~~~","```"]){
    const indent=" ".repeat(mark.length+1);
    const ticket="## Acceptance criteria\n"+mark+" Example\n"+indent+marker+"\n"+indent+"sample\n"+indent+"  "+marker+"\n\n1. Actual item";
    const count=mark==="-" || mark==="*" ? 1 : 2;
    assert.equal(numberedCriteriaIds(ticket).size,count);
  }
});

test("list columns preserve tabs and empty item markers around examples",()=>{
  for(const example of ["- Example\n  ~~~\n\tAC-99: illustrated\n  ~~~","-\n  ~~~\n  sample\n    ~~~"]){
    assert.deepEqual([...numberedCriteriaIds("## Acceptance criteria\n"+example+"\n\n1. Actual")],["AC-1"]);
  }
});

test("tab separators and empty item padding preserve the next live criterion",()=>{
  for(const start of ["1.\t~~~","-\tExample\n    ~~~","-  \n  ~~~"]){
    const text="## Acceptance criteria\n"+start+"\n    AC-99: illustrative\n    ~~~\n\n1. Actual";
    assert.deepEqual([...numberedCriteriaIds(text)],["AC-1"]);
  }
});

test("nested item fences and unlimited empty padding preserve live criteria",async()=>{
  const {proseLines}=await import("../../../shared/markdown-lines.mjs");
  const {numberedCriteriaIds}=await import("./criteria-list.mjs");
  for(const text of [
    ...["- - ","1. - ","- 1. "].map(open=>"## Acceptance criteria\n"+open+"~~~\n"+" ".repeat(open.length)+"AC-99: example\n"+" ".repeat(open.length)+"~~~\n\n1. Actual"),
    ...[0,1,4,5,6,8,20].map(padding=>"## Acceptance criteria\n-"+" ".repeat(padding)+"\n  ~~~\n    AC-99: example\n    ~~~\n\n1. Actual")
  ]){
    assert.deepEqual([...numberedCriteriaIds(text)],["AC-1"],text);
    assert.ok(![...proseLines(text)].some(([,line])=>line.includes("AC-99")),text);
  }
});

test("thematic breaks and blank lines end empty containers at their CommonMark boundaries", async()=>{
  const {proseLines}=await import("../../../shared/markdown-lines.mjs");
  for(const mark of ["-\n","- - -","* * *","_ _ _"]) {
    const ticket="## Acceptance criteria\n"+mark+"\n  ~~~\n    sample\n    ~~~\n\n1. Example";
    assert.deepEqual([...numberedCriteriaIds(ticket)],[],mark);
    const closed="## Acceptance criteria\n"+mark+"\n  ~~~\nAC-99: illustrated\n  ~~~\n\n1. Actual";
    assert.deepEqual([...numberedCriteriaIds(closed)],["AC-1"],mark);
    assert.ok(![...proseLines(closed)].some(([,line])=>line.includes("AC-99")),mark);
  }
});

const DUPLICATE_PROBLEM = (id) => `the ticket lists criterion ${id} more than once; give each criterion its own id`;
const MIXED = "the ticket has numbered items beside the checkboxes of its acceptance criteria, and this audit reads only the checkboxes; write every criterion in one list form";

test("AC-9 N-06: the audit reads a numbered list with each item's own number and its indented lines, and not the paragraphs after it", () => {
  for (const eol of ["\n", "\r\n"]) {
    const ticket = ["## Problem", "", "1. Not a criterion.", "", "## Acceptance criteria", "", "1. The export runs.", "2. The export names its file,",
      "   with the date.", "", "3) A third.", "", "~~~", "4. An example only.", "~~~", "", "Source for AC-1: a note.", "", "## Engineering", "5. Not a criterion either.", ""].join(eol);
    assert.deepEqual(auditedCriteria(ticket), { criteria: [
      { id: "AC-1", text: "The export runs." }, { id: "AC-2", text: "The export names its file, with the date." }, { id: "AC-3", text: "A third." },
    ], problems: [] }, JSON.stringify(eol));
    assert.deepEqual(ticketCriteria(ticket), [], "the reader the other gates use is unchanged");
  }
});

test("AC-9 N-01 N-04 N-05: the audit reads a checkbox list by position, reading a box's nested sub-criteria into it and a nested box as its own", () => {
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n- [ ] The export runs:\n  a. from the menu\n\n  b. from the shortcut\n- [ ] It finishes.\n\nNotes after the list.\n"), { criteria: [
    { id: "AC-1", text: "The export runs: a. from the menu b. from the shortcut" }, { id: "AC-2", text: "It finishes." },
  ], problems: [] });
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n- [ ] Parent\n  - a sub-point\n  - [ ] Child\n- [ ] Last\n").criteria, [
    { id: "AC-1", text: "Parent - a sub-point" }, { id: "AC-2", text: "Child" }, { id: "AC-3", text: "Last" },
  ]);
  assert.deepEqual(auditedCriteria("- Acceptance criteria:\n  - [ ] a\n    - sub one\n    - sub two\n  - [ ] b\n- Environment:\n  - [ ] run it\n").criteria, [
    { id: "AC-1", text: "a - sub one - sub two" }, { id: "AC-2", text: "b" },
  ]);
  assert.deepEqual(auditedCriteria(TICKET), { criteria: ticketCriteria(TICKET), problems: [] }, "a box with no nested lines reads as before");
});

test("AC-9 N-02 N-03 N-24: each explicit criterion id is preserved and only unlabelled boxes use position", () => {
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n1. One.\n6. Six.\n6a. Six a.\n6b. Six b.\n7. Seven.\n").criteria.map(({ id }) => id), ["AC-1", "AC-6", "AC-6a", "AC-6b", "AC-7"]);
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n- [ ] AC-6: Six.\n- [ ] AC-6a: Six a.\n- [ ] 7. Seven.\n").criteria, [
    { id: "AC-6", text: "AC-6: Six." }, { id: "AC-6a", text: "AC-6a: Six a." }, { id: "AC-7", text: "7. Seven." },
  ]);
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n- [ ] AC-16: Sixteen.\n"), { criteria: [{ id: "AC-16", text: "AC-16: Sixteen." }], problems: [] });
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n- [ ] AC-6a: Six a.\n- [ ] Untagged.\n- [ ] **9)** Nine.\n"), { criteria: [
    { id: "AC-6a", text: "AC-6a: Six a." }, { id: "AC-2", text: "Untagged." }, { id: "AC-9", text: "**9)** Nine." },
  ], problems: [] });
});

test("AC-9 N-07 N-08: an id given twice, or numbered items beside checkboxes, is reported, never read silently", () => {
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n1. a\n2. b\n\n### Later\n\n1. c\n").problems, [DUPLICATE_PROBLEM("AC-1")], "a list that restarts under a sub-heading");
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n1. a\n1. b\n1. c\n").problems, [DUPLICATE_PROBLEM("AC-1")], "every item numbered 1.");
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n- [ ] 6a. x\n- [ ] 6a. y\n").problems, [DUPLICATE_PROBLEM("AC-6a")], "two boxes leading with one id");
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n- [ ] AC-2: x\n- [ ] y\n").problems, [DUPLICATE_PROBLEM("AC-2")], "explicit and positional ids collide");
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n- [ ] a box\n\n1. a numbered item\n"), { criteria: [{ id: "AC-1", text: "a box" }], problems: [MIXED] });
});

test("AC-9 N-11: over the seeded corpus the audit preserves explicit IDs, unlabelled box positions and all box text", () => {
  const changed = [];
  for (const ticket of [...READER_ROWS.map((row) => row.ticket), ...fuzzTickets(14136, 50000)]) {
    const base = ticketCriteria(ticket);
    const { criteria } = auditedCriteria(ticket);
    const kept = base.length === 0 || (criteria.length === base.length && criteria.every((criterion, index) => {
      const { id, text } = base[index];
      // AC-3 is the corpus generator's only explicit checkbox label.
      const expectedId = text.startsWith("AC-3: ") ? "AC-3" : id;
      return criterion.id === expectedId && (criterion.text === text || criterion.text.startsWith(`${text} `));
    }));
    if (!kept) changed.push(ticket);
  }
  // ticketCriteria itself is pinned to the base reader by the corpus hash test above.
  assert.deepEqual(changed.slice(0, 3), []);
});

const UNREAD_LINE = (line) => `the ticket has a line in its acceptance criteria list that this audit does not read: "${line}"; indent it under its criterion or give it its own number`;

test("AC-9 N-12 VER-R13-2: an uppercase lettered item keeps its id as written, and a line inside the numbered list the audit does not read is reported", () => {
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n1. a\n2A. b\n3. c\n"), { criteria: [
    { id: "AC-1", text: "a" }, { id: "AC-2A", text: "b" }, { id: "AC-3", text: "c" },
  ], problems: [] });
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n1. a\n- b must hold\n2. c\n"), { criteria: [{ id: "AC-1", text: "a" }, { id: "AC-2", text: "c" }],
    problems: [UNREAD_LINE("- b must hold")] });
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n1. a\n\n- b must hold\n\n2. c\n").problems, [UNREAD_LINE("- b must hold")], "after a blank line, between items");
});

test("AC-9 N-13 ADV-R13-2: a parent box's sub-bullet after a nested child box is read into the parent, and the child keeps its own lines", () => {
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n- [ ] Parent\n  - [ ] Child\n    - child sub\n  - parent sub\n- [ ] Last\n"), { criteria: [
    { id: "AC-1", text: "Parent - parent sub" }, { id: "AC-2", text: "Child - child sub" }, { id: "AC-3", text: "Last" },
  ], problems: [] });
});

test("AC-9 N-14 R13-GR-3: a bold id is the box's own and a stray lettered or bold box outside the section is reported", () => {
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n- [ ] **AC-6**: Six.\n- [ ] **AC-6a**: Six a.\n"), { criteria: [
    { id: "AC-6", text: "**AC-6**: Six." }, { id: "AC-6a", text: "**AC-6a**: Six a." },
  ], problems: [] }, "bold ids");
  for (const stray of ["AC-6a: late", "**AC-7**: late"]) {
    const ticket = `${TICKET}\n## Notes\n\n- [ ] ${stray}\n`;
    assert.deepEqual(auditedCriteria(ticket).problems, [UNREAD("Notes")], stray);
    assert.deepEqual(unreadCriteriaProblems(ticket), [], "the reader the other gates use is unchanged");
  }
});

test("AC-9 N-15 GR-6: a line continuing an item is read into it, an item indented one space is an item, and an unindented lettered line under an item is reported", () => {
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n1. The export runs\nfrom the menu.\n 2. It finishes.\n3. Three.\na. sub a\n4. Four.\n"), { criteria: [
    { id: "AC-1", text: "The export runs from the menu." }, { id: "AC-2", text: "It finishes." }, { id: "AC-3", text: "Three." }, { id: "AC-4", text: "Four." },
  ], problems: [UNREAD_LINE("a. sub a")] });
});

test("AC-9 N-18 SB14-1: a bullet or lettered line held after the last item is reported when a sub-heading or the end of the list closes it, and a plain paragraph still ends the list silently", () => {
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n1. a\n2. b\n- c must hold\n"), { criteria: [{ id: "AC-1", text: "a" }, { id: "AC-2", text: "b" }],
    problems: [UNREAD_LINE("- c must hold")] }, "a bullet at the end of the list");
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n1. a\n2. b\na. sub must hold\n").problems, [UNREAD_LINE("a. sub must hold")], "a lettered line under the last item");
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n1. a\n- b must hold\n### Edge cases\n2. c\n"), { criteria: [{ id: "AC-1", text: "a" }, { id: "AC-2", text: "c" }],
    problems: [UNREAD_LINE("- b must hold")] }, "a bullet closed by a sub-heading");
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n1. a\n2. b\n\nSource for AC-1: a note.\n- a source bullet\n").problems, [], "after a plain paragraph the list has ended");
});

test("AC-9 N-19 GR14-2: a numbered line indented to the open item's content column is nested in that item, and numbered lines nested under a read box are not items beside the boxes", () => {
  for (const gap of ["\n", "\n\n"]) {
    assert.deepEqual(auditedCriteria(`## Acceptance criteria\n\n1. Parent${gap}   1. step one${gap}   2. step two${gap}2. Next\n`), { criteria: [
      { id: "AC-1", text: "Parent 1. step one 2. step two" }, { id: "AC-2", text: "Next" },
    ], problems: [] }, JSON.stringify(gap));
  }
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n1. Parent\n   2. child\n"), { criteria: [{ id: "AC-1", text: "Parent 2. child" }], problems: [] });
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n- [ ] AC\n  1. x\n  2. y\n"), { criteria: [{ id: "AC-1", text: "AC 1. x 2. y" }], problems: [] });
});

test("AC-9 N-20 V14-5: under nested boxes each line is read into one criterion only", () => {
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n- [ ] Parent\n  - [ ] Child\n    - [ ] Grandchild\n      - grandchild sub\n    - child sub\n  - parent sub\n"), { criteria: [
    { id: "AC-1", text: "Parent - parent sub" }, { id: "AC-2", text: "Child - child sub" }, { id: "AC-3", text: "Grandchild - grandchild sub" },
  ], problems: [] });
});

test("AC-9 N-21 GR15-1: a heading ends checkbox indentation before the next numbered item", () => {
  for (const heading of ["### Edge cases", "## Notes\n\nA checklist outside the criteria.\n\n## Acceptance criteria"]) {
    const result = auditedCriteria(`## Acceptance criteria\n\n- [ ] The export runs from the menu\n${heading}\n  1. The export refuses an empty project\n`);
    assert.deepEqual(result.criteria, [{ id: "AC-1", text: "The export runs from the menu" }]);
    assert.equal(result.problems.length, 1, heading);
    assert.match(result.problems[0], /numbered items beside the checkboxes/);
  }
});

test("AC-9 N-22 GR15-2: a subheading preserves held lines when more numbered criteria follow", () => {
  const result = auditedCriteria("## Acceptance criteria\n\n1. The export runs\n\nIt must also:\n- Refuse an empty project\n### Edge cases\n2. The export works twice\n");
  assert.deepEqual(result, {
    criteria: [{ id: "AC-1", text: "The export runs" }, { id: "AC-2", text: "The export works twice" }],
    problems: [UNREAD_LINE("It must also:"), UNREAD_LINE("- Refuse an empty project")],
  });
});

test("AC-9 N-23: a numbered item after a fenced example is reported when the checkbox did not read it", () => {
  for (const fence of ["```", "~~~"]) {
    const result = auditedCriteria(`## Acceptance criteria\n- [ ] Export works\n\n${fence}text\nexample\n${fence}\n\n  2. Reject an empty project\n`);
    assert.deepEqual(result.criteria, [{ id: "AC-1", text: "Export works" }]);
    assert.equal(result.problems.length, 1, fence);
    assert.match(result.problems[0], /numbered items beside the checkboxes/);
  }
});

test("ISS-15204 reads a numbered checkbox and keeps its criterion text", () => {
  const ticket = "## Acceptance criteria\n\n1. [ ] **C1** Cover the change.\n";
  assert.deepEqual(ticketCriteria(ticket), [{ id: "AC-1", text: "**C1** Cover the change." }]);
  assert.deepEqual(unreadCriteriaProblems(ticket), []);
});

test("ISS-14438 item 18: plain bullets under an acceptance criteria heading are read in order when the ticket has no boxes or numbers", () => {
  assert.deepEqual(auditedCriteria("## Scope\n\n- not a criterion\n\n## Acceptance criteria\n\n- The hook runs first.\n  It covers both runtimes.\n* AC-7: the inbox shows it\n  - in the CLI\n\nNote for reviewers.\n\n## Notes\n\n- also not one\n"),
    { criteria: [{ id: "AC-1", text: "The hook runs first. It covers both runtimes." }, { id: "AC-7", text: "AC-7: the inbox shows it - in the CLI" }], problems: [] });
  assert.deepEqual(auditedCriteria("## Acceptance criteria\n\n- [ ] boxed\n- plain note\n").criteria, [{ id: "AC-1", text: "boxed" }], "a boxed list keeps its reading");
});
