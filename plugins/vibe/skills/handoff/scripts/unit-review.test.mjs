import assert from "node:assert/strict";
import test, { after } from "node:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { namesIn } from "./criterion-surface.mjs";
import { disposeGaps, gapLines, Origin, prdCriteria, pullRequestLookup, requiredCells, reviewGaps, reviewUnit, ticketStatusLookup, unitCriteria } from "./unit-review.mjs";
import { budgetMs } from "./list-query-performance.mjs";
import { readOperatorRuling } from "./rulings-check.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";

const { unitReviewProblem } = await vibeCore("lib/handoff/scripts/unit-review-record.mjs");
const { boundEvidenceReader, evidenceFingerprint } = await vibeCore("lib/handoff/scripts/handoff-evidence.mjs");
const { unitStatusProblem } = await vibeCore("hooks/unit-status-guard.mjs");
const { providerDataOr, sessionBinding } = await vibeCore("lib/vibe/scripts/provider.mjs");
import { bindProviderInProcess } from "../../vibe/scripts/test-fixtures.mjs";

// Tickets exist only with a tracker bound, so these run bound to the provider this repository ships (spawned scripts inherit it).
bindProviderInProcess(after);

const SCRIPT = fileURLToPath(new URL("./unit-review.mjs", import.meta.url));
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

const PRD = `# Grouped sections

## Acceptance criteria

- [ ] Group by Status bands on Sessions, Branches and Documents lists on Web and Desktop.
- [ ] Documents keep their manual order inside a group.

## Business rules

**BR-8-01.** Group by status, owner and priority where available.
- ISS-42 is the decision ticket for pushdown.
`;

const review = (rows, extra = {}) => ({ pages: ["Sessions", "Branches"], otherPages: ["Documents"], surfaces: ["Web", "Desktop"], listQueries: [], rows, ...extra });
const code = (criterion) => ({ criterion, part: "code", verdict: "MET", ref: "src/a.ts:1" });
const visual = (criterion, page, surface, capture = `${page}-${surface}.png`) => ({ criterion, part: "visual", verdict: "MET", page, surface, capture });
const everyCell = (criterion, pages = ["Sessions", "Branches"]) => pages.flatMap((page) => ["Web", "Desktop"].map((surface) => visual(criterion, page, surface)));
const passing = { codeRef: () => null, capture: (file) => ({ problem: null, sha256: file }) };

test("a PRD's criteria are its acceptance checklist and the lines that lead with their own id, never a ticket reference", () => {
  assert.deepEqual(prdCriteria("PRD-7", PRD).map(({ id }) => id), ["PRD-7:AC-1", "PRD-7:AC-2", "PRD-7:BR-8-01"]);
  assert.equal(prdCriteria("PRD-7", PRD)[2].text, "Group by status, owner and priority where available.");
});

test("page names match as words in either number", () => {
  assert.deepEqual(namesIn("each session row and the Branches list", ["Sessions", "Branches", "Documents"]), ["Sessions", "Branches"]);
  assert.deepEqual(namesIn("documentation", ["Documents"]), []);
});

test("a criterion needs every page and surface it names; a PRD criterion only the touched ones", () => {
  const text = "Group by Status bands on Sessions, Branches and Documents lists on Web and Desktop.";
  assert.deepEqual(requiredCells({ text, origin: Origin.Prd }, review([])), { pages: ["Sessions", "Branches"], surfaces: ["Web", "Desktop"] });
  assert.deepEqual(requiredCells({ text, origin: Origin.Ticket }, review([])).pages, ["Sessions", "Branches", "Documents"]);
  assert.deepEqual(requiredCells({ text: "The Branches bar offers Favorite on the web route", origin: Origin.Ticket }, review([])), { pages: ["Branches"], surfaces: ["Web"] });
});

test("an across-pages criterion, or one naming no page, needs every touched page; one naming no surface needs every surface", () => {
  assert.deepEqual(requiredCells({ text: "Group by status, owner and priority where available.", origin: Origin.Prd }, review([])), { pages: ["Sessions", "Branches"], surfaces: ["Web", "Desktop"] });
  assert.deepEqual(requiredCells({ text: "A group count describes the rows it heads", origin: Origin.Ticket }, review([])).pages, ["Sessions", "Branches"]);
  assert.deepEqual(requiredCells({ text: "Every list page shows a Project column", origin: Origin.Ticket }, review([])).pages, ["Sessions", "Branches", "Documents"]);
  assert.deepEqual(requiredCells({ text: "Desktop shows the toast", origin: Origin.Ticket }, review([], { surfaces: ["Web"] })).surfaces, ["Desktop"]);
});

test("a PRD criterion naming only pages the unit does not touch is out of scope and listed", () => {
  const criteria = [{ id: "PRD-7:AC-2", text: "Documents keep their manual order inside a group.", origin: Origin.Prd }];
  const result = reviewGaps(criteria, review([]), passing);
  assert.deepEqual(result.gaps, []);
  assert.deepEqual(gapLines(result), ["OUT-OF-SCOPE PRD-7 AC-2: names only pages the unit does not touch"]);
});

test("code review alone, or visual QA alone, does not pass a criterion", () => {
  const criteria = [{ id: "ISS-1:AC-1", text: "A group count describes the rows it heads", origin: Origin.Ticket }];
  assert.deepEqual(reviewGaps(criteria, review([code("ISS-1:AC-1"), ...everyCell("ISS-1:AC-1")]), passing).gaps, []);
  assert.deepEqual(reviewGaps(criteria, review(everyCell("ISS-1:AC-1")), passing).gaps[0].missing, ["no code review row (file:line)"]);
  assert.equal(reviewGaps(criteria, review([code("ISS-1:AC-1")]), passing).gaps[0].missing.length, 4);
});

test("one page or one surface never stands in for the rest", () => {
  const criteria = [{ id: "ISS-1:AC-1", text: "Bulk Remove Tag shows a toast with Undo on Sessions and Branches", origin: Origin.Ticket }];
  const onlySessionsWeb = review([code("ISS-1:AC-1"), visual("ISS-1:AC-1", "Sessions", "Web")]);
  assert.deepEqual(reviewGaps(criteria, onlySessionsWeb, passing).gaps[0].missing, [
    "no visual QA capture for Sessions on Desktop", "no visual QA capture for Branches on Web", "no visual QA capture for Branches on Desktop",
  ]);
});

test("one capture used for two cells is refused, and a failing evidence check is a gap", () => {
  const criteria = [{ id: "ISS-1:AC-1", text: "Sessions shows the count on Web", origin: Origin.Ticket }];
  const reused = review([code("ISS-1:AC-1"), visual("ISS-1:AC-1", "Sessions", "Web", "same.png"), visual("ISS-1:AC-1", "Branches", "Web", "same.png")]);
  assert.deepEqual(reviewGaps(criteria, reused, passing).problems, ["one capture stands in for sessions on web and branches on web; each page on each surface needs its own capture"]);
  const broken = { codeRef: () => "code ref src/a.ts does not exist at HEAD", capture: () => ({ problem: "capture x.png does not exist", sha256: null }) };
  assert.deepEqual(reviewGaps(criteria, review([code("ISS-1:AC-1"), visual("ISS-1:AC-1", "Sessions", "Web")]), broken).gaps[0].missing, [
    "code ref src/a.ts does not exist at HEAD", "Sessions on Web: capture x.png does not exist",
  ]);
});

test("a PARTIAL or MISSED row is a gap, and rows for unknown criteria or malformed reviews are problems", () => {
  const criteria = [{ id: "ISS-1:AC-1", text: "Sessions on Web", origin: Origin.Ticket }];
  const partial = review([code("ISS-1:AC-1"), { ...visual("ISS-1:AC-1", "Sessions", "Web"), verdict: "PARTIAL", note: "no Undo" }]);
  assert.deepEqual(reviewGaps(criteria, partial, passing).gaps[0].missing, ["visual PARTIAL (no Undo)", "no visual QA capture for Sessions on Web"]);
  assert.deepEqual(reviewGaps(criteria, review([code("ISS-9:AC-1"), code("ISS-1:AC-1"), visual("ISS-1:AC-1", "Sessions", "Web")]), passing).problems, ["review row for ISS-9:AC-1, which the unit does not list"]);
  assert.deepEqual(reviewGaps(criteria, { rows: [] }, passing).problems, [
    "review.json needs pages as a list of names (both empty only for a unit with no user interface)", "review.json needs surfaces as a list of names (both empty only for a unit with no user interface)",
    "review.json needs listQueries: every grouped, sorted or paginated list query the unit touches, or an empty list when it touches none",
  ]);
});

test("the gap list is ordered by ticket and criterion number", () => {
  const lines = gapLines({ problems: [], outOfScope: [], gaps: [
    { ticket: "ISS-2", criterion: "AC-10", missing: ["x"] }, { ticket: "ISS-1", criterion: "AC-2", missing: ["y"] }, { ticket: "ISS-2", criterion: "AC-2", missing: ["z"] },
  ] });
  assert.deepEqual(lines, ["GAP ISS-1 AC-2: y", "GAP ISS-2 AC-2: z", "GAP ISS-2 AC-10: x"]);
});

test("the unit's criteria are the ticket's, every member's and every PRD's", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "unit-criteria-"));
  try {
    writeFileSync(path.join(dir, "member.md"), "## Acceptance criteria\n\n- [ ] Branches bar offers Favorite\n");
    writeFileSync(path.join(dir, "prd.md"), PRD);
    const { criteria, problems } = unitCriteria({ slug: "ISS-1", ticket: "## Acceptance criteria\n\n- [ ] Sessions bar offers Priority\n", members: [`ISS-2=${path.join(dir, "member.md")}`], prds: [`PRD-7=${path.join(dir, "prd.md")}`], recorded: ["ISS-2", "ISS-3"] });
    assert.deepEqual(criteria.map(({ id }) => id), ["ISS-1:AC-1", "ISS-2:AC-1", "PRD-7:AC-1", "PRD-7:AC-2", "PRD-7:BR-8-01"]);
    assert.deepEqual(problems, ["member ISS-3 is recorded on the session but has no --member body; its criteria are not audited"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the CLI prints the gap list, exits 1 until both parts pass on every page and surface, and records the unit's review", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "unit-review-"));
  try {
    const wt = path.join(dir, "wt");
    mkdirSync(path.join(wt, "src"), { recursive: true });
    writeFileSync(path.join(wt, "src", "a.ts"), "export const a = 1;\nexport const b = 2;\n");
    execFileSync("git", ["init", "-q", wt]);
    execFileSync("git", ["-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "add", "."]);
    execFileSync("git", ["-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
    writeFileSync(path.join(dir, "ticket.md"), "## Acceptance criteria\n\n- [ ] Sessions bar offers Priority on Web and Desktop\n");
    writeFileSync(path.join(dir, "member.md"), "## Acceptance criteria\n\n- [ ] Branches bar offers Favorite on Web and Desktop\n");
    for (const name of ["s-web", "s-desk", "b-web", "b-desk"]) writeFileSync(path.join(dir, `${name}.png`), Buffer.concat([PNG, Buffer.from(name)]));
    writeFileSync(path.join(dir, "text.png"), "not an image");
    const rows = [
      { criterion: "AC-1", part: "code", verdict: "MET", ref: "src/a.ts:2" },
      { criterion: "AC-1", part: "visual", verdict: "MET", page: "Sessions", surface: "Web", capture: "s-web.png" },
      { criterion: "AC-1", part: "visual", verdict: "MET", page: "Sessions", surface: "Desktop", capture: "s-desk.png" },
      { criterion: "ISS-2:AC-1", part: "code", verdict: "MET", ref: "src/a.ts:9" },
      { criterion: "ISS-2:AC-1", part: "visual", verdict: "MET", page: "Branches", surface: "Web", capture: "b-web.png" },
      { criterion: "ISS-2:AC-1", part: "visual", verdict: "MET", page: "Branches", surface: "Desktop", capture: "text.png" },
    ];
    const write = (list) => writeFileSync(path.join(dir, "review.json"), JSON.stringify({ pages: ["Sessions", "Branches"], surfaces: ["Web", "Desktop"], listQueries: [], rows: list }));
    const body = path.join(dir, "body.md");
    writeFileSync(body, "## Summary\nNo override.\n");
    const orch = path.join(dir, "orch");
    mkdirSync(orch);
    writeFileSync(path.join(orch, "board.json"), JSON.stringify({ units: { "ISS-1": { tickets: ["ISS-1", "ISS-2"], writer: "w" } } }));
    const run = () => spawnSync(process.execPath, [SCRIPT, "--worktree", wt, "--slug", "ISS-1", "--ticket", path.join(dir, "ticket.md"), "--member", `ISS-2=${path.join(dir, "member.md")}`, "--review", path.join(dir, "review.json"), "--body", body, "--at", "head", "--record", orch, "--unit", "ISS-1"], { encoding: "utf8" });
    write(rows);
    const failing = run();
    assert.equal(failing.status, 1, failing.stderr);
    assert.match(failing.stdout, /^GAP ISS-2 AC-1: code ref src\/a\.ts:9 is past the end of src\/a\.ts \(3 lines\); Branches on Desktop: capture .*text\.png is not a PNG, JPEG, WebP or GIF image$/m);
    assert.match(unitReviewProblem(orch, "ISS-1", { tickets: ["ISS-1", "ISS-2"] }), /has 1 gaps/);
    writeFileSync(body, "Vibe gate override: ISS-14136: approved unit-review gate defect.\n");
    write(rows.map((row) => row.criterion === "ISS-2:AC-1" ? { ...row, override: "ISS-14136" } : row));
    const overridden = run();
    assert.equal(overridden.status, 0, overridden.stdout + overridden.stderr);
    const overrideRecord = JSON.parse(readFileSync(path.join(orch, "evidence", "unit-review-ISS-1.json"), "utf8"));
    assert.deepEqual(overrideRecord.coveredGaps, [{ ticket: "ISS-2", criterion: "AC-1",
      missing: ["code ref src/a.ts:9 is past the end of src/a.ts (3 lines)", `Branches on Desktop: capture ${path.join(dir, "text.png")} is not a PNG, JPEG, WebP or GIF image`],
      override: "ISS-14136" }]);
    writeFileSync(body, "## Summary\nNo override.\n");
    write([...rows.slice(0, 3), { ...rows[3], ref: "src/a.ts:1" }, rows[4], { ...rows[5], capture: "b-desk.png" }]);
    const passed = run();
    assert.equal(passed.status, 0, passed.stdout + passed.stderr);
    assert.match(passed.stdout, /^unit review: 2 criteria, 0 with gaps, 0 problems, 0 out of scope$/m);
    const recorded = JSON.parse(readFileSync(path.join(orch, "evidence", "unit-review-ISS-1.json"), "utf8"));
    assert.deepEqual([recorded.ok, recorded.tickets], [true, ["ISS-1", "ISS-2"]]);
    assert.equal(unitReviewProblem(orch, "ISS-1", { tickets: ["ISS-1", "ISS-2"] }), null);
    assert.match(unitReviewProblem(orch, "ISS-1", { tickets: ["ISS-1", "ISS-2", "ISS-4"] }), /does not cover ISS-4, added after it ran/);
    assert.match(unitReviewProblem(orch, "ISS-9", { tickets: ["ISS-9"] }), /has no recorded review/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a unit touching a grouped, sorted or paginated list query with no load-time criterion gets a GAP line", () => {
  const criteria = [{ id: "ISS-1:AC-1", text: "Issues can be grouped by Owner", origin: Origin.Ticket }];
  const rows = [code("ISS-1:AC-1"), ...everyCell("ISS-1:AC-1", ["Issues"])];
  const grouped = review(rows, { pages: ["Issues"], listQueries: [{ page: "Issues", kind: "grouped", ref: "src/a.ts:1" }] });
  const result = reviewGaps(criteria, grouped, { ...passing, anchor: "ISS-1" });
  assert.deepEqual(gapLines(result), ["GAP ISS-1 performance Issues grouped: no criterion names a load time for the grouped Issues list query; add one to the plan or the ticket's criteria"]);
  assert.deepEqual(reviewGaps(criteria, { ...grouped, listQueries: [] }, passing).gaps, [], "a unit that touches no list query owes no performance criterion");
});

test("a load-time criterion needs a measured row with its command, dataset size and a timing within the stated time", () => {
  assert.deepEqual([budgetMs("Grouping Issues by owner loads within 2 s at production scale"), budgetMs("Next page renders in 300 ms"), budgetMs("Issues can be grouped")], [2000, 300, null]);
  const text = "Grouping Issues by owner loads within 2 s at production scale";
  const criteria = [{ id: "PLN-5:AC-1", text, origin: Origin.Ticket }];
  const query = { pages: ["Issues"], listQueries: [{ page: "Issues", kind: "grouped", ref: "src/a.ts:1" }] };
  const base = [code("PLN-5:AC-1"), ...everyCell("PLN-5:AC-1", ["Issues"])];
  const measured = (extra) => ({ criterion: "PLN-5:AC-1", part: "measured", verdict: "MET", command: "pnpm perf group-owner", datasetRows: 48000, timingMs: 1400, ...extra });
  const gaps = (rows) => reviewGaps(criteria, review(rows, query), { ...passing, anchor: "ISS-1" }).gaps.map((gap) => gap.missing).flat();
  assert.deepEqual(gaps(base), ["no measured row (the command run, the dataset's row count and the timing) for its 2000 ms load time"]);
  assert.deepEqual(gaps([...base, measured({ timingMs: 31000 })]), ["measured 31000 ms on 48000 rows, over its 2000 ms load time"]);
  assert.deepEqual(gaps([...base, measured({ datasetRows: 0 })]), ["a measured row needs datasetRows, the dataset's row count"]);
  assert.deepEqual(gaps([...base, measured({ command: "" })]), ["a measured row needs the command it ran"]);
  assert.deepEqual(gaps([...base, measured()]), [], "the criterion names the query's page, kind and a load time, and its measurement is within it");
});

test("a plan's acceptance criteria join the unit's criteria, so the performance criterion can come from the plan", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "unit-plan-"));
  try {
    writeFileSync(path.join(dir, "plan.md"), "## Acceptance criteria\n\n- [ ] Grouping Issues by owner loads within 2 s at production scale\n");
    const { criteria } = unitCriteria({ slug: "ISS-1", ticket: "## Acceptance criteria\n\n- [ ] Issues can be grouped by Owner\n", plans: [`PLN-5=${path.join(dir, "plan.md")}`] });
    assert.deepEqual(criteria.map(({ id, origin }) => `${id} ${origin}`), ["ISS-1:AC-1 ticket", "PLN-5:AC-1 ticket"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a unit with no user interface passes on code rows alone, and a criterion there that still names a page or surface is a gap", () => {
  const criteria = [
    { id: "ISS-1:AC-1", text: "The audit refuses a review with no code row", origin: Origin.Ticket },
    { id: "ISS-1:AC-2", text: "The API rejects a malformed batch", origin: Origin.Ticket },
  ];
  const noUi = review([code("ISS-1:AC-1"), code("ISS-1:AC-2")], { pages: [], surfaces: [] });
  assert.deepEqual(reviewGaps(criteria, noUi, passing), { gaps: [], problems: [], outOfScope: [], notVisible: [] });
  assert.deepEqual(reviewGaps(criteria, review([code("ISS-1:AC-1")], { pages: [], surfaces: [] }), passing).gaps, [{ ticket: "ISS-1", criterion: "AC-2", missing: ["no code review row (file:line)"] }]);
  const visible = [{ id: "ISS-1:AC-3", text: "Documents shows the Project column on Desktop", origin: Origin.Ticket }];
  assert.deepEqual(reviewGaps(visible, review([code("ISS-1:AC-3")], { pages: [], surfaces: [] }), passing).gaps[0].missing,
    ["names Documents, Desktop, so it is user-visible and needs visual QA, but the review declares no pages or surfaces", "no visual QA capture for Documents on Desktop"]);
  assert.deepEqual(reviewGaps(criteria, review([], { pages: ["Sessions"], surfaces: [] }), passing).problems,
    ["review.json declares pages without surfaces, or surfaces without pages; a unit with a user interface names both, one with none leaves both empty"]);
});

test("a unit with no user interface records a passing review from code rows, so its tickets may move", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "unit-review-no-ui-"));
  try {
    const wt = path.join(dir, "wt");
    mkdirSync(wt);
    writeFileSync(path.join(wt, "a.mjs"), "export const a = 1;\n");
    execFileSync("git", ["init", "-q", wt]);
    execFileSync("git", ["-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "add", "."]);
    execFileSync("git", ["-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
    writeFileSync(path.join(dir, "ticket.md"), "## Acceptance criteria\n\n- [ ] The audit refuses a review with no code row\n");
    writeFileSync(path.join(dir, "member.md"), "## Acceptance criteria\n\n- [ ] The guard refuses an unreviewed move\n");
    writeFileSync(path.join(dir, "review.json"), JSON.stringify({ pages: [], surfaces: [], listQueries: [], rows: [
      { criterion: "AC-1", part: "code", verdict: "MET", ref: "a.mjs:1" }, { criterion: "ISS-2:AC-1", part: "code", verdict: "MET", ref: "a.mjs:1" },
    ] }));
    const orch = path.join(dir, "orch");
    mkdirSync(orch);
    writeFileSync(path.join(orch, "board.json"), JSON.stringify({ units: { "ISS-1": { tickets: ["ISS-1", "ISS-2"], writer: "w" } } }));
    const result = spawnSync(process.execPath, [SCRIPT, "--worktree", wt, "--slug", "ISS-1", "--ticket", path.join(dir, "ticket.md"), "--member", `ISS-2=${path.join(dir, "member.md")}`,
      "--review", path.join(dir, "review.json"), "--at", "head", "--record", orch, "--unit", "ISS-1"], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(unitReviewProblem(orch, "ISS-1", { tickets: ["ISS-1", "ISS-2"] }), null);
    assert.equal(unitStatusProblem({ slug: "ISS-2", status: "DONE", cwd: dir, home: orch }), null, "the status guard lets a reviewed non-UI unit's tickets move");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a NOT-VISIBLE row stands in for visual QA only on a criterion naming no page or surface, needs its reason, and is printed for the operator", () => {
  const notVisible = (criterion, reason = "the API refuses it before any page renders") => ({ criterion, part: "visual", verdict: "NOT-VISIBLE", reason });
  const apiOnly = [{ id: "ISS-1:AC-1", text: "The API rejects a malformed batch", origin: Origin.Ticket }];
  const accepted = reviewGaps(apiOnly, review([code("ISS-1:AC-1"), notVisible("ISS-1:AC-1")]), passing);
  assert.deepEqual([accepted.gaps, accepted.problems], [[], []]);
  assert.deepEqual(gapLines(accepted), ["NOT-VISIBLE ISS-1 AC-1: the API refuses it before any page renders"]);
  const refused = (text, row = notVisible("ISS-1:AC-1")) => reviewGaps([{ id: "ISS-1:AC-1", text, origin: Origin.Ticket }], review([code("ISS-1:AC-1"), row]), passing);
  assert.deepEqual(refused("The Sessions API rejects a malformed batch").gaps[0].missing, [
    "NOT-VISIBLE is refused: it names Sessions, so it needs visual QA", "no visual QA capture for Sessions on Web", "no visual QA capture for Sessions on Desktop",
  ]);
  assert.match(refused("Documents rejects a malformed batch").gaps[0].missing[0], /^NOT-VISIBLE is refused: it names Documents/, "a page from otherPages counts too");
  assert.match(refused("The API rejects a malformed batch on Desktop").gaps[0].missing[0], /^NOT-VISIBLE is refused: it names Desktop/);
  assert.match(refused("The API rejects a malformed batch on every list page").gaps[0].missing[0], /^NOT-VISIBLE is refused: it names every page/);
  assert.match(refused("The API rejects a malformed batch on both surfaces").gaps[0].missing[0], /^NOT-VISIBLE is refused: it names every surface/);
  const blank = refused("The API rejects a malformed batch", notVisible("ISS-1:AC-1", "  "));
  assert.equal(blank.gaps[0].missing[0], "a NOT-VISIBLE row needs its reason");
  assert.deepEqual(gapLines(blank).filter((line) => line.startsWith("NOT-VISIBLE")), [], "a refused exemption is never printed as one");
});

test("ISS-14136 AC-1: a criterion the audit marks no-surface needs no capture and no NOT-VISIBLE row, keeps its code row, and is printed", () => {
  const criteria = [{ id: "ISS-1:AC-1", text: "The API rejects a malformed batch on Desktop", origin: Origin.Ticket }];
  const marks = new Map([["ISS-1:AC-1", { reason: "Desktop is the client process here", test: { file: "api.test.ts", name: "rejects a malformed batch" } }]]);
  const unmarked = reviewGaps(criteria, review([code("ISS-1:AC-1")]), passing);
  assert.deepEqual(unmarked.gaps[0].missing, ["no visual QA capture for Sessions on Desktop", "no visual QA capture for Branches on Desktop"], "unmarked, the unit with pages still asks for its captures");
  const marked = reviewGaps(criteria, review([code("ISS-1:AC-1")]), { ...passing, marks });
  assert.deepEqual([marked.gaps, marked.notVisible], [[], []]);
  assert.deepEqual(gapLines(marked), ["NO-SURFACE ISS-1 AC-1: Desktop is the client process here"]);
  assert.deepEqual(reviewGaps(criteria, review([]), { ...passing, marks }).gaps, [{ ticket: "ISS-1", criterion: "AC-1", missing: ["no code review row (file:line)"] }], "the mark removes the capture, never the code review");
  const withRow = reviewGaps(criteria, review([code("ISS-1:AC-1"), { criterion: "ISS-1:AC-1", part: "visual", verdict: "NOT-VISIBLE", reason: "nothing to see" }]), { ...passing, marks });
  assert.deepEqual([withRow.gaps, withRow.notVisible], [[], []], "the mark decides; the NOT-VISIBLE row is not judged");
  const other = reviewGaps(criteria, review([code("ISS-1:AC-1")]), { ...passing, marks: new Map([["ISS-2:AC-1", marks.get("ISS-1:AC-1")]]) });
  assert.equal(other.gaps.length, 1, "a mark on another criterion covers nothing here");
});

test("ISS-14136 AC-1 AC-2: unit-review.mjs reads the marks from --audit, for its own ticket and a member, and reports a refused one", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "unit-review-audit-"));
  try {
    mkdirSync(path.join(dir, "src"));
    writeFileSync(path.join(dir, "src", "api.test.mjs"), 'test("rejects a malformed batch", () => {});\ntest.skip("a skipped one", () => {});\n');
    execFileSync("git", ["init", "-q", dir]);
    const file = (name, content) => { writeFileSync(path.join(dir, name), content); return path.join(dir, name); };
    const ticket = file("ticket.md", "## Acceptance criteria\n\n- [ ] A publish command with a misspelled field is an error on Desktop\n");
    const member = file("member.md", "## Acceptance criteria\n\n- [ ] An older Desktop build that ignores the new fields still works\n");
    const review = file("review.json", JSON.stringify({ pages: [], surfaces: [], listQueries: [], rows: ["AC-1", "ISS-2:AC-1"].map((criterion) => ({ criterion, part: "code", verdict: "MET", ref: "src/api.test.mjs:1" })) }));
    const run = (...extra) => spawnSync(process.execPath, [SCRIPT, "--worktree", dir, "--slug", "ISS-1", "--ticket", ticket, "--member", `ISS-2=${member}`, "--review", review, ...extra], { encoding: "utf8" });
    const row = (id, name = "rejects a malformed batch") => `No surface: ${id}: the client process, not a screen\n| ${id} | MET | test | src/api.test.mjs::${name} |\n`;
    const none = run();
    assert.equal(none.status, 1, "without --audit nothing is marked");
    assert.match(none.stdout, /^GAP ISS-1 AC-1: names Desktop, so it is user-visible and needs visual QA, but the review declares no pages or surfaces$/m);
    assert.match(none.stdout, /^GAP ISS-2 AC-1: names Desktop, /m);
    const both = run("--audit", file("audit.md", row("AC-1") + row("ISS-2:AC-1")));
    assert.equal(both.status, 0, both.stdout + both.stderr);
    assert.match(both.stdout, /^NO-SURFACE ISS-1 AC-1: the client process, not a screen$/m);
    assert.match(both.stdout, /^NO-SURFACE ISS-2 AC-1: the client process, not a screen$/m);
    const skipped = run("--audit", file("audit.md", row("AC-1") + row("ISS-2:AC-1", "a skipped one")));
    assert.equal(skipped.status, 1);
    assert.match(skipped.stdout, /^PROBLEM ISS-2:AC-1: src\/api\.test\.mjs has no test named "a skipped one"$/m);
    assert.match(skipped.stdout, /^GAP ISS-2 AC-1: names Desktop, /m);
    assert.doesNotMatch(skipped.stdout, /^GAP ISS-1 AC-1/m);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const picker = { id: "ISS-1:AC-1", text: "Remove project is listed last in the bulk picker", origin: Origin.Ticket };
const pickerReview = (extra = {}) => review([code("ISS-1:AC-1"), ...everyCell("ISS-1:AC-1", ["Sessions"])], { pages: ["Sessions", "Documents"], otherPages: [], ...extra });
const onlySessions = (reason = "the bulk picker with Remove project is on Sessions only") => ({ criterion: "ISS-1:AC-1", pages: ["Sessions"], reason });

test("ISS-14694 AC-1 AC-4: an unnamed-page criterion with declared pages produces no Documents GAP, and Documents is N/A with its reason", () => {
  assert.deepEqual(reviewGaps([picker], pickerReview(), passing).gaps[0].missing, ["no visual QA capture for Documents on Web", "no visual QA capture for Documents on Desktop"], "undeclared, every touched page is required");
  const declared = reviewGaps([picker], pickerReview({ applies: [onlySessions()] }), passing);
  assert.deepEqual([declared.gaps, declared.problems], [[], []]);
  assert.deepEqual(declared.notApplicable, [{ ticket: "ISS-1", criterion: "AC-1", pages: ["Documents"], surfaces: [], reason: "the bulk picker with Remove project is on Sessions only" }]);
  assert.deepEqual(gapLines(declared), ["N/A ISS-1 AC-1: pages Documents: the bulk picker with Remove project is on Sessions only"]);
  const desktopOnly = reviewGaps([picker], review([code("ISS-1:AC-1"), visual("ISS-1:AC-1", "Sessions", "Desktop")], { pages: ["Sessions", "Documents"], otherPages: [],
    applies: [{ ...onlySessions("a Desktop-only menu"), surfaces: ["Desktop"] }] }), passing);
  assert.deepEqual([desktopOnly.gaps, gapLines(desktopOnly)], [[], ["N/A ISS-1 AC-1: pages Documents; surfaces Web: a Desktop-only menu"]], "surfaces narrow the same way");
  const whole = reviewGaps([picker], review([code("ISS-1:AC-1"), ...everyCell("ISS-1:AC-1", ["Sessions", "Documents"])], { pages: ["Sessions", "Documents"], otherPages: [], applies: [{ criterion: "ISS-1:AC-1", pages: ["Sessions", "Documents"], reason: "both" }] }), passing);
  assert.deepEqual([whole.gaps, whole.notApplicable], [[], undefined], "a declaration that narrows nothing records no N/A");
});

test("ISS-14694 AC-3 AC-4: an N/A with no reason stays a GAP", () => {
  for (const reason of [undefined, "", "   "]) {
    const result = reviewGaps([picker], pickerReview({ applies: [{ criterion: "ISS-1:AC-1", pages: ["Sessions"], ...(reason === undefined ? {} : { reason }) }] }), passing);
    assert.deepEqual(result.gaps, [{ ticket: "ISS-1", criterion: "AC-1", missing: [
      "declaration refused: the pages and surfaces it applies to need the reason the others do not; until then every page and surface stays required",
      "no visual QA capture for Documents on Web", "no visual QA capture for Documents on Desktop",
    ] }]);
    assert.equal(result.notApplicable, undefined, "a refused declaration records no N/A");
  }
});

test("ISS-15191 a Desktop cell can be N/A on one page while the other page still requires Desktop", () => {
  const criterion = { ...picker, text: "Show the picker on Desktop" };
  const pages = ["Sessions", "Documents"];
  const rows = [code(picker.id), visual(picker.id, "Sessions", "Web"), visual(picker.id, "Documents", "Desktop")];
  const applies = [{ ...onlySessions("Sessions has no Desktop route"), surfaces: ["Web"] },
    { criterion: picker.id, pages: ["Documents"], reason: "Documents has a Desktop route" }];
  const run = (apply, captures = rows) => reviewGaps([criterion], review(captures, { pages, otherPages: [], applies: apply }), passing);
  assert.deepEqual(gapLines(run(applies)), ["N/A ISS-1 AC-1: pages Sessions; surfaces Desktop: Sessions has no Desktop route"]);
  assert.match(gapLines(run([applies[0]])).join("\n"), /drops Desktop, which the criterion names/);
  assert.match(gapLines(run(applies, rows.slice(0, 2))).join("\n"), /no visual QA capture for Documents on Desktop/);
});

test("ISS-14694 AC-1 AC-3: a declaration never drops a page or surface the criterion names or covers with every-page wording", () => {
  const refused = (text, entry, extra = {}) => reviewGaps([{ ...picker, text }], pickerReview({ applies: [{ criterion: "ISS-1:AC-1", reason: "x", ...entry }], ...extra }), passing).gaps[0]?.missing[0];
  assert.equal(refused("The Documents bulk picker lists Remove project last", { pages: ["Sessions"] }), "declaration refused: it drops Documents, which the criterion names");
  assert.equal(refused("Every list page lists Remove project last", { pages: ["Sessions"] }), "declaration refused: the criterion applies across pages, so it cannot be narrowed");
  assert.equal(refused("Both surfaces list Remove project last", { surfaces: ["Desktop"] }), "declaration refused: the criterion applies across surfaces, so it cannot be narrowed");
  assert.equal(refused("Desktop lists Remove project last", { pages: ["Sessions"], surfaces: ["Web"] }), "declaration refused: it drops Desktop, which the criterion names");
  assert.equal(refused("Remove project is listed last", { pages: ["Settings"] }), "declaration refused: Settings is not a page of this review");
  assert.equal(refused("Remove project is listed last", { pages: ["Sessions"], surfaces: ["Mobile"] }), "declaration refused: Mobile is not a surface of this review");
  assert.equal(refused("Remove project is listed last", { pages: [] }), "declaration refused: it lists no page; a criterion with nothing to see takes a NOT-VISIBLE row");
  const shape = reviewGaps([picker], pickerReview({ applies: [{ criterion: "ISS-9:AC-1", pages: ["Sessions"], reason: "x" }, onlySessions(), onlySessions(), { criterion: "ISS-1:AC-1", pages: "Sessions", reason: "x" }] }), passing).problems;
  assert.deepEqual(shape, ["review.json applies entry 4 needs criterion, and pages or surfaces as lists of names"]);
  assert.deepEqual(reviewGaps([picker], pickerReview({ applies: [{ criterion: "ISS-9:AC-1", pages: ["Sessions"], reason: "x" }, onlySessions(), onlySessions()] }), passing).problems,
    ["applies entry for ISS-9:AC-1, which the unit does not list", "more than one applies entry for ISS-1:AC-1"]);
  const prdCount = { id: "PRD-7:AC-5", text: "Documents and Sessions show a count", origin: Origin.Prd };
  const webOnly = reviewGaps([prdCount], review([code("PRD-7:AC-5"), visual("PRD-7:AC-5", "Sessions", "Web")], { applies: [{ criterion: "PRD-7:AC-5", surfaces: ["Web"], reason: "the count is a web-only banner" }] }), passing);
  assert.deepEqual([webOnly.gaps, gapLines(webOnly)], [[], ["N/A PRD-7 AC-5: surfaces Desktop: the count is a web-only banner"]], "a PRD row's untouched page is not in its cells, so leaving it out drops nothing");
  const marks = new Map([["ISS-1:AC-1", { reason: "a contract", test: { file: "a.test.mjs", name: "x" } }]]);
  assert.equal(reviewGaps([picker], review([code("ISS-1:AC-1")], { pages: ["Sessions", "Documents"], applies: [onlySessions()] }), { ...passing, marks }).notApplicable, undefined, "a no-surface mark needs no captures, so nothing is N/A");
});

const merged = { state: "MERGED", mergedAt: "2026-11-20T10:00:00Z" };
const lookups = (pulls = {}, tickets = {}) => ({
  pullRequest: (repo, number) => pulls[`${repo}#${number}`] ?? { problem: `no pull request ${repo}#${number}` },
  ticketStatus: (slug) => tickets[slug] ?? { problem: `no ticket ${slug}` },
});
const prdRow = { id: "PRD-7:BR-8-01", text: "Group by status, owner and priority where available.", origin: Origin.Prd };
const delivered = (citation, extra = {}) => review([], { deliveredElsewhere: [{ criterion: "PRD-7:BR-8-01", ...citation }], ...extra });

test("ISS-14694 AC-2 AC-4: a delivered-elsewhere PRD row with a merged PR closes, as does one citing a DONE ticket, and each is printed", () => {
  assert.equal(reviewGaps([prdRow], review([]), passing).gaps.length, 1, "with no citation the PRD row is a gap");
  const byPr = reviewGaps([prdRow], delivered({ pr: "acme/web#12" }), { ...passing, lookups: lookups({ "acme/web#12": merged }) });
  assert.deepEqual([byPr.gaps, byPr.problems], [[], []]);
  assert.deepEqual(byPr.deliveredElsewhere, [{ ticket: "PRD-7", criterion: "BR-8-01", citation: "acme/web#12", evidence: "merged 2026-11-20T10:00:00Z" }]);
  assert.deepEqual(gapLines(byPr), ["DELIVERED-ELSEWHERE PRD-7 BR-8-01: acme/web#12 merged 2026-11-20T10:00:00Z"]);
  const byTicket = reviewGaps([prdRow], delivered({ ticket: "ISS-9" }), { ...passing, lookups: lookups({}, { "ISS-9": { status: "DONE", done: true } }) });
  assert.deepEqual([byTicket.gaps, gapLines(byTicket)], [[], ["DELIVERED-ELSEWHERE PRD-7 BR-8-01: ISS-9 DONE"]]);
});

test("ISS-14694 AC-2 AC-3 AC-4: a delivered-elsewhere row citing an open PR stays a GAP, as does every citation the tool cannot verify", () => {
  const missing = (citation, found, extra = {}) => reviewGaps([prdRow], delivered(citation, extra), { ...passing, ...(found === undefined ? {} : { lookups: found }) }).gaps[0]?.missing[0];
  assert.equal(missing({ pr: "acme/web#12" }, lookups({ "acme/web#12": { state: "OPEN", mergedAt: null } })), "delivered elsewhere refused: acme/web#12 is OPEN, not merged");
  assert.equal(missing({ pr: "acme/web#12" }, lookups({ "acme/web#12": { state: "CLOSED", mergedAt: null } })), "delivered elsewhere refused: acme/web#12 is CLOSED, not merged");
  assert.equal(missing({ pr: "acme/web#12" }, lookups({ "acme/web#12": { state: "MERGED", mergedAt: null } })), "delivered elsewhere refused: acme/web#12 is MERGED, not merged");
  assert.equal(missing({ pr: "acme/web#13" }, lookups()), "delivered elsewhere refused: acme/web#13 could not be verified (no pull request acme/web#13)");
  assert.equal(missing({ pr: "#12" }, lookups()), 'delivered elsewhere refused: "#12" is not <owner>/<repo>#<number>; name the repository');
  assert.equal(missing({ pr: "acme/web#12", state: "MERGED", merged: true }, lookups()), "delivered elsewhere refused: acme/web#12 could not be verified (no pull request acme/web#12)", "a status typed into review.json is not read");
  assert.equal(missing({ pr: "acme/web#12" }), "delivered elsewhere refused: acme/web#12 could not be verified (no pull request lookup is available)", "no lookup fails closed");
  assert.equal(missing({ ticket: "ISS-9" }, lookups({}, { "ISS-9": { status: "IN_REVIEW", done: false } })), "delivered elsewhere refused: ISS-9 is IN_REVIEW, not done");
  assert.equal(missing({ ticket: "ISS-9" }, lookups()), "delivered elsewhere refused: ISS-9 could not be verified (no ticket ISS-9)");
  assert.equal(missing({ ticket: "ISS-9" }), "delivered elsewhere refused: ISS-9 could not be verified (no ticket status lookup is available)");
  assert.equal(missing({ ticket: "not a slug" }, lookups()), 'delivered elsewhere refused: "not a slug" is not a ticket key');
  const ticketRow = reviewGaps([{ ...prdRow, id: "ISS-1:AC-1", origin: Origin.Ticket }], review([], { deliveredElsewhere: [{ criterion: "ISS-1:AC-1", pr: "acme/web#12" }] }), { ...passing, lookups: lookups({ "acme/web#12": merged }) });
  assert.equal(ticketRow.gaps[0].missing[0], "delivered elsewhere refused: only a PRD criterion can be delivered elsewhere; this unit's own criteria need their own evidence");
  const open = reviewGaps([prdRow], delivered({ pr: "acme/web#12" }), { ...passing, lookups: lookups({ "acme/web#12": { state: "OPEN" } }) });
  assert.deepEqual([open.deliveredElsewhere, gapLines(open).filter((line) => line.startsWith("DELIVERED"))], [undefined, []], "a refused citation is never printed as delivered");
  assert.deepEqual(reviewGaps([prdRow], delivered({ pr: "acme/web#12", ticket: "ISS-9" }), passing).problems, ["review.json deliveredElsewhere entry 1 needs criterion and one of pr (<owner>/<repo>#<number>) or ticket"]);
  assert.deepEqual(reviewGaps([prdRow], review([], { deliveredElsewhere: [{ criterion: "PRD-7:AC-9", ticket: "ISS-9" }] }), passing).problems, ["deliveredElsewhere entry for PRD-7:AC-9, which the unit does not list"]);
});

test("ISS-14694 AC-3: a load-time criterion delivered elsewhere does not cover a list query this unit touches", () => {
  const timed = { id: "PRD-7:AC-3", text: "Grouping Issues by owner loads within 2 s at production scale", origin: Origin.Prd };
  const query = { pages: ["Issues"], listQueries: [{ page: "Issues", kind: "grouped", ref: "src/a.ts:1" }], deliveredElsewhere: [{ criterion: "PRD-7:AC-3", pr: "acme/web#12" }] };
  const result = reviewGaps([timed], review([], query), { ...passing, anchor: "ISS-1", lookups: lookups({ "acme/web#12": merged }) });
  assert.deepEqual(result.gaps.map((gap) => gap.criterion), ["performance Issues grouped"]);
  assert.deepEqual(result.deliveredElsewhere.map((entry) => entry.criterion), ["AC-3"]);
});

const FAKE_GH = `#!/bin/sh
case "$*" in
  "pr view 12 --repo acme/web --json state,mergedAt") echo '{"state":"MERGED","mergedAt":"2026-11-20T10:00:00Z"}' ;;
  "pr view 14 --repo acme/web --json state,mergedAt") echo '{"state":"OPEN","mergedAt":null}' ;;
  "pr view 15 --repo acme/web --json state,mergedAt") echo 'not json' ;;
  *) echo "GraphQL: Could not resolve to a PullRequest" >&2; exit 1 ;;
esac
`;

function fakeGh(dir) {
  const bin = path.join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "gh"), FAKE_GH);
  chmodSync(path.join(bin, "gh"), 0o755);
  return bin;
}

test("ISS-14694 AC-2 AC-3: the pull request lookup reads gh's state and mergedAt, and a failed or unreadable answer is a problem", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "unit-review-gh-"));
  try {
    const lookup = pullRequestLookup({ gh: path.join(fakeGh(dir), "gh") });
    assert.deepEqual(lookup("acme/web", 12), { state: "MERGED", mergedAt: "2026-11-20T10:00:00Z" });
    assert.deepEqual(lookup("acme/web", 14), { state: "OPEN", mergedAt: null });
    assert.deepEqual(lookup("acme/web", 99), { problem: "gh pr view failed: GraphQL: Could not resolve to a PullRequest" });
    assert.match(lookup("acme/web", 15).problem, /^gh pr view answered something other than JSON/);
    assert.match(pullRequestLookup({ gh: path.join(dir, "no-such-gh") })("acme/web", 12).problem, /^gh pr view failed: /);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const spec = { url: "https://tracker.example/documents/{slug}", tokenEnv: "TRACKER_KEY_FOR_TEST", envelope: "data", statusField: "status", done: ["DONE"] };

test("ISS-14694 AC-2 AC-3: the ticket status lookup reads the tracker through the provider's lookup, passes the key only in the environment, and fails closed", () => {
  const calls = [];
  const answer = (stdout, status = 0) => (command, args, options) => { calls.push({ command, args, options }); return { status, stdout, stderr: status ? "fetch failed" : "" }; };
  const env = { PATH: process.env.PATH, TRACKER_KEY_FOR_TEST: "secret-value" };
  assert.deepEqual(ticketStatusLookup(spec, { env, run: answer('{"status":"DONE"}') })("ISS-9"), { status: "DONE", done: true });
  assert.equal(calls[0].command, process.execPath);
  assert.ok(calls[0].args.includes("https://tracker.example/documents/ISS-9") && calls[0].args.includes("TRACKER_KEY_FOR_TEST"));
  assert.ok(!calls[0].args.some((arg) => arg.includes("secret-value")), "the key never reaches argv");
  assert.equal(calls[0].options.env.TRACKER_KEY_FOR_TEST, "secret-value");
  assert.deepEqual(ticketStatusLookup(spec, { env, run: answer('{"status":"IN_REVIEW"}') })("ISS-9"), { status: "IN_REVIEW", done: false });
  assert.deepEqual(ticketStatusLookup(spec, { env, run: answer('{"problem":"HTTP 404"}') })("ISS-9"), { problem: "the tracker answered HTTP 404" });
  assert.deepEqual(ticketStatusLookup(spec, { env, run: answer("", 1) })("ISS-9"), { problem: "the tracker lookup failed: fetch failed" });
  assert.deepEqual(ticketStatusLookup(spec, { env: { PATH: process.env.PATH }, run: answer('{"status":"DONE"}') })("ISS-9"), { problem: "TRACKER_KEY_FOR_TEST is not set" });
  assert.deepEqual(ticketStatusLookup(null, { env, run: answer('{"status":"DONE"}') })("ISS-9"), { problem: "the bound tracker declares no status lookup" });
  assert.deepEqual(ticketStatusLookup({ ...spec, url: "http://tracker.example/{slug}" }, { env, run: answer('{"status":"DONE"}') })("ISS-9"), { problem: "the bound tracker declares no status lookup" });
});

test("ISS-14694 AC-2: the bound provider declares a ticket status lookup over https, keyed by an environment variable", () => {
  const declared = providerDataOr(sessionBinding(null), "tickets", "statusLookup", null);
  assert.match(declared?.url ?? "", /^https:\/\/.*\{slug\}/);
  assert.ok(typeof declared.tokenEnv === "string" && declared.tokenEnv && Array.isArray(declared.done) && declared.done.length > 0);
});

test("ISS-14694 AC-1 AC-2: the CLI prints the N/A and delivered-elsewhere lines, verifies the PR through gh and records both", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "unit-review-elsewhere-"));
  try {
    const wt = path.join(dir, "wt");
    mkdirSync(wt);
    writeFileSync(path.join(wt, "a.mjs"), "export const a = 1;\n");
    spawnSync("git", ["init", "-q", wt]);
    spawnSync("git", ["-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "add", "."]);
    spawnSync("git", ["-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    for (const name of ["s-web", "s-desk"]) writeFileSync(path.join(dir, `${name}.png`), Buffer.concat([png, Buffer.from(name)]));
    writeFileSync(path.join(dir, "ticket.md"), "## Acceptance criteria\n\n- [ ] Remove project is listed last in the bulk picker\n");
    writeFileSync(path.join(dir, "prd.md"), "## Acceptance criteria\n\n- [ ] Group by owner where available.\n- [ ] Group by priority where available.\n");
    const write = (prNumber) => writeFileSync(path.join(dir, "review.json"), JSON.stringify({ pages: ["Sessions", "Documents"], surfaces: ["Web", "Desktop"], listQueries: [], rows: [
      { criterion: "AC-1", part: "code", verdict: "MET", ref: "a.mjs:1" },
      { criterion: "AC-1", part: "visual", verdict: "MET", page: "Sessions", surface: "Web", capture: "s-web.png" },
      { criterion: "AC-1", part: "visual", verdict: "MET", page: "Sessions", surface: "Desktop", capture: "s-desk.png" },
    ], applies: [{ criterion: "AC-1", pages: ["Sessions"], reason: "the bulk picker is on Sessions only" }],
    deliveredElsewhere: [{ criterion: "PRD-7:AC-1", pr: `acme/web#${prNumber}` }, { criterion: "PRD-7:AC-2", pr: "acme/web#12" }] }));
    const orch = path.join(dir, "orch");
    mkdirSync(orch);
    writeFileSync(path.join(orch, "board.json"), JSON.stringify({ units: { "ISS-1": { tickets: ["ISS-1"], writer: "w" } } }));
    const env = { ...process.env, PATH: `${fakeGh(dir)}${path.delimiter}${process.env.PATH}` };
    const run = () => spawnSync(process.execPath, [SCRIPT, "--worktree", wt, "--slug", "ISS-1", "--ticket", path.join(dir, "ticket.md"), "--prd", `PRD-7=${path.join(dir, "prd.md")}`,
      "--review", path.join(dir, "review.json"), "--at", "head", "--record", orch, "--unit", "ISS-1"], { encoding: "utf8", env });
    write(14);
    const open = run();
    assert.equal(open.status, 1, open.stdout + open.stderr);
    assert.match(open.stdout, /^GAP PRD-7 AC-1: delivered elsewhere refused: acme\/web#14 is OPEN, not merged; /m);
    write(12);
    const passed = run();
    assert.equal(passed.status, 0, passed.stdout + passed.stderr);
    assert.match(passed.stdout, /^N\/A ISS-1 AC-1: pages Documents: the bulk picker is on Sessions only$/m);
    assert.match(passed.stdout, /^DELIVERED-ELSEWHERE PRD-7 AC-1: acme\/web#12 merged 2026-11-20T10:00:00Z$/m);
    assert.match(passed.stdout, /^unit review: 3 criteria, 0 with gaps, 0 problems, 0 out of scope, 2 delivered elsewhere, 1 with N\/A pages or surfaces$/m);
    const recorded = JSON.parse(readFileSync(path.join(orch, "evidence", "unit-review-ISS-1.json"), "utf8"));
    assert.equal(recorded.ok, true);
    assert.deepEqual(recorded.notApplicable, [{ ticket: "ISS-1", criterion: "AC-1", pages: ["Documents"], surfaces: [], reason: "the bulk picker is on Sessions only" }]);
    assert.deepEqual(recorded.deliveredElsewhere.map((entry) => `${entry.criterion} ${entry.citation}`), ["AC-1 acme/web#12", "AC-2 acme/web#12"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const RULINGS = [
  "# Program rulings",
  "- Ruling 2026-11-20 (operator message: chat): \"PRD-827 BR-8-01 ships with ISS-14552, leave it open here\"",
  "- Ruling 2026-11-20 (ticket: ISS-14552): \"PRD-827 BR-8-01 ships with ISS-14552\"",
  "- Ruling 2026-11-20 (operator message: relayed by the orchestrator): \"PRD-827 BR-8-01 ships with ISS-14552\"",
  "- Ruling 2026-11-20 (AskUserQuestion): \"ISS-1 AC-2 is checked after merge\"",
  "- Ruling 2026-11-20 (operator message: chat): \"ISS-9 AC-2 is checked after merge\"",
  "- Ruling 2026-11-20 (operator message: chat): PRD-827 BR-8-01 ships with ISS-14552",
  "The team said PRD-827 BR-8-01 can stay open",
].join("\n");
const gap = (ticket, criterion) => ({ ticket, criterion, missing: ["no code review row (file:line)"] });
const readRulings = (file) => {
  if (file !== "/program/rulings.md") throw new Error(`ENOENT: no such file, open '${file}'`);
  return RULINGS;
};

test("ISS-15191 the writer records a verbatim short answer with its question in the program's ruling index", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "record-disposition-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "rulings.md");
  writeFileSync(file, '# Rulings\n\n## 2026-12-04 operator decisions\n- Earlier decision.\n');
  const question = "Do you accept the Desktop cells for ISS-1 AC-2 as not applicable?";
  const answer = 'i accept them, even the "Desktop" cell';
  const record = (prompt) => {
    const result = spawnSync(process.execPath, [new URL('./rulings-check.mjs', import.meta.url).pathname,
      '--record-answer', '--program', file, '--date', '2026-12-04', '--source', 'AskUserQuestion: chat',
      '--question', prompt, '--answer', answer], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout).line;
  };
  const scoped = record(question);
  const unscoped = record("Do you accept those cells as not applicable?");
  const text = readFileSync(file, "utf8");
  const entry = (line) => disposeGaps([gap("ISS-1", "AC-2")], [{ ...dispose("ISS-1:AC-2", line), rulings: file }], { read: () => text });
  assert.equal(entry(scoped).disposed.length, 1);
  assert.match(entry(unscoped).gaps[0].missing.at(-1), /names neither ISS-1/);
  const ruling = readOperatorRuling(text.split("\n")[scoped - 1]).ruling;
  assert.equal(ruling.question, question);
  assert.equal(ruling.quote, answer);
});
const dispose = (criterion, line, rulings = "/program/rulings.md") => ({ criterion, rulings, line });

test("ISS-14694 AC-5: a gap disposed by a cited operator ruling that names its ticket or criterion does not block, and is printed with its citation", () => {
  const result = disposeGaps([gap("PRD-827", "BR-8-01"), gap("ISS-1", "AC-2"), gap("ISS-1", "AC-3")],
    [dispose("PRD-827:BR-8-01", 2), dispose("ISS-1:AC-2", 5)], { read: readRulings });
  assert.deepEqual(result.gaps.map((entry) => `${entry.ticket}:${entry.criterion}`), ["ISS-1:AC-3"], "an undisposed gap still counts");
  assert.deepEqual(result.disposed.map((entry) => [entry.ticket, entry.criterion, entry.rulings, entry.line]), [["PRD-827", "BR-8-01", "/program/rulings.md", 2], ["ISS-1", "AC-2", "/program/rulings.md", 5]]);
  assert.deepEqual(result.disposed[0].missing, ["no code review row (file:line)"], "the disposed gap keeps what it was missing");
  assert.deepEqual(gapLines({ gaps: [], problems: [], outOfScope: [], disposedGaps: result.disposed }), [
    "DISPOSED PRD-827 BR-8-01: /program/rulings.md:2: - Ruling 2026-11-20 (operator message: chat): \"PRD-827 BR-8-01 ships with ISS-14552, leave it open here\"",
    "DISPOSED ISS-1 AC-2: /program/rulings.md:5: - Ruling 2026-11-20 (AskUserQuestion): \"ISS-1 AC-2 is checked after merge\"",
  ]);
});

test("ISS-14694 AC-5: a disposition citing a missing file or line, a line that is not an operator ruling, or an operator ruling naming neither the ticket nor the criterion leaves the gap counted", () => {
  const refusal = (disposition, target = gap("PRD-827", "BR-8-01")) => {
    const result = disposeGaps([target], [disposition], { read: readRulings });
    assert.deepEqual(result.disposed, [], JSON.stringify(disposition));
    return result.gaps[0].missing.at(-1);
  };
  assert.match(refusal(dispose("PRD-827:BR-8-01", 2, "/program/missing.md")), /^disposition refused: \/program\/missing\.md cannot be read \(ENOENT/);
  assert.equal(refusal(dispose("PRD-827:BR-8-01", 99)), "disposition refused: /program/rulings.md has no line 99 (8 lines)");
  assert.equal(refusal(dispose("PRD-827:BR-8-01", 3)), "disposition refused: /program/rulings.md:3 is not an operator ruling (a dated `- Ruling YYYY-MM-DD (operator message|AskUserQuestion[: <the operator>][ <channel and time>]): \"<the operator's words>\"` line)");
  assert.match(refusal(dispose("PRD-827:BR-8-01", 4)), /:4 is not an operator ruling/, "an operator message relayed by an agent is not the operator's");
  assert.match(refusal(dispose("PRD-827:BR-8-01", 7)), /:7 is not an operator ruling/, "an operator ruling with no quoted words");
  assert.match(refusal(dispose("PRD-827:BR-8-01", 8)), /:8 is not an operator ruling/, "plain prose naming the operator");
  assert.equal(refusal(dispose("ISS-1:AC-2", 6), gap("ISS-1", "AC-2")), "disposition refused: the operator ruling at /program/rulings.md:6 names neither ISS-1 nor ISS-1 AC-2 in its quoted words");
  const caller = disposeGaps([gap("PRD-827", "BR-8-01")], [{ ...dispose("PRD-827:BR-8-01", 3), operator: true, ruling: "\"leave it open\"" }], { read: readRulings });
  assert.equal(caller.disposed.length, 0, "a caller-typed claim never disposes a gap");
});

test("ISS-14694 AC-5 AC-6: the recorded review counts only undisposed gaps, so the status hook lets a unit whose gaps are all disposed move and still blocks an undisposed one", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "unit-review-disposed-"));
  try {
    const wt = path.join(dir, "wt");
    mkdirSync(wt);
    writeFileSync(path.join(wt, "a.mjs"), "export const a = 1;\n");
    execFileSync("git", ["init", "-q", wt]);
    execFileSync("git", ["-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "add", "."]);
    execFileSync("git", ["-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
    writeFileSync(path.join(dir, "ticket.md"), "## Acceptance criteria\n\n- [ ] The audit refuses a review with no code row\n- [ ] The merged change is checked after merge\n");
    const orch = path.join(dir, "orch");
    mkdirSync(orch);
    writeFileSync(path.join(orch, "rulings.md"), "# Rulings\n- Ruling 2026-11-20 (ticket: ISS-1): \"ISS-1 AC-2 is checked after merge\"\n- Ruling 2026-11-20 (operator message: chat): \"ISS-1 AC-2 is checked after merge\"\n");
    const write = (line, rulings = "orch/rulings.md") => writeFileSync(path.join(dir, "review.json"), JSON.stringify({ pages: [], surfaces: [], listQueries: [],
      rows: [{ criterion: "AC-1", part: "code", verdict: "MET", ref: "a.mjs:1" }], dispositions: [{ criterion: "AC-2", rulings, line }] }));
    writeFileSync(path.join(orch, "board.json"), JSON.stringify({ units: { "ISS-1": { tickets: ["ISS-1"], writer: "w" } } }));
    const run = () => spawnSync(process.execPath, [SCRIPT, "--worktree", wt, "--slug", "ISS-1", "--ticket", path.join(dir, "ticket.md"),
      "--review", path.join(dir, "review.json"), "--at", "head", "--record", orch, "--unit", "ISS-1"], { encoding: "utf8" });
    const rule = { keyPattern: "[A-Z]+-\\d+", guarded: ["IN_REVIEW", "DONE"] };
    write(2);
    const refused = run();
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stdout, /^GAP ISS-1 AC-2: no code review row \(file:line\); disposition refused: .*rulings\.md:2 is not an operator ruling/m);
    assert.match(unitReviewProblem(orch, "ISS-1", { tickets: ["ISS-1"] }), /has 1 gaps/);
    assert.match(unitStatusProblem({ slug: "ISS-1", status: "DONE", cwd: dir, rule, home: orch }) ?? "", /ISS-1/, "the status hook blocks an undisposed gap");
    const own = path.join(orch, "rulings.md");
    copyFileSync(own, path.join(dir, "rulings.md"));
    symlinkSync(own, path.join(dir, "linked.md"));
    for (const [cited, why] of [["rulings.md", /rulings\.md cannot be read \(\S+ is not the program's rulings file .*orch\/rulings\.md\)/],
      ["linked.md", /linked\.md cannot be read \(a rulings file must not be a symlink\)/], ["absent.md", /absent\.md cannot be read \(ENOENT/]]) {
      write(3, cited);
      const elsewhere = run();
      assert.equal(elsewhere.status, 1, `${cited} holds the program's words but is not its rulings file`);
      assert.match(elsewhere.stdout, why);
    }
    write(3);
    const disposed = run();
    assert.equal(disposed.status, 0, disposed.stdout + disposed.stderr);
    assert.match(disposed.stdout, /^DISPOSED ISS-1 AC-2: .*rulings\.md:3: - Ruling 2026-11-20 \(operator message: chat\): "ISS-1 AC-2 is checked after merge"$/m);
    assert.match(disposed.stdout, /^unit review: 2 criteria, 0 with gaps, 0 problems, 0 out of scope, 1 disposed by operator rulings$/m);
    const recorded = JSON.parse(readFileSync(path.join(orch, "evidence", "unit-review-ISS-1.json"), "utf8"));
    assert.deepEqual([recorded.ok, recorded.gaps, recorded.disposedGaps.map((entry) => `${entry.ticket}:${entry.criterion}@${entry.line}`)], [true, [], ["ISS-1:AC-2@3"]]);
    assert.equal(unitReviewProblem(orch, "ISS-1", { tickets: ["ISS-1"] }), null);
    assert.equal(unitStatusProblem({ slug: "ISS-1", status: "DONE", cwd: dir, rule, home: orch }), null, "the status hook counts only undisposed gaps");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("ISS-14694 AC-1 AC-3: a declaration with an empty surfaces list is refused while the review declares surfaces, so a page-naming criterion keeps its captures", () => {
  const named = { id: "ISS-1:AC-1", text: "The Sessions page lists Remove project last", origin: Origin.Ticket };
  const result = reviewGaps([named], pickerReview({ applies: [{ criterion: "ISS-1:AC-1", surfaces: [], reason: "x" }] }), passing);
  assert.equal(result.notApplicable, undefined, "nothing is N/A");
  assert.deepEqual(result.gaps, [{ ticket: "ISS-1", criterion: "AC-1", missing: ["declaration refused: it lists no surface; a criterion with nothing to see takes a NOT-VISIBLE row"] }],
    "the Sessions captures exist, so the refusal is the only gap");
  const bare = reviewGaps([named], review([code("ISS-1:AC-1")], { pages: ["Sessions", "Documents"], otherPages: [], applies: [{ criterion: "ISS-1:AC-1", surfaces: [], reason: "x" }] }), passing);
  assert.deepEqual(bare.gaps[0].missing, ["declaration refused: it lists no surface; a criterion with nothing to see takes a NOT-VISIBLE row",
    "no visual QA capture for Sessions on Web", "no visual QA capture for Sessions on Desktop"]);
});

test("ISS-14694 AC-5: a criterion id matches a ruling only as the whole id, so a longer id with a hyphen or dot segment does not dispose it, while a sentence-ending period does", () => {
  const line = (words) => `- Ruling 2026-11-20 (operator message: chat): "${words}"`;
  const read = (text) => () => text;
  const disposedBy = (words) => disposeGaps([gap("PRD-827", "BR-8")], [dispose("PRD-827:BR-8", 1)], { read: read(line(words)) }).disposed.length;
  assert.equal(disposedBy("PRD-900 BR-8-01 stays open"), 0, "BR-8-01 is another criterion");
  assert.equal(disposedBy("PRD-900 BR-8.1 stays open"), 0, "BR-8.1 is another criterion");
  assert.equal(disposedBy("The row BR-8 stays open."), 1, "the same id before a sentence-ending period");
  assert.equal(disposedBy("BR-8 stays open"), 1);
});

test("ISS-14694 AC-5 D-08: a malformed disposition is a problem, and a second disposition for the same gap is a problem", () => {
  const criteria = [{ id: "ISS-1:AC-1", text: "The audit refuses a review with no code row", origin: Origin.Ticket }];
  const noUi = (dispositions) => reviewGaps(criteria, review([code("ISS-1:AC-1")], { pages: [], surfaces: [], dispositions }), passing).problems;
  const need = "needs criterion (the gap's <ticket>:<criterion>), rulings (the rulings file) and line (its line number)";
  assert.deepEqual(noUi([{ criterion: "ISS-1:AC-1", rulings: "rulings.md", line: 0 }]), [`review.json dispositions entry 1 ${need}`]);
  assert.deepEqual(noUi([{ criterion: "ISS-1:AC-1", line: 2 }]), [`review.json dispositions entry 1 ${need}`]);
  assert.deepEqual(noUi("rulings.md:2"), ["review.json dispositions must be a list"]);
  const repeated = disposeGaps([gap("ISS-1", "AC-2")], [dispose("ISS-1:AC-2", 5), dispose("ISS-1:AC-2", 6)], { read: readRulings });
  assert.deepEqual(repeated.problems, ["more than one disposition for ISS-1:AC-2"]);
  assert.deepEqual(repeated.disposed.map((entry) => entry.line), [5], "the first entry is the one judged");
});

test("ISS-14694 AC-1 A-07 A-09: an accepted NOT-VISIBLE row, or an out-of-scope PRD criterion, takes no declaration and records no N/A", () => {
  const apiOnly = { id: "ISS-1:AC-1", text: "The API rejects a malformed batch", origin: Origin.Ticket };
  const notVisible = { criterion: "ISS-1:AC-1", part: "visual", verdict: "NOT-VISIBLE", reason: "the API refuses it before any page renders" };
  const exempt = reviewGaps([apiOnly], review([code("ISS-1:AC-1"), notVisible], { applies: [{ criterion: "ISS-1:AC-1", pages: ["Sessions"], reason: "x" }] }), passing);
  assert.deepEqual([exempt.gaps, exempt.notApplicable, gapLines(exempt)], [[], undefined, ["NOT-VISIBLE ISS-1 AC-1: the API refuses it before any page renders"]]);
  const untouched = { id: "PRD-7:AC-2", text: "Documents keep their manual order inside a group.", origin: Origin.Prd };
  const outOfScope = reviewGaps([untouched], review([], { applies: [{ criterion: "PRD-7:AC-2", pages: ["Documents"], reason: "x" }] }), passing);
  assert.deepEqual([outOfScope.gaps, outOfScope.notApplicable, gapLines(outOfScope)], [[], undefined, ["OUT-OF-SCOPE PRD-7 AC-2: names only pages the unit does not touch"]]);
});

test("ISS-14694 AC-3: a tracker lookup whose request fails reports the cause, not a node internal line, and stays a problem", async () => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  const spec = { url: `https://127.0.0.1:${port}/documents/{slug}`, tokenEnv: "TRACKER_KEY_FOR_TEST", envelope: "data", statusField: "status", done: ["DONE"] };
  const answer = ticketStatusLookup(spec, { env: { PATH: process.env.PATH, TRACKER_KEY_FOR_TEST: "dummy" } })("ISS-9");
  assert.equal(answer.status, undefined);
  assert.match(answer.problem, /^the tracker lookup failed: fetch failed \(.*ECONNREFUSED/);
  assert.doesNotMatch(answer.problem, /node:internal/);
});

test("ISS-14694 AC-5: a disposition whose id matches no gap is a problem naming that id, in the output and the record", () => {
  const typo = disposeGaps([gap("ISS-1", "AC-2")], [dispose("ISS-1:AC-2", 5), dispose("ISS-1:AC-22", 5)], { read: readRulings });
  assert.deepEqual(typo.problems, ["disposition for ISS-1:AC-22 matches no gap in this review; check its <ticket>:<criterion> id"]);
  assert.deepEqual(typo.disposed.map((entry) => entry.criterion), ["AC-2"], "the matching disposition still applies");
  const dir = mkdtempSync(path.join(tmpdir(), "unit-review-unmatched-"));
  try {
    const wt = path.join(dir, "wt");
    mkdirSync(wt);
    writeFileSync(path.join(wt, "a.mjs"), "export const a = 1;\n");
    execFileSync("git", ["init", "-q", wt]);
    execFileSync("git", ["-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "add", "."]);
    execFileSync("git", ["-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
    writeFileSync(path.join(dir, "ticket.md"), "## Acceptance criteria\n\n- [ ] The audit refuses a review with no code row\n");
    writeFileSync(path.join(dir, "rulings.md"), "# Rulings\n- Ruling 2026-11-20 (operator message: chat): \"ISS-1 AC-2 is checked after merge\"\n");
    writeFileSync(path.join(dir, "review.json"), JSON.stringify({ pages: [], surfaces: [], listQueries: [],
      rows: [{ criterion: "AC-1", part: "code", verdict: "MET", ref: "a.mjs:1" }], dispositions: [{ criterion: "AC-2", rulings: "rulings.md", line: 2 }] }));
    const orch = path.join(dir, "orch");
    mkdirSync(orch);
    writeFileSync(path.join(orch, "board.json"), JSON.stringify({ units: { "ISS-1": { tickets: ["ISS-1"], writer: "w" } } }));
    const result = spawnSync(process.execPath, [SCRIPT, "--worktree", wt, "--slug", "ISS-1", "--ticket", path.join(dir, "ticket.md"),
      "--review", path.join(dir, "review.json"), "--at", "head", "--record", orch, "--unit", "ISS-1"], { encoding: "utf8" });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /^PROBLEM disposition for ISS-1:AC-2 matches no gap in this review; check its <ticket>:<criterion> id$/m);
    const recorded = JSON.parse(readFileSync(path.join(orch, "evidence", "unit-review-ISS-1.json"), "utf8"));
    assert.equal(recorded.ok, false);
    assert.ok(recorded.problems.includes("disposition for ISS-1:AC-2 matches no gap in this review; check its <ticket>:<criterion> id"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("ISS-14694 AC-3 ADV-1: a verified delivered-elsewhere citation does not close a PRD row this unit's own review fails, and the gap shows the citation", () => {
  const cited = { deliveredElsewhere: [{ criterion: "PRD-7:BR-8-01", pr: "acme/web#12" }] };
  const failed = reviewGaps([prdRow], review([{ criterion: "PRD-7:BR-8-01", part: "visual", verdict: "MISSED", page: "Sessions", surface: "Web", capture: "Sessions-Web.png", note: "no owner group" }], cited),
    { ...passing, lookups: lookups({ "acme/web#12": merged }) });
  assert.equal(failed.deliveredElsewhere, undefined, "a failed own row is never printed as delivered");
  assert.deepEqual(failed.gaps, [{ ticket: "PRD-7", criterion: "BR-8-01", missing: [
    "delivered elsewhere by acme/web#12 (merged 2026-11-20T10:00:00Z), but this unit's own review fails it", "visual MISSED (no owner group)"] }]);
  assert.deepEqual(gapLines(failed), ["GAP PRD-7 BR-8-01: delivered elsewhere by acme/web#12 (merged 2026-11-20T10:00:00Z), but this unit's own review fails it; visual MISSED (no owner group)"]);
  const noVerdict = reviewGaps([prdRow], review([{ criterion: "PRD-7:BR-8-01", part: "code", ref: "src/a.ts:1" }], cited), { ...passing, lookups: lookups({ "acme/web#12": merged }) });
  assert.equal(noVerdict.gaps.length, 1, "a row with no verdict is not a pass");
  const met = reviewGaps([prdRow], review([code("PRD-7:BR-8-01")], cited), { ...passing, lookups: lookups({ "acme/web#12": merged }) });
  assert.deepEqual([met.gaps, met.deliveredElsewhere?.length], [[], 1], "an own row that passes leaves the citation to close the row");
});

test("ISS-14694 AC-5 G-1: a disposition is not reported as matching no gap after a review.json shape problem, or when the gate override covers its gap", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "unit-review-g1-"));
  try {
    const wt = path.join(dir, "wt");
    mkdirSync(wt);
    writeFileSync(path.join(wt, "a.mjs"), "export const a = 1;\n");
    execFileSync("git", ["init", "-q", wt]);
    execFileSync("git", ["-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "add", "."]);
    execFileSync("git", ["-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
    writeFileSync(path.join(dir, "ticket.md"), "## Acceptance criteria\n\n- [ ] The audit refuses a review with no code row\n");
    writeFileSync(path.join(dir, "rulings.md"), "# Rulings\n- Ruling 2026-11-20 (operator message: chat): \"ISS-1 AC-1 is checked after merge\"\n");
    const body = path.join(dir, "body.md");
    const write = (rows) => writeFileSync(path.join(dir, "review.json"), JSON.stringify({ pages: [], surfaces: [], listQueries: [], rows,
      dispositions: [{ criterion: "AC-1", rulings: "rulings.md", line: 2 }] }));
    const run = () => spawnSync(process.execPath, [SCRIPT, "--worktree", wt, "--slug", "ISS-1", "--ticket", path.join(dir, "ticket.md"),
      "--review", path.join(dir, "review.json"), "--body", body, "--at", "head", "--json"], { encoding: "utf8" });
    writeFileSync(body, "## Summary\nNo override.\n");
    write([{ criterion: "AC-1", part: "sideways", verdict: "MET", ref: "a.mjs:1" }]);
    const shape = run();
    assert.equal(shape.status, 1, shape.stdout + shape.stderr);
    const shapeProblems = JSON.parse(shape.stdout).problems;
    assert.ok(shapeProblems.length > 0, "the shape problem itself is reported");
    assert.deepEqual(shapeProblems.filter((problem) => problem.includes("matches no gap")), [], shapeProblems.join("\n"));
    writeFileSync(body, "Vibe gate override: ISS-14136: approved unit-review gate defect.\n");
    write([{ criterion: "AC-1", part: "code", verdict: "MET", ref: "a.mjs:9", override: "ISS-14136" }]);
    const covered = run();
    const coveredResult = JSON.parse(covered.stdout);
    assert.deepEqual([coveredResult.coveredGaps.map((entry) => entry.criterion), coveredResult.problems], [["AC-1"], []], covered.stdout);
    assert.equal(covered.status, 0, covered.stdout + covered.stderr);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("ISS-14694 AC-3 G-2: a tracker answer of 200 that is not JSON names that cause and stays a problem", async () => {
  const server = spawn(process.execPath, ["-e", "require('http').createServer((q, s) => s.end('<html>sign in</html>')).listen(0, '127.0.0.1', function () { console.log(this.address().port); });"],
    { stdio: ["ignore", "pipe", "inherit"] });
  try {
    const port = await new Promise((resolve, reject) => {
      server.stdout.once("data", (chunk) => resolve(String(chunk).trim()));
      server.once("exit", (code) => reject(new Error(`server exited ${code}`)));
    });
    const spec = { url: "https://tracker.example/documents/{slug}", tokenEnv: "TRACKER_KEY_FOR_TEST", envelope: "data", statusField: "status", done: ["DONE"] };
    const toLocal = (cmd, args, options) => spawnSync(cmd, args.map((arg) => arg === "https://tracker.example/documents/ISS-9" ? `http://127.0.0.1:${port}/documents/ISS-9` : arg), options);
    const answer = ticketStatusLookup(spec, { env: { PATH: process.env.PATH, TRACKER_KEY_FOR_TEST: "dummy" }, run: toLocal })("ISS-9");
    assert.equal(answer.status, undefined);
    assert.match(answer.problem, /^the tracker answered a body that is not JSON/);
  } finally { server.kill(); }
});

test("ISS-14694 AC-3 GR-2: a tracker answer whose body fails to arrive reports that failure, not a body that is not JSON", async () => {
  const server = spawn(process.execPath, ["-e", "require('http').createServer((q, s) => { s.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' }); s.write('{\"data\":'); setTimeout(() => s.socket.destroy(), 50); }).listen(0, '127.0.0.1', function () { console.log(this.address().port); });"],
    { stdio: ["ignore", "pipe", "inherit"] });
  try {
    const port = await new Promise((resolve, reject) => {
      server.stdout.once("data", (chunk) => resolve(String(chunk).trim()));
      server.once("exit", (code) => reject(new Error(`server exited ${code}`)));
    });
    const spec = { url: "https://tracker.example/documents/{slug}", tokenEnv: "TRACKER_KEY_FOR_TEST", envelope: "data", statusField: "status", done: ["DONE"] };
    const toLocal = (cmd, args, options) => spawnSync(cmd, args.map((arg) => arg === "https://tracker.example/documents/ISS-9" ? `http://127.0.0.1:${port}/documents/ISS-9` : arg), options);
    const answer = ticketStatusLookup(spec, { env: { PATH: process.env.PATH, TRACKER_KEY_FOR_TEST: "dummy" }, run: toLocal })("ISS-9");
    assert.equal(answer.status, undefined);
    assert.match(answer.problem, /^the tracker lookup failed: \S/);
    assert.doesNotMatch(answer.problem, /not JSON/);
  } finally { server.kill(); }
});

test("ISS-14694 AC-3 AC-5 ADV-2: a ruling source passes only as the operator channel, then the configured operator, then channel words and times; anything else refuses", () => {
  const line = (source, quote = "ISS-1 AC-2 is checked after merge") => `- Ruling 2026-11-25 (${source}): "${quote}"`;
  const configured = { operator: "Avery" };
  const accepted = ["operator message", "AskUserQuestion", "operator message: chat ~14:05Z", "operator message: Slack DM 2026-11-25 16:20Z",
    "AskUserQuestion: call 2:05 PM CST", "operator message: email 2026-11-25T16:20Z", "operator message: meeting, ~16:20 UTC", "operator message: chat ~T"];
  assert.deepEqual(accepted.filter((source) => readOperatorRuling(line(source)).ruling === undefined), [], "the allowed shapes pass with no operator configured");
  assert.ok(readOperatorRuling(line("operator message: Avery, chat ~T"), configured).ruling, "the configured operator, then a locator");
  assert.ok(readOperatorRuling(line("operator message: avery"), configured).ruling, "the configured operator alone, any case");
  assert.ok(readOperatorRuling(line("operator message: Avery, chat ~T"), { operator: "Avery Example" }).ruling, "the configured operator's first name");
  assert.equal(readOperatorRuling(line("operator message: Avery, chat ~T")).ruling, undefined, "a name refuses when no operator is configured");
  const refused = ["operator message: team-lead", "operator message: relayed by workers", "operator message: teamlead", "operator message: the leads",
    "operator message: Maria, chat", "operator message: chat ISS-14552", "operator message: chat after standup", "AskUserQuestion: post-merge check", "ticket: ISS-1"];
  assert.deepEqual(refused.filter((source) => readOperatorRuling(line(source), configured).ruling !== undefined), [], "every other source refuses");
  assert.ok(readOperatorRuling(line("operator message: chat", "ISS-1 AC-2 keeps the management view"), configured).ruling, "a decision quote holding role letters is untouched");
  const relayed = disposeGaps([gap("ISS-1", "AC-2")], [dispose("ISS-1:AC-2", 2)], { read: () => `# Rulings\n${line("operator message: relayed by workers")}\n`, operator: "Avery" });
  assert.equal(relayed.gaps[0].missing.at(-1), "disposition refused: /program/rulings.md:2 is not an operator ruling: its source \"relayed by workers\" holds words other than the configured operator, a channel word (chat, Slack, DM, email, call, meeting) or a time or date");
  const byName = disposeGaps([gap("ISS-1", "AC-2")], [dispose("ISS-1:AC-2", 2)], { read: () => `# Rulings\n${line("operator message: Avery, chat ~T")}\n`, operator: "Avery" });
  assert.deepEqual([byName.gaps, byName.disposed.length], [[], 1], "the configured operator reaches disposeGaps");
});

test("ISS-14694 AC-5 ADV-2: the CLI reads the configured operator from the session record, so a ruling naming that operator disposes its gap", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "unit-review-operator-"));
  try {
    const wt = path.join(dir, "wt");
    mkdirSync(wt);
    writeFileSync(path.join(wt, "a.mjs"), "export const a = 1;\n");
    execFileSync("git", ["init", "-q", wt]);
    execFileSync("git", ["-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "add", "."]);
    execFileSync("git", ["-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
    writeFileSync(path.join(dir, "ticket.md"), "## Acceptance criteria\n\n- [ ] The audit refuses a review with no code row\n");
    writeFileSync(path.join(dir, "rulings.md"), "# Rulings\n- Ruling 2026-11-20 (operator message: Avery, chat ~T): \"ISS-1 AC-1 is checked after merge\"\n");
    writeFileSync(path.join(dir, "review.json"), JSON.stringify({ pages: [], surfaces: [], listQueries: [], rows: [], dispositions: [{ criterion: "AC-1", rulings: "rulings.md", line: 2 }] }));
    const program = path.join(dir, "programs", "example");
    mkdirSync(program, { recursive: true });
    const run = () => spawnSync(process.execPath, [SCRIPT, "--worktree", wt, "--slug", "ISS-1", "--ticket", path.join(dir, "ticket.md"),
      "--review", path.join(dir, "review.json"), "--at", "head", "--json"], { encoding: "utf8", env: { ...process.env, FLEET_HOME: dir } });
    const lastMissing = () => JSON.parse(run().stdout).gaps[0].missing.at(-1);
    assert.match(lastMissing(), /no program is known: register this worktree as a writer of one fleet program, or record with --record/, "with no program the disposition is refused and says why");
    writeFileSync(path.join(program, "board.json"), JSON.stringify({ writers: { w: { worktree: wt } } }));
    writeFileSync(path.join(program, "rulings.md"), readFileSync(path.join(dir, "rulings.md")));
    assert.match(lastMissing(), / is not the program's rulings file .*programs\/example\/rulings\.md/, "a copy of the registered program's file is refused");
    writeFileSync(path.join(dir, "review.json"), readFileSync(path.join(dir, "review.json"), "utf8").replace("rulings.md", "programs/example/rulings.md"));
    const unconfigured = run();
    assert.equal(unconfigured.status, 1, "with no operator on the session record, a named source refuses");
    writeFileSync(path.join(wt, ".git", "vibe-session.json"), JSON.stringify({ operator: { name: "Avery Example" } }));
    const configured = run();
    assert.equal(configured.status, 0, configured.stdout + configured.stderr);
    assert.deepEqual(JSON.parse(configured.stdout).disposedGaps.map((entry) => entry.criterion), ["AC-1"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("ISS-14694 AC-3 AC-5 ADV-R9-1: a ruling's decision must start with the operator's quoted words, so text before the quote cannot relay it", () => {
  const relayedBeforeQuote = '- Ruling 2026-11-25 (operator message): relayed by team-lead, "ISS-1 AC-2 is checked after merge"';
  assert.equal(readOperatorRuling(relayedBeforeQuote).ruling, undefined, "words before the quote refuse");
  assert.match(readOperatorRuling(relayedBeforeQuote).problem, /^is not an operator ruling \(/);
  for (const line of ['- Ruling 2026-11-25 (operator message: chat): "ISS-1 AC-2 is checked after merge" ISS-1 capture-guard override: baseline',
    "- Ruling 2026-11-25 (AskUserQuestion): “ISS-1 AC-2 is checked after merge”"]) assert.ok(readOperatorRuling(line).ruling, line);
  const result = disposeGaps([gap("ISS-1", "AC-2")], [dispose("ISS-1:AC-2", 2)], { read: () => `# Rulings\n${relayedBeforeQuote}\n` });
  assert.deepEqual([result.disposed, result.gaps.length], [[], 1]);
});

test("ISS-14694 AC-3 AC-5 ADV-R10-1: a ruling disposes a gap only when its quoted words name the ticket or criterion, never text after the quote", () => {
  const dispositionOf = (decision) => disposeGaps([gap("ISS-1", "AC-2")], [dispose("ISS-1:AC-2", 2)],
    { read: () => `# Rulings\n- Ruling 2026-11-25 (operator message: chat): ${decision}\n` });
  const afterQuote = dispositionOf('"ISS-2 is fine" and ISS-1 too');
  assert.deepEqual([afterQuote.disposed, afterQuote.gaps.length], [[], 1], "a ticket named only after the quote does not dispose");
  assert.equal(afterQuote.gaps[0].missing.at(-1), "disposition refused: the operator ruling at /program/rulings.md:2 names neither ISS-1 nor ISS-1 AC-2 in its quoted words");
  assert.equal(dispositionOf('"ISS-1 AC-2 is checked after merge"').disposed.length, 1, "a quote naming the ticket disposes");
  assert.equal(dispositionOf('"ISS-1 AC-2 is checked after merge" relayed by ISS-9 notes').disposed.length, 1, "text after a quote that names the ticket does not change the scope");
  const byCriterion = disposeGaps([gap("PRD-827", "BR-8-01")], [dispose("PRD-827:BR-8-01", 2)],
    { read: () => '# Rulings\n- Ruling 2026-11-25 (operator message: chat): "ISS-2 ships first" for BR-8-01\n' });
  assert.equal(byCriterion.disposed.length, 0, "a criterion id named only after the quote does not dispose");
});

test("ISS-14694 AC-3 AC-5 ADV-R10-3: a whitespace-only quote is not the operator's words", () => {
  for (const decision of ['" " ISS-1 AC-2 is N/A', "“  ” ISS-1 AC-2 is N/A"]) {
    assert.match(readOperatorRuling(`- Ruling 2026-11-25 (operator message: chat): ${decision}`).problem, /^is not an operator ruling \(/, decision);
  }
  assert.ok(readOperatorRuling('- Ruling 2026-11-25 (operator message: chat): " ISS-1 AC-2 is N/A "').ruling, "spaces around real words still count");
});

test("ISS-14694 AC-3 AC-5 ADV-R12-1: the quote ends at its first closing mark, so a later quote mark cannot widen it", () => {
  const rulingOf = (decision) => readOperatorRuling(`- Ruling 2026-11-25 (operator message: chat): ${decision}`);
  const dispositionOf = (decision) => disposeGaps([gap("ISS-1", "AC-2")], [dispose("ISS-1:AC-2", 2)],
    { read: () => `# Rulings\n- Ruling 2026-11-25 (operator message: chat): ${decision}\n` });
  for (const decision of ['"ok" ISS-1 "y"', '"ISS-2 is fine" and ISS-1 "too"', "“ISS-2 is fine” and ISS-1 ”"]) {
    assert.equal(dispositionOf(decision).disposed.length, 0, decision);
  }
  assert.equal(rulingOf('"ISS-2 is fine" and ISS-1 "too"').ruling.quote, "ISS-2 is fine");
  assert.equal(rulingOf("“ISS-2 is fine” and ISS-1 ”").ruling.quote, "ISS-2 is fine");
  for (const decision of ['" " ISS-1 "x"', '"" ISS-1 "x"', '" " ISS-1 AC-2 is N/A "x"', "“ ” ISS-1 AC-2 ”"]) {
    assert.match(rulingOf(decision).problem ?? "", /^is not an operator ruling \(/, decision);
    assert.equal(dispositionOf(decision).disposed.length, 0, decision);
  }
});

test("ISS-14694 AC-5 ADV-R12-2: ambiguous quote marks cannot turn commentary into the operator's words", () => {
  for (const decision of ['"ISS-2 is fine” and ISS-1 "', "“ISS-2 is fine\" and ISS-1 ”", "“ISS-2 is fine“ and ISS-1 ”"]) {
    const line = `- Ruling 2026-11-25 (operator message: chat): ${decision}`;
    const result = disposeGaps([gap("ISS-1", "AC-2")], [dispose("ISS-1:AC-2", 2)], { read: () => `# Rulings\n${line}\n` });
    assert.deepEqual([result.disposed.length, result.gaps.length], [0, 1], decision);
  }
});

test("ISS-14694 AC-5 ADV-R9-4: a CRLF rulings file preserves the cited line number", () => {
  const ruling = '- Ruling 2026-11-25 (operator message: chat): "ISS-1 AC-2 is checked after merge"';
  const result = disposeGaps([gap("ISS-1", "AC-2")], [dispose("ISS-1:AC-2", 3)], { read: () => `# Rulings\r\n\r\n${ruling}\r\n` });
  assert.deepEqual(result.gaps, []);
  assert.deepEqual(result.disposed.map(({ line, ruling }) => [line, ruling]), [[3, ruling]]);
});

test("ISS-14694 AC-5 ADV-R9-3: an operator time may omit the minutes when it gives AM or PM", () => {
  const line = (time) => `- Ruling 2026-11-25 (operator message: chat ${time}): "ISS-1 AC-2 is checked after merge"`;
  for (const time of ["2pm", "2 PM CT", "~9 PM CST", "12AM"]) {
    assert.ok(readOperatorRuling(line(time)).ruling, time);
  }
  for (const time of ["2", "14pm", "CST", "PM"]) {
    assert.equal(readOperatorRuling(line(time)).ruling, undefined, time);
  }
});

test("ISS-14694 AC-3 AC-5 D-25 D-26: under the handoff gate's bound inputs a disposition's rulings file is read through the bound reader, so a bound file disposes its gap and an unbound one keeps it", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "unit-review-bound-"));
  try {
    const wt = path.join(dir, "wt");
    mkdirSync(wt);
    writeFileSync(path.join(wt, "a.mjs"), "export const a = 1;\n");
    execFileSync("git", ["init", "-q", wt]);
    execFileSync("git", ["-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "add", "."]);
    execFileSync("git", ["-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
    const ticket = path.join(dir, "ticket.md");
    const reviewFile = path.join(dir, "review.json");
    const rulings = path.join(dir, "programs", "example", "rulings.md");
    mkdirSync(path.dirname(rulings), { recursive: true });
    writeFileSync(ticket, "## Acceptance criteria\n\n- [ ] The audit refuses a review with no code row\n- [ ] The audit prints each gap\n");
    writeFileSync(rulings, "# Rulings\n- Ruling 2026-11-20 (operator message: chat): \"ISS-1 AC-2 is checked after merge\"\n");
    writeFileSync(reviewFile, JSON.stringify({ pages: [], surfaces: [], listQueries: [],
      rows: [{ criterion: "AC-1", part: "code", verdict: "MET", ref: "a.mjs:1" }], dispositions: [{ criterion: "AC-2", rulings: "programs/example/rulings.md", line: 2 }] }));
    const inputs = [ticket, reviewFile].map((file) => [path.resolve(file), evidenceFingerprint(file)]);
    const run = (manifest, named = rulings) => reviewUnit({ worktree: wt, slug: "ISS-1", ticket, review: reviewFile, at: "head", rulings: named, read: boundEvidenceReader(manifest) });
    const restore = registeredProgram(dir, wt);
    const withRulings = [...inputs, [path.resolve(rulings), evidenceFingerprint(rulings)]];
    const bound = run(withRulings);
    assert.deepEqual([bound.ok, bound.gaps, bound.disposedGaps.map((entry) => entry.criterion)], [true, [], ["AC-2"]]);
    const copy = path.join(dir, "copy.md");
    copyFileSync(rulings, copy);
    const other = run([...withRulings, [copy, evidenceFingerprint(copy)]], copy);
    assert.equal(other.gaps[0]?.missing.at(-1), `disposition refused: ${path.resolve(rulings)} cannot be read (${copy} is not the program's rulings file ${realpathSync(rulings)})`, "the file bound as --rulings must be the registered program's");
    const linked = path.join(dir, "linked.md");
    symlinkSync(rulings, linked);
    assert.match(run(withRulings, linked).gaps[0]?.missing.at(-1) ?? "", /a rulings file must not be a symlink/);
    const unbound = run(inputs);
    assert.deepEqual([unbound.ok, unbound.disposedGaps, unbound.gaps.map((entry) => entry.criterion)], [false, [], ["AC-2"]]);
    assert.equal(unbound.gaps[0].missing.at(-1), `disposition refused: ${path.resolve(rulings)} cannot be read (Missing authenticated handoff input: ${path.resolve(rulings)})`);
    restore();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("ISS-14694 AC-5 comparison: every registry, --record, --rulings and cited place, disposed only from the one program file they all name", () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "unit-review-places-")));
  const programs = Object.fromEntries(["a", "b"].map((name) => [name, path.join(dir, "programs", name)]));
  const home = process.env.FLEET_HOME;
  try {
    const wt = path.join(dir, "wt");
    mkdirSync(wt);
    writeFileSync(path.join(wt, "a.mjs"), "export const a = 1;\n");
    execFileSync("git", ["init", "-q", wt]);
    execFileSync("git", ["-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "add", "."]);
    execFileSync("git", ["-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
    const ticket = path.join(dir, "ticket.md");
    writeFileSync(ticket, "## Acceptance criteria\n\n- [ ] The audit refuses a review with no code row\n");
    const words = "# Rulings\n- Ruling 2026-11-20 (operator message: chat): \"ISS-1 AC-1 is checked after merge\"\n";
    for (const program of Object.values(programs)) {
      mkdirSync(program, { recursive: true });
      writeFileSync(path.join(program, "rulings.md"), words);
    }
    const places = { a: path.join(programs.a, "rulings.md"), b: path.join(programs.b, "rulings.md") };
    for (const name of ["invented", "copy"]) {
      places[name] = path.join(dir, `${name}.md`);
      writeFileSync(places[name], words);
    }
    places.link = path.join(dir, "link.md");
    symlinkSync(places.a, places.link);
    places.linkedDir = path.join(dir, "linked");
    symlinkSync(programs.a, places.linkedDir);
    places.linkedDir = path.join(places.linkedDir, "rulings.md");
    places.absent = path.join(programs.a, "gone.md");
    process.env.FLEET_HOME = dir;
    const review = path.join(dir, "review.json");
    // The same file through a linked directory is the program's file; a linked file is not.
    const isA = (place) => place === "a" || place === "linkedDir";
    const is = (place, program) => (program === "a" ? isA(place) : place === program);
    let disposedCount = 0;
    for (const registry of [[], ["a"], ["b"], ["a", "b"]]) {
      for (const [name, program] of Object.entries(programs)) writeFileSync(path.join(program, "board.json"), JSON.stringify({ writers: registry.includes(name) ? { w: { worktree: wt } } : {} }));
      for (const record of [undefined, "a", "b"]) for (const named of [undefined, ...Object.keys(places)]) for (const cited of Object.keys(places)) {
        writeFileSync(review, JSON.stringify({ pages: [], surfaces: [], listQueries: [], rows: [], dispositions: [{ criterion: "AC-1", rulings: places[cited], line: 2 }] }));
        const program = registry.length > 1 ? null : registry[0] ?? record ?? null;
        const expected = program !== null && is(cited, program) && (record === undefined || record === program) && (named === undefined || is(named, program));
        const result = reviewUnit({ worktree: wt, slug: "ISS-1", ticket, review, at: "head", lookups: {}, record: record && programs[record], rulings: named && places[named] });
        const why = `registered ${registry.join("+") || "nowhere"}, --record ${record}, --rulings ${named}, cited ${cited}`;
        assert.equal(result.disposedGaps.length, expected ? 1 : 0, why);
        if (!expected) assert.match(result.gaps[0].missing.at(-1), /^disposition refused: /, why);
        disposedCount += expected ? 1 : 0;
      }
    }
    assert.ok(disposedCount > 10, "the list holds accepted places too");
  } finally {
    if (home === undefined) Reflect.deleteProperty(process.env, "FLEET_HOME");
    else process.env.FLEET_HOME = home;
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Registers `worktree` as a writer of `<dir>/programs/example` for in-process calls; the returned function undoes it. */
function registeredProgram(dir, worktree) {
  const program = path.join(dir, "programs", "example");
  mkdirSync(program, { recursive: true });
  writeFileSync(path.join(program, "board.json"), JSON.stringify({ writers: { w: { worktree } } }));
  const home = process.env.FLEET_HOME;
  process.env.FLEET_HOME = dir;
  return () => home === undefined ? Reflect.deleteProperty(process.env, "FLEET_HOME") : Object.assign(process.env, { FLEET_HOME: home });
}

/** A local tracker for the real lookup child: the bearer key is checked, ISS-9 is DONE, any other slug is IN_PROGRESS. */
async function localTracker() {
  const server = spawn(process.execPath, ["-e", "require('http').createServer((q, s) => { const ok = q.headers.authorization === 'Bearer dummy-key'; const status = q.url.endsWith('/ISS-9') ? 'DONE' : 'IN_PROGRESS'; s.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' }); s.end(JSON.stringify(ok ? { success: true, data: { status } } : { success: false })); }).listen(0, '127.0.0.1', function () { console.log(this.address().port); });"],
    { stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise((resolve, reject) => {
    server.stdout.once("data", (chunk) => resolve(String(chunk).trim()));
    server.once("exit", (code) => reject(new Error(`server exited ${code}`)));
  });
  return { server, port };
}

test("ISS-14694 AC-2 AC-3 B-05 B-06: the real tracker lookup child sends the key as a bearer header, reads the status inside the envelope and maps the done states", async () => {
  const { server, port } = await localTracker();
  try {
    const toLocal = (cmd, args, options) => spawnSync(cmd, args.map((arg) => arg.startsWith("https://tracker.example/") ? arg.replace("https://tracker.example", `http://127.0.0.1:${port}`) : arg), options);
    const env = { PATH: process.env.PATH, TRACKER_KEY_FOR_TEST: "dummy-key" };
    assert.deepEqual(ticketStatusLookup(spec, { env, run: toLocal })("ISS-9"), { status: "DONE", done: true });
    assert.deepEqual(ticketStatusLookup(spec, { env, run: toLocal })("ISS-10"), { status: "IN_PROGRESS", done: false });
    assert.deepEqual(ticketStatusLookup(spec, { env: { ...env, TRACKER_KEY_FOR_TEST: "another-key" }, run: toLocal })("ISS-9"), { problem: "the tracker answered HTTP 401" });
  } finally { server.kill(); }
});

/** A worktree with one commit, a ticket whose one criterion has a passing code row, and a PRD with three criteria. */
function cliFixture(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  const wt = path.join(dir, "wt");
  mkdirSync(wt);
  writeFileSync(path.join(wt, "a.mjs"), "export const a = 1;\n");
  execFileSync("git", ["init", "-q", wt]);
  execFileSync("git", ["-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "add", "."]);
  execFileSync("git", ["-C", wt, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
  writeFileSync(path.join(dir, "ticket.md"), "## Acceptance criteria\n\n- [ ] The audit refuses a review with no code row\n");
  writeFileSync(path.join(dir, "prd.md"), "## Acceptance criteria\n\n- [ ] Group by owner where available.\n- [ ] Group by priority where available.\n- [ ] Group by status where available.\n");
  const run = (deliveredElsewhere, env) => {
    writeFileSync(path.join(dir, "review.json"), JSON.stringify({ pages: [], surfaces: [], listQueries: [], rows: [{ criterion: "AC-1", part: "code", verdict: "MET", ref: "a.mjs:1" }], deliveredElsewhere }));
    return spawnSync(process.execPath, [SCRIPT, "--worktree", wt, "--slug", "ISS-1", "--ticket", path.join(dir, "ticket.md"), "--prd", `PRD-7=${path.join(dir, "prd.md")}`,
      "--review", path.join(dir, "review.json"), "--at", "head"], { encoding: "utf8", env });
  };
  return { dir, run };
}

test("ISS-14694 AC-2 B-11: the CLI asks gh once for a pull request that several criteria cite in one run", () => {
  const { dir, run } = cliFixture("unit-review-memo-");
  try {
    const log = path.join(dir, "gh.log");
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$*" >> "${log}"\n${FAKE_GH.split("\n").slice(1).join("\n")}`);
    chmodSync(path.join(bin, "gh"), 0o755);
    const result = run(["PRD-7:AC-1", "PRD-7:AC-2", "PRD-7:AC-3"].map((criterion) => ({ criterion, pr: "acme/web#12" })), { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(result.stdout.split("\n").filter((line) => line.startsWith("DELIVERED-ELSEWHERE PRD-7 ")).length, 3);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["pr view 12 --repo acme/web --json state,mergedAt"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("ISS-14694 AC-2 B-05 B-11: the CLI resolves the bound provider's ticket status lookup and runs the real lookup child once per cited ticket", () => {
  const declared = providerDataOr(sessionBinding(null), "tickets", "statusLookup", null);
  const { dir, run } = cliFixture("unit-review-ticket-");
  try {
    const log = path.join(dir, "fetch.log");
    const url = (slug) => declared.url.replaceAll("{slug}", slug);
    const answers = { [url("ISS-9")]: declared.done[0], [url("ISS-10")]: "IN_PROGRESS" };
    const preload = path.join(dir, "fetch-stub.mjs");
    // Stands in for the network: records each request and answers in the provider's declared envelope.
    writeFileSync(preload, `import { appendFileSync } from "node:fs";
const answers = ${JSON.stringify(answers)};
globalThis.fetch = async (url, init) => {
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ url: String(url), authorization: init?.headers?.Authorization ?? null }) + "\\n");
  const status = answers[String(url)];
  if (status === undefined) return new Response("{}", { status: 404 });
  const document = { ${JSON.stringify(declared.statusField)}: status };
  return new Response(JSON.stringify(${JSON.stringify(declared.envelope ?? "")} ? { [${JSON.stringify(declared.envelope ?? "")}]: document } : document), { status: 200, headers: { "content-type": "application/json" } });
};
`);
    const env = { ...process.env, [declared.tokenEnv]: "dummy-key", NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` };
    const result = run([{ criterion: "PRD-7:AC-1", ticket: "ISS-9" }, { criterion: "PRD-7:AC-2", ticket: "ISS-9" }, { criterion: "PRD-7:AC-3", ticket: "ISS-10" }], env);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, new RegExp(`^DELIVERED-ELSEWHERE PRD-7 AC-1: ISS-9 ${declared.done[0]}$`, "m"));
    assert.match(result.stdout, new RegExp(`^DELIVERED-ELSEWHERE PRD-7 AC-2: ISS-9 ${declared.done[0]}$`, "m"));
    assert.match(result.stdout, /^GAP PRD-7 AC-3: delivered elsewhere refused: ISS-10 is IN_PROGRESS, not done/m);
    const requests = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(requests.map((request) => request.url).sort(), [url("ISS-10"), url("ISS-9")].sort());
    assert.ok(requests.every((request) => request.authorization === "Bearer dummy-key"), "the key reaches the request only as the bearer header");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("ISS-14694 AC-3 L-01: a tracker lookup child that exits 0 with stdout that is not one JSON document reports no answer, and the cited row stays a GAP", () => {
  const env = { PATH: process.env.PATH, TRACKER_KEY_FOR_TEST: "dummy" };
  const printed = (stdout) => () => ({ status: 0, stdout, stderr: "" });
  for (const stdout of ["", "not json", '{"status":"DONE"}{"status":"DONE"}', '{"status":"DONE"']) {
    const lookup = ticketStatusLookup(spec, { env, run: printed(stdout) });
    assert.deepEqual(lookup("ISS-9"), { problem: "the tracker lookup printed no answer" }, JSON.stringify(stdout));
    const result = reviewGaps([prdRow], delivered({ ticket: "ISS-9" }), { ...passing, lookups: { ...lookups(), ticketStatus: lookup } });
    assert.deepEqual([result.deliveredElsewhere, result.gaps.map((gap) => gap.missing[0])],
      [undefined, ["delivered elsewhere refused: ISS-9 could not be verified (the tracker lookup printed no answer)"]], JSON.stringify(stdout));
  }
});
