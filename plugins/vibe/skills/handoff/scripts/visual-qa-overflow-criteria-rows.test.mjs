import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import test, { after } from "node:test";
import { localPlanPaths } from "../../../lib/vibe/scripts/session-artifact-paths.mjs";
import { bindProviderInProcess } from "../../vibe/scripts/test-fixtures.mjs";
import { criteriaSession } from "./visual-qa-overflow-criteria-test-fixture.mjs";

bindProviderInProcess(after);

const CELLS = (id) => [id, `\`${id}\``, `**${id}**`, `_${id}_`, `~~${id}~~`, `[${id}](x)`, `[\`${id}\`][ref]`, `${id}: Board`, `${id} (web)`, id.toLowerCase(),
  `<b>${id}</b>`, `(${id})`, id.replace("AC-", "AC\u2011"), id.replace("AC-", "AC\\-"), id.replace("AC-", "AC\u200b-"), `DT-9, ${id}`, `DT-9 / **${id}**`];
/** First cells that name AC-1 as one of several criteria, or criteria no plain id settles. */
const SEVERAL = ["AC-1, AC-2", "AC-3 and AC-1", "AC-0 to AC-2", "AC-0\u2013AC-2", "AC-3, 1", "Board: AC-1", "AC-2, AC-3", "ISS-1:AC-1", "ISS-1:AC-1: Board"];
/** First cells that name other criteria, or none. */
const OTHERS = { "AC-1": ["AC-10", "AC-2", "XAC-1", "AC-1a", "DT-1", "Back to the account page"], "ISS-1:AC-1": ["ISS-11:AC-1", "ISS-1:AC-10", "ISS-2:AC-1"] };

test("ISS-14883 AC-7 comparison: a decision-table row naming a criterion in any spelling keeps it from a body at the gate, board, PR-create and brief", async (t) => {
  const session = criteriaSession(t);
  const table = localPlanPaths(session.worktree).decisionTable;
  const write = (cell) => writeFileSync(table, `## Current Code\n\n| Row | Outcome |\n| --- | --- |\n| ${cell} | existing |\n\n## Intended Change\n\n| DT-BOARD-2 | designed |\n`);
  const brief = (file) => session.brief(file, "--worktree", session.worktree, ...session.bodies);
  for (const id of ["AC-1", "ISS-1:AC-1"]) {
    const file = session.findings(session.base, `intended: ${id}`);
    const named = [...CELLS(id), ...(id === "AC-1" ? SEVERAL : ["AC-1"])];
    const refusal = new RegExp(`unintended overflow.*${id}, which the session decision table does not hold`);
    write("DT-1");
    assert.equal(await session.gate(file), "");
    for (const cell of OTHERS[id]) {
      write(cell);
      assert.equal(brief(file).status, 0, `${id}: "${cell}" names another criterion`);
      const { create, board } = await session.local(file);
      assert.deepEqual({ create, board }, { create: "", board: "" }, `${id}: "${cell}" names another criterion`);
    }
    for (const cell of named) {
      write(cell);
      assert.match(brief(file).stderr, refusal, `brief, ${id}: "${cell}"`);
      for (const [reader, text] of Object.entries(await session.local(file))) assert.match(text, refusal, `${reader}, ${id}: "${cell}"`);
    }
    for (const cell of named) {
      write(cell);
      assert.match(await session.gate(file), refusal, `gate, ${id}: "${cell}"`);
    }
    const others = OTHERS[id].join(" | x |\n| ");
    write(others);
    assert.equal(await session.gate(file), "", `gate, ${id}: every row names another criterion`);
  }
  write("`DT-BOARD-9`");
  writeFileSync(table, "| `AC-1` | designed |\n");
  assert.match(await session.gate(session.findings(session.base, "intended: AC-1")), /does not hold/, "a marked-up cell is no citable row, as before");
  writeFileSync(table, "| AC-1 | designed |\n");
  assert.equal(await session.gate(session.findings(session.base, "intended: AC-1")), "", "a citable criterion row still verifies");
});

/** Table lines that name each listed criterion in a spelling a first-cell reader can miss. */
const SPELLINGS = [
  ["| AC-1<br>Board | x |", "AC-1"], ["| AC-1_web | x |", "AC-1"], ["| AC - 1 | x |", "AC-1"], ["| AC&#45;1 | x |", "AC-1"], ["| **AC-1**Board | x |", "AC-1"],
  ["| AC #1 | x |", "AC-1"], ["| ACs 1-3 | x |", "AC-1", "AC-2"], ["| AC-1~3 | x |", "AC-1", "AC-2"], ["| [AC-1](a(b)c) | x |", "AC-1"],
  ["| ISS-1 AC-1 | x |", "ISS-1:AC-1"], ["| AC-01 | x |", "AC-1"], ["| ISS-123:AC-1 | x |", "AC-1"], ["| AC-1 thru AC-3 | x |", "AC-1", "AC-2"], ["<tr><td>AC-1</td></tr>", "AC-1"], ["- | AC-1 | x |", "AC-1"], ["| AC-1", "AC-1"],
  ["| DT_AC-1 | x |", "AC-1"], ["| web_AC-1 | x |", "AC-1"], ["| **Board**AC-1 | x |", "AC-1"], ["| web \\| AC-1 | x |", "AC-1"], ["1. | AC-1 | x |", "AC-1"],
  ["- [ ] | AC-1 | x |", "AC-1"], ["\u2502 AC-1 \u2502 x \u2502", "AC-1"], ["| Criterion 1 | x |", "AC-1"], ["| DT-AC-7 | x |", "AC-1"], ["| ISS-2:AC-1 | x |", "AC-1"],
];
/** Table lines that name no criterion a disposition could cite as each listed one, which the gate accepts from the body. */
const ELSEWHERE = [["| AC-10 | x |", "AC-1"], ["| AC-1a | x |", "AC-1"], ["| ISS-2:AC-1 | x |", "ISS-1:AC-1"], ["| Back to the account page | x |", "AC-1"],
  ["| DT-3 | per AC-1 |", "AC-1"], ["| ID | What |", "AC-1"], ["AC-1 is settled.", "AC-1"],
  ["|---|---|", "AC-1"], ["| AC | What |", "AC-1"], ["| Variant A, C | x |", "AC-1"], ["| Board &amp; header 2 | x |", "AC-1"], ["| `AC-2` | x |", "AC-1"],
  ["| **AC-2** | x |", "AC-1"], ["| Back 2 the account | AC-1 |", "AC-1"]];

test("ISS-14883 AC-7 the gate reads a criterion named in any of these table lines as held by the table", async (t) => {
  const session = criteriaSession(t);
  const table = localPlanPaths(session.worktree).decisionTable;
  const missed = [];
  for (const [line, ...ids] of SPELLINGS) for (const id of ids) {
    writeFileSync(table, `## Current Code\n\n| Row | Outcome |\n| --- | --- |\n${line}\n`);
    const refusal = await session.gate(session.findings(session.base, `intended: ${id}`));
    if (!/unintended overflow/.test(refusal)) missed.push(`${id}: ${line} ${refusal}`);
  }
  for (const [line, id] of ELSEWHERE) {
    writeFileSync(table, `## Current Code\n\n| Row | Outcome |\n| --- | --- |\n${line}\n`);
    const refusal = await session.gate(session.findings(session.base, `intended: ${id}`));
    if (refusal) missed.push(`${id} elsewhere: ${line} ${refusal}`);
  }
  assert.deepEqual(missed, []);
});

test("ISS-14883 AC-7 comparison: every cell spelling in every table line shape, refused at the board", async (t) => {
  const session = criteriaSession(t);
  const table = localPlanPaths(session.worktree).decisionTable;
  const spellings = { "AC-1": ["DT_AC-1", "web_AC-1", "**Board**AC-1", "web \\| AC-1", "Criterion 1", "Acceptance criterion 1", "AC-1<br>Board", "AC-1_web", "AC - 1", "AC&#45;1", "AC&#8209;1", "**AC-1**Board", "AC #1", "ACs 1-3", "AC-1~3", "[AC-1](a(b)c)", "ISS-123:AC-1",
    "Board<br>AC-1", "A.C.-1", "&#65;C-1", "AC-01", "ac-1", "A<b></b>C-1"], "AC-2": ["AC-1, and 2", "AC-1 thru AC-3", "AC-1 (web) to AC-3"], "ISS-1:AC-1": ["ISS-1 AC-1", "ISS-1/AC-1", "AC-1"] };
  const missed = [];
  for (const [id, cells] of Object.entries(spellings)) {
    const file = session.findings(session.base, `intended: ${id}`);
    session.table("DT-BOARD-2");
    assert.equal(await session.gate(file), "");
    for (const cell of cells) for (const line of [`| ${cell} | x |`, `|${cell}|x|`, `> | ${cell} | x |`, `- | ${cell} | x |`, `| ${cell}`, `<tr><td>${cell}</td></tr>`,
      `1. | ${cell} | x |`, `- [ ] | ${cell} | x |`, `\u2502 ${cell} \u2502 x \u2502`]) {
      writeFileSync(table, `## Current Code\n\n| Row | Outcome |\n| --- | --- |\n${line}\n`);
      if (!/unintended overflow/.test(session.board(file))) missed.push(`${id}: ${line}`);
    }
  }
  assert.deepEqual(missed, []);
});

test("ISS-14883 AC-7 a decision table with no row at all cannot verify a criterion", async (t) => {
  const session = criteriaSession(t);
  const file = session.findings(session.base, "intended: AC-1");
  for (const text of ["", "\n", "# Decision table\n\nThe board is designed to scroll.\n"]) {
    session.table("DT-BOARD-2");
    assert.equal(await session.gate(file), "");
    writeFileSync(localPlanPaths(session.worktree).decisionTable, text);
    assert.match(session.board(file), /cannot be verified without the session decision table/);
    assert.match(await session.gate(file), /cannot be verified without the session decision table/);
  }
});

test("ISS-14883 AC-7 a decision table that is missing or cannot be read allows no criterion locally, and the merge guard and remote board read the verdict", async (t) => {
  const session = criteriaSession(t);
  const file = session.findings(session.base, "intended: AC-1");
  const table = localPlanPaths(session.worktree).decisionTable;
  for (const why of ["missing", "a directory"]) {
    session.table("DT-BOARD-2");
    assert.equal(await session.gate(file), "");
    rmSync(table);
    if (why === "a directory") mkdirSync(table);
    const refusal = /unintended overflow.*cannot be verified without the session decision table/;
    const { create, board, merge, remoteBoard } = await session.later(file);
    assert.match(create, refusal, why);
    assert.match(board, refusal, why);
    assert.deepEqual({ merge, remoteBoard }, { merge: "", remoteBoard: "" }, why);
    assert.match(session.brief(file, "--worktree", session.worktree, ...session.bodies).stderr, refusal, why);
    assert.match(await session.gate(file), refusal, why);
    rmSync(table, { recursive: true, force: true });
  }
});
